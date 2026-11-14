// geyser-controller — solar-surplus on/off control for a geyser, on a Shelly 1 Mini Gen 3.
//
// Switches a geyser element (switch:0) so it heats from spare solar, while still
// guaranteeing hot water at key times. The geyser thermostat can be wired to
// input:0 (input ON = calling for heat); with CONFIG.thermostat = false the
// controller runs BLIND (demand assumed; the thermostat still cuts the element)
// and "reached temperature today" is inferred from relay on-time. Grid power is
// read over HTTP from a remote Shelly EM Gen3 (em1:0 / act_power, watts), sign
// convention import-positive / export-negative.
//
// Surplus priority: the house diverter's status endpoint reports the power it is
// soaking up; that counts as available surplus here (export + houseKw), so this
// geyser takes surplus FIRST and the house regulator backs off.
//
// Unknown time (no NTP after an outage) -> heats like a plain thermostat geyser
// (import cap suspended), so it can never lock off. Faults surface on virtual
// components (boolean fault flag, text fault codes, number heating minutes).
//
// Switch ON  (geyser demanding heat AND any of):
//   - exported power >= 2 kW                    (strong surplus, any time)
//   - after 10:00 AND exported >= 1 kW          (washing-machine window)
//   - after 11:00                               (unconditional top-up; yields to import cap)
//   - after 15:00 AND tank not yet hot today    (evening/morning guarantee; beats import cap)
// Switch OFF (any of):
//   - not demanding heat                        (always wins; immediate)
//   - before 10:00 AND imported > 2 kW          (import cap)
//   - after  10:00 AND imported > 3 kW          (import cap)
// The 15:00 "never hot today" case overrides the import cap; a satisfied tank
// always wins. ON/OFF use different thresholds (export vs import), so between them
// the relay HOLDS — that deadband, plus power smoothing and a minimum on/off dwell,
// stops the ~3 kW load chattering when it eats its own trigger surplus.
//
// SETUP (do these once, before running):
//   1. On THIS device (Shelly 1 Mini Gen 3):
//        - input:0  -> type "switch" (NOT button) so input.state is a steady level.
//        - switch:0 -> Power-on default "off" (so HOLD right after boot is safe).
//        - Paste this script into Settings -> Scripts, enable "Run on startup", Start.
//   2. Set CONFIG.em.url to the remote EM Gen3's IP (grid CT on em1:0 / id 0),
//      and CONFIG.house.url to the house diverter's status endpoint (or null).
//   3. First run with debug:true: while exporting, gridW should be NEGATIVE
//      (kWexport > 0). If reversed, set CONFIG.em.scale = -1.
//
// Engine: Shelly mJS (ES5.1 subset). `let` only (no var/const), no arrow functions,
// no classes/new, no closures over locals (all cross-call state lives in `state`).

// ===========================================================================
//  VARIABLE SECTION — edit everything in here.
// ===========================================================================
let CONFIG = {
  // ---- Grid meter: remote Shelly EM Gen3 over HTTP RPC --------------------
  em: {
    url: "http://192.168.1.21/rpc/EM1.GetStatus?id=0", // EM IP / CT id
    timeoutS: 5,        // HTTP request timeout, seconds
    scale: 1.0,         // act_power sign: +import / -export. Set -1 to flip CT polarity.
    smoothAlpha: 0.4,   // EMA factor for grid power (0..1; higher = follows faster)
  },
  gridMaxAgeMs: 60000,  // a grid reading older than this is treated as "unknown"

  // ---- House diverter (surplus it is soaking up counts as ours to take) ---
  house: {
    url: "http://192.168.1.23/script/1/status", // null = no house diverter
    timeoutS: 5,
    maxAgeMs: 60000, // older -> houseKw = 0 and a "house" fault
  },

  // ---- Thermostat ----------------------------------------------------------
  // false = blind: input:0 can't read the thermostat. Demand is assumed and
  // "reached temperature today" = relay on for reachedOnMin since resetHour.
  thermostat: false,
  reachedOnMin: 90,      // ~4.5 kWh on a 3 kW element
  onTimeSaveMs: 600000,  // persist the on-time at most every 10 min while on

  // ---- POWER SETTINGS (kW) — the main knobs; set these for your install ---
  // Everything here is in kW. "Export" = solar surplus (grid running backwards);
  // "import" = power pulled from the grid. The geyser heats from surplus and
  // backs off when you'd import too much. Set the ON export thresholds at or
  // below your element rating so a turn-on can actually be soaked up by solar,
  // and keep (importCap + onExport) >= geyserKw so it doesn't immediately cycle.
  power: {
    geyserKw: 3.0,          // your geyser element rating (kW)
    onExportAnytime: 2.0,   // export >= this  -> heat at any time of day
    onExportAfter10: 1.0,   // export >= this  -> heat after 10:00 (washing window)
    importCapBefore10: 2.0, // import >  this  before 10:00 -> switch off
    importCapAfter10: 3.0,  // import >  this  after  10:00 -> switch off
  },

  // ---- Time of day, local minutes-of-day ---------------------------------
  t10: 600,   // 10:00
  t11: 660,   // 11:00
  t15: 900,   // 15:00
  resetHour: 4, // local hour at which the "reached temp today" flag resets

  // ---- Components on this device -----------------------------------------
  switchId: 0, // geyser relay
  inputId: 0,  // thermostat

  // ---- Timing & anti-chatter ---------------------------------------------
  sampleMs: 10000,           // control + poll interval
  startupDelayMs: 30000,     // delay before trusting the input enough to record "reached temp"
  minDwellMs: 120000,        // minimum time between relay changes (anti-chatter)
  importCapDebounceTicks: 3, // import cap must hold this many ticks before it sheds

  // ---- Persistence -------------------------------------------------------
  kvsKey: "geyser_flat_state",

  // ---- Fault reporting (virtual components) ------------------------------
  vc: {
    enabled: true,
    fault: 200, // boolean:200  any fault
    text: 200,  // text:200     fault codes, e.g. "grid,house" or "OK"
    onMin: 200, // number:200   relay minutes today
  },
  faultDelayMs: 60000, // a fault must persist this long before it is raised

  debug: true,
};
// ===========================================================================

let state = {
  // grid power (smoothed)
  gridW: 0.0,        // watts, +import / -export
  gridTs: 0,         // state.nowMs of the last good reading
  gridFresh: false,  // is gridW usable (had a reading, not stale)?
  emInFlight: false, // an HTTP.GET is outstanding
  emReqMs: 0,        // state.nowMs the outstanding request started

  // time
  minOfDay: 0,
  localDay: 0,       // local day index (shifted by resetHour)
  timeFresh: false,  // is the clock usable (NTP synced)?

  // I/O
  relayOn: false,    // current switch:0 output
  demandRaw: false,  // thermostat calling for heat
  demandValid: false, // is the input giving a usable level?

  // daily "reached temperature" memory (persisted)
  reachedToday: false,
  reachedDay: 0,

  // bookkeeping
  nowMs: 0,
  lastSwitchMs: -100000000, // far past so the first switch is never dwell-blocked
  importCapStreak: 0,

  // house diverter
  houseKw: 0.0,
  houseTs: 0,
  houseFresh: false,
  houseInFlight: false,
  houseReqMs: 0,
  httpTurn: 0,

  // relay on-time today (blind "reached" inference, persisted)
  onS: 0,
  onSavedMs: 0,
  wasOn: false,

  // misc local channel (KVS + virtual components), one call at a time
  miscInFlight: false,
  miscReqMs: 0,
  kvsDirty: false,
  kvsErr: false,
  pub: { fault: null, text: null, onMin: null },
  vcWarned: false,
  since: { grid: -1, house: -1, clock: -1, kvs: -1 },
  faultText: "OK",

  // boot gates
  bootGuardDone: false,
  kvsLoaded: false,
};

function log(msg) {
  if (CONFIG.debug) print("[geyser] " + msg);
}

function clamp(x, lo, hi) {
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

// Parse a two-digit field (e.g. "07") starting at index i. Returns -1 on garbage.
// Avoids JSON.parse (rejects leading zeros) and parseInt (flaky on some mJS builds).
function twoDigit(s, i) {
  let a = s.charCodeAt(i) - 48;
  let b = s.charCodeAt(i + 1) - 48;
  if (a < 0 || a > 9 || b < 0 || b > 9) return -1;
  return a * 10 + b;
}

// ---- Pure decision logic (no I/O; unit-tested directly) --------------------

// kWexport is the AVAILABLE surplus: grid export plus whatever the house
// diverter is soaking up (houseKw), net of any import.
function computeKW(gridW, houseKw) {
  let hk = (typeof houseKw === "number") ? houseKw : 0.0;
  let imp = gridW > 0 ? gridW / 1000.0 : 0.0;
  let avail = hk - gridW / 1000.0;
  return { kWimport: imp, kWexport: avail > 0 ? avail : 0.0 };
}

// True when an ON rule fires. ctx: {demand, kWimport, kWexport, minOfDay,
// reachedTemp, timeFresh, gridFresh}.
function decideOn(ctx) {
  if (!ctx.demand) return false;
  // Export-driven terms need a usable grid reading.
  if (ctx.gridFresh) {
    if (ctx.kWexport >= CONFIG.power.onExportAnytime) return true;
    if (ctx.timeFresh && ctx.minOfDay >= CONFIG.t10 &&
        ctx.kWexport >= CONFIG.power.onExportAfter10) return true;
  }
  // Time-driven terms need a usable clock.
  if (ctx.timeFresh) {
    if (ctx.minOfDay >= CONFIG.t11) return true;
    if (ctx.minOfDay >= CONFIG.t15 && !ctx.reachedTemp) return true;
  }
  return false;
}

// True when the import cap says shed (instantaneous; debounce is applied in tick).
// Excludes the "not demanding" case — tick handles that as an immediate OFF.
function decideOff(ctx) {
  if (!ctx.gridFresh) return false; // can't measure import -> can't enforce the cap
  let cap;
  if (!ctx.timeFresh) {
    cap = CONFIG.power.importCapBefore10; // unknown time -> use the stricter cap
  } else if (ctx.minOfDay < CONFIG.t10) {
    cap = CONFIG.power.importCapBefore10;
  } else {
    cap = CONFIG.power.importCapAfter10;
  }
  return ctx.kWimport > cap;
}

// ---- Readers --------------------------------------------------------------

function readInputs() {
  let sw = Shelly.getComponentStatus("switch:" + CONFIG.switchId);
  state.relayOn = (sw && sw.output === true) ? true : false;

  if (!CONFIG.thermostat) {
    state.demandValid = false; // blind: never infer "reached" from the input
    state.demandRaw = true;    // demand assumed; the thermostat cuts the element
    return;
  }
  let inp = Shelly.getComponentStatus("input:" + CONFIG.inputId);
  if (inp && inp.state !== null && inp.state !== undefined) {
    state.demandValid = true;
    state.demandRaw = (inp.state === true);
  } else {
    state.demandValid = false; // input mis-typed as "button", or unavailable
    state.demandRaw = false;   // unknown -> treat as no demand (safe: won't heat)
  }
}

function readClock() {
  let sys = Shelly.getComponentStatus("sys");
  if (!sys || typeof sys.time !== "string" || sys.time.length < 5 ||
      typeof sys.unixtime !== "number" || sys.unixtime <= 0) {
    state.timeFresh = false;
    return;
  }
  let hh = twoDigit(sys.time, 0);
  let mm = twoDigit(sys.time, 3);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    state.timeFresh = false;
    return;
  }
  state.minOfDay = hh * 60 + mm;

  // Local day index. Prefer the device's utc_offset; otherwise derive it from
  // the (unixtime, local HH:MM) pair. resetHour shifts the day boundary.
  let off = sys.utc_offset;
  if (off === null || off === undefined) {
    let utcMin = Math.floor((sys.unixtime % 86400) / 60);
    let d = state.minOfDay - utcMin;
    while (d <= -720) { d += 1440; }
    while (d > 840) { d -= 1440; }
    off = d * 60;
  }
  state.localDay = Math.floor((sys.unixtime + off - CONFIG.resetHour * 3600) / 86400);
  state.timeFresh = true;
}

// ---- Remote grid power (async) --------------------------------------------

function fetchGrid() {
  if (state.houseInFlight) return; // one HTTP request at a time
  if (state.emInFlight) {
    // Re-arm if a previous request got stuck (never called back).
    if ((state.nowMs - state.emReqMs) > (CONFIG.em.timeoutS * 1000 + 5000)) {
      state.emInFlight = false;
    } else {
      return; // one in flight already (Shelly caps concurrent RPC)
    }
  }
  state.emInFlight = true;
  state.emReqMs = state.nowMs;
  Shelly.call("HTTP.GET", { url: CONFIG.em.url, timeout: CONFIG.em.timeoutS }, onGrid);
}

function onGrid(result, ec, em) {
  state.emInFlight = false;
  if (ec !== 0) { log("EM http err: " + em); return; }           // transport failure
  if (!result || result.code !== 200) {
    log("EM http code " + (result ? result.code : "none"));
    return;
  }
  let st = null;
  try {
    st = JSON.parse(result.body);
  } catch (e) {
    log("EM bad JSON");
    return;
  }
  if (!st || typeof st.act_power !== "number") { log("EM no act_power"); return; }

  let raw = st.act_power * CONFIG.em.scale;
  if (!state.gridFresh) {
    state.gridW = raw; // (re)seed the EMA after a cold start or staleness gap
  } else {
    state.gridW = state.gridW + CONFIG.em.smoothAlpha * (raw - state.gridW);
  }
  state.gridTs = state.nowMs;
  state.gridFresh = true;
}

// ---- House diverter status (async) -----------------------------------------

function fetchHouse() {
  if (CONFIG.house.url === null || state.emInFlight) return;
  if (state.houseInFlight) {
    if ((state.nowMs - state.houseReqMs) > (CONFIG.house.timeoutS * 1000 + 5000)) {
      state.houseInFlight = false;
    } else {
      return;
    }
  }
  state.houseInFlight = true;
  state.houseReqMs = state.nowMs;
  Shelly.call("HTTP.GET", { url: CONFIG.house.url, timeout: CONFIG.house.timeoutS }, onHouse);
}

function onHouse(result, ec, em) {
  state.houseInFlight = false;
  if (ec !== 0 || !result || result.code !== 200) return;
  let st = null;
  try { st = JSON.parse(result.body); } catch (e) { return; }
  if (!st || typeof st.kw !== "number") return;
  state.houseKw = st.kw > 0 ? st.kw : 0.0;
  state.houseTs = state.nowMs;
  state.houseFresh = true;
}

// Alternate the two remote reads so only one HTTP request is ever in flight.
function fetchRemote() {
  state.httpTurn++;
  if (CONFIG.house.url !== null && (state.httpTurn % 2) === 0) fetchHouse();
  else fetchGrid();
}

// ---- Persistence (KVS, survives power loss) --------------------------------

function loadState() {
  Shelly.call("KVS.Get", { key: CONFIG.kvsKey }, onKvsLoad);
}

function onKvsLoad(res, ec, em) {
  // A missing key returns an error (ec != 0) -> first boot, keep defaults.
  if (ec === 0 && res) {
    let v = res.value;
    if (typeof v === "string") {
      try { v = JSON.parse(v); } catch (e) { v = null; }
    }
    if (v && typeof v.day === "number") {
      state.reachedDay = v.day;
      state.reachedToday = (v.reached === true);
      state.onS = (typeof v.onS === "number") ? v.onS : 0;
    }
  }
  state.kvsLoaded = true;
}

// Writes now if the misc channel is free, otherwise on the next tick.
function saveState() {
  state.kvsDirty = true;
  state.onSavedMs = state.nowMs;
  if (miscFree()) writeKvs();
}

function writeKvs() {
  state.kvsDirty = false;
  let value = JSON.stringify({
    day: state.reachedDay, reached: state.reachedToday, onS: Math.round(state.onS),
  });
  state.miscInFlight = true;
  state.miscReqMs = state.nowMs;
  Shelly.call("KVS.Set", { key: CONFIG.kvsKey, value: value }, onKvsSave);
}

function onKvsSave(res, ec, em) {
  state.miscInFlight = false;
  state.kvsErr = (ec !== 0);
  if (ec !== 0) log("KVS.Set failed: " + em);
}

function miscFree() {
  if (state.miscInFlight && (state.nowMs - state.miscReqMs) > 10000) state.miscInFlight = false;
  return !state.miscInFlight;
}

function onMisc(res, ec, em) {
  state.miscInFlight = false;
  if (ec !== 0 && !state.vcWarned) {
    state.vcWarned = true; // missing virtual component: warn once, not a fault
    log("virtual component update failed: " + em);
  }
}

function vcSet(method, id, value) {
  state.miscInFlight = true;
  state.miscReqMs = state.nowMs;
  Shelly.call(method, { id: id, value: value }, onMisc);
}

// One pending KVS write, else one changed virtual-component value, per tick.
function serviceMisc() {
  if (!miscFree()) return;
  if (state.kvsDirty) { writeKvs(); return; }
  let v = CONFIG.vc;
  if (!v.enabled) return;
  let p = state.pub;
  let fault = state.faultText !== "OK";
  let onMin = Math.floor(state.onS / 60);
  if (p.fault !== fault) { p.fault = fault; vcSet("Boolean.Set", v.fault, fault); return; }
  if (p.text !== state.faultText) { p.text = state.faultText; vcSet("Text.Set", v.text, state.faultText); return; }
  if (p.onMin !== onMin) { p.onMin = onMin; vcSet("Number.Set", v.onMin, onMin); }
}

// ---- Faults ----------------------------------------------------------------

function faultPresent(key, present) {
  if (!present) {
    state.since[key] = -1;
    return false;
  }
  if (state.since[key] < 0) state.since[key] = state.nowMs;
  return (state.nowMs - state.since[key]) >= CONFIG.faultDelayMs;
}

function updateFaults() {
  let list = "";
  if (faultPresent("grid", !state.gridFresh)) list = list + ",grid";
  if (faultPresent("house", CONFIG.house.url !== null && !state.houseFresh)) list = list + ",house";
  if (faultPresent("clock", !state.timeFresh)) list = list + ",clock";
  if (faultPresent("kvs", state.kvsErr)) list = list + ",kvs";
  state.faultText = list.length > 0 ? list.slice(1) : "OK";
}

// ---- Blind "reached today" from relay on-time --------------------------------

function trackOnTime() {
  if (state.relayOn) state.onS += CONFIG.sampleMs / 1000;
  if (CONFIG.thermostat || !state.kvsLoaded) {
    state.wasOn = state.relayOn;
    return;
  }
  if (!state.reachedToday && state.onS >= CONFIG.reachedOnMin * 60) {
    state.reachedToday = true;
    saveState();
    log("on-time reached " + CONFIG.reachedOnMin + " min -> hot today");
  } else if ((state.wasOn && !state.relayOn) ||
             (state.relayOn && (state.nowMs - state.onSavedMs) >= CONFIG.onTimeSaveMs)) {
    saveState();
  }
  state.wasOn = state.relayOn;
}

// New local day -> clear the "reached temp" memory (write-on-change only).
function reconcileDay() {
  if (state.localDay !== state.reachedDay) {
    state.reachedDay = state.localDay;
    state.reachedToday = false;
    state.onS = 0;
    saveState();
    log("daily reset, day=" + state.localDay);
  }
}

// Tank at setpoint (thermostat satisfied) -> it reached temp today.
function recordReached() {
  if (!state.demandRaw && !state.reachedToday) {
    state.reachedToday = true;
    saveState();
    log("reached temp today");
  }
}

// ---- Actuator -------------------------------------------------------------

function setRelay(on, force) {
  if (on === state.relayOn) return; // already in the desired state (no redundant RPC)
  if (!force && (state.nowMs - state.lastSwitchMs) < CONFIG.minDwellMs) {
    log("dwell: holding " + (state.relayOn ? "ON" : "OFF") + ", wanted " + (on ? "ON" : "OFF"));
    return;
  }
  state.lastSwitchMs = state.nowMs;
  state.relayOn = on; // optimistic; reconciled next tick from getComponentStatus
  Shelly.call("Switch.Set", { id: CONFIG.switchId, on: on }, onSwitchSet);
  log("switch -> " + (on ? "ON" : "OFF"));
}

function onSwitchSet(res, ec, em) {
  if (ec !== 0) log("Switch.Set failed: " + em);
}

// ---- Main loop ------------------------------------------------------------

function tick() {
  state.nowMs += CONFIG.sampleMs;

  readInputs();
  readClock();

  // Expire stale remote readings.
  if (state.gridFresh && (state.nowMs - state.gridTs) > CONFIG.gridMaxAgeMs) {
    state.gridFresh = false;
    log("grid reading stale -> unknown");
  }
  if (state.houseFresh && (state.nowMs - state.houseTs) > CONFIG.house.maxAgeMs) {
    state.houseFresh = false;
    state.houseKw = 0.0;
    log("house diverter stale -> houseKw 0");
  }

  // Daily reset, once the clock and persisted state are both ready.
  if (state.kvsLoaded && state.timeFresh) reconcileDay();

  trackOnTime();

  let kw = computeKW(state.gridW, state.houseFresh ? state.houseKw : 0.0);
  let ctx = {
    demand: state.demandRaw,
    kWimport: kw.kWimport,
    kWexport: kw.kWexport,
    minOfDay: state.minOfDay,
    reachedTemp: state.reachedToday,
    timeFresh: state.timeFresh,
    gridFresh: state.gridFresh,
  };

  // Debounce the import cap so a brief spike from another load doesn't shed heat.
  if (decideOff(ctx)) {
    if (state.importCapStreak < CONFIG.importCapDebounceTicks) state.importCapStreak++;
  } else {
    state.importCapStreak = 0;
  }
  let importCapOff = state.importCapStreak >= CONFIG.importCapDebounceTicks;

  let lastResort = ctx.demand && ctx.timeFresh &&
    ctx.minOfDay >= CONFIG.t15 && !ctx.reachedTemp;
  // No clock (e.g. internet down after an outage): behave like a plain
  // thermostat geyser so it can never lock off. The import cap is skipped,
  // since it would otherwise cycle the relay every dwell period.
  let noClock = ctx.demand && !ctx.timeFresh;

  let desired;
  let force = false;
  if (!ctx.demand) {
    desired = false; force = true;        // satisfied tank -> off now, bypass dwell
  } else if (lastResort || noClock) {
    desired = true;                       // evening guarantee / no clock, overrides import cap
  } else if (importCapOff) {
    desired = false;                      // importing too much -> shed
  } else if (decideOn(ctx)) {
    desired = true;
  } else {
    desired = state.relayOn;              // HOLD (deadband / no active trigger)
  }

  setRelay(desired, force);

  // Only trust the input for the daily flag after the startup guard.
  if (state.bootGuardDone && state.kvsLoaded && state.demandValid) recordReached();

  updateFaults();
  fetchRemote(); // refresh grid / house for the next tick (async, one at a time)
  serviceMisc();

  if (CONFIG.debug) {
    log("demand=" + ctx.demand + " gridW=" + Math.floor(state.gridW) +
      " houseKw=" + state.houseKw + " onMin=" + Math.floor(state.onS / 60) +
      " f=" + state.faultText +
      " m=" + ctx.minOfDay + " reached=" + ctx.reachedTemp +
      " gridFresh=" + ctx.gridFresh + " capOff=" + importCapOff +
      " lastResort=" + lastResort + " -> " + (desired ? "ON" : "OFF"));
  }
}

function onStartupElapsed() {
  state.bootGuardDone = true;
  log("startup guard elapsed");
}

// One-time sanity check. Turning the element on swings grid power by geyserKw;
// if that swing is wider than the gap between the ON and OFF thresholds, the
// relay would cycle (the dwell + debounce only soften it). Warn so a new user
// can widen the thresholds for their element size.
function checkConfig() {
  let p = CONFIG.power;
  let deadband = p.importCapAfter10 + p.onExportAfter10;
  if (p.geyserKw > deadband) {
    log("WARN: geyserKw " + p.geyserKw + " kW exceeds the surplus deadband " +
      deadband + " kW (importCapAfter10 + onExportAfter10) — expect on/off cycling.");
  }
}

function start() {
  loadState(); // async KVS.Get -> sets kvsLoaded
  checkConfig();
  Timer.set(CONFIG.startupDelayMs, false, onStartupElapsed);
  Timer.set(CONFIG.sampleMs, true, tick);
  log("started; geyser " + CONFIG.power.geyserKw + " kW");
}

start();
