// house-diverter — parallel-PID solar diverter + geyser-1 temperature keeper.
//
// Runs on a Shelly Dimmer 0/1-10V PM Gen3 whose 0-10V output drives a
// phase-angle power regulator feeding two 2 kW house geysers:
//   - Geyser 1 is always on the regulator. A DS18B20 (add-on, temperature:100)
//     sits on its HOT OUTLET PIPE, so tank temperature is ESTIMATED (see tank).
//   - Geyser 2 joins via a contactor on its own Shelly 1 Mini, which runs its own
//     g2-controller script (decides from this script's status endpoint). This
//     script only polls that relay to know the connected element kW.
// The solar-diversion PI runs on the EM Gen3 (em-diverter): every 2 s it sends
// the wanted diversion in kW to this script's "div" endpoint and gets back the
// kW actually applied (for its anti-windup) and the connected element kW.
//
// Control: several demands, the GREATEST wins (u = max):
//   uDiv     wanted diversion kW from the EM, as % of connected element kW
//   uTemp    P controller on the tank temperature around the SCHEDULED minimum
//            g1_min (10 °C 22:00-04:00, 50 °C 04:00-12:00 and 20:00-22:00,
//            55 °C 12:00-20:00), with a static-loss feed-forward u0 so it
//            settles exactly AT the setpoint:
//            u = u0(SP) + (SP - T)/bandC*100; u0 = loss(SP)/g1Kw
//   past     100 % in the afternoon if the tank has not reached 60 °C for 7 days
//            (any heating counts — solar resets the week; date kept in KVS)
// and then a HARD MAXIMUM: at tEst >= maxC every demand is overridden to 0 %.
// Geyser 1's thermostat is set to 90 °C, so this software limit is what keeps
// the tank (and geyser 2, which shares the regulator) from overheating.
// uTemp has no integral; the EM's PI tracks the applied kW, so handovers are
// bumpless and nothing winds up on either device.
// u is % of CONNECTED element power (linear in kW); a calibrated curve maps it to
// dimmer brightness (the regulator is non-linear, cuts off above 0 V, saturates
// below 10 V).
//
// Faults surface on virtual components (Shelly cloud app): boolean fault flag,
// text fault codes, enum mode, number tEst / u. Status JSON for the flat-geyser
// controller: http://<this-ip>/script/<id>/status
//
// SETUP: see house-diverter/README.md (virtual components, Light config,
// calibration, schedule watchdog). Paste or deploy the stripped build from dist/.
//
// Engine: Shelly mJS (ES5.1 subset). `let` only, no arrow functions, no classes,
// no closures over locals, NO HOISTING (every function is declared before the
// single top-level start() call at the bottom). <= 5 RPC calls in flight: this
// script uses at most 3 channels (other HTTP, Light.Set, misc local).

// ===========================================================================
//  VARIABLE SECTION — edit everything in here.
// ===========================================================================
let CONFIG = {
  // ---- Diversion command from the EM (em-diverter) --------------------------
  divMaxAgeMs: 10000,  // no command for this long -> diversion 0 (EM silent)
  sampleMs: 2000,      // control loop period

  // ---- Elements (kW) -------------------------------------------------------
  // New geysers 2026-12-25: 3 kW / 230 V elements (~18 ohm), measured via the
  // EM at ~240 V: geyser 1 3.15-3.35 kW, geyser 2 3.08-3.18 kW.
  g1Kw: 3.2,
  g2Kw: 3.15,

  // ---- Regulator circuit current limit (20 A circuit: NEVER above 18 A) ------
  // The output is capped so that the RMS current of whatever MAY be connected
  // stays <= maxA: I = sqrt(u/100) * V * sum(1/ohm). One element at full is
  // ~14 A (no cap); both connected (which .24 never does) caps u at ~40 %. An
  // unknown geyser 2 relay counts as connected.
  amps: {
    maxA: 18,
    g1Ohm: 18.0,
    g2Ohm: 18.0,
    vDefault: 253, // supply voltage when the dimmer can't read it (230 V + 10 %)
  },

  // ---- Geyser 1 minimum temperature (proportional band) --------------------
  temp: {
    sensor: "temperature:100", // DS18B20 on the hot outlet pipe
    // g1_min schedule [fromMinuteOfDay, °C], ascending, from 00:00. Applies
    // inside the grid-heating window (win). Unknown clock -> the highest.
    sched: [[0, 10], [240, 50], [720, 55], [1200, 50], [1320, 10]],
    // 22:00-04:00 10, 04:00 50, 12:00 55, 20:00 50
    bandC: 2,  // P band: 100 % at ~SP - bandC, 0 % just above SP (SP + bandC*u0)
    hystC: 2,  // model fallback: boot estimate SP - hystC - 0.5 (no sensor)
    maxC: 65,     // HARD MAXIMUM: all heating stops at or above this ...
    maxHystC: 2,  // ... and resumes below maxC - maxHystC
    overC: 3,     // estimate this far above maxC -> "overtemp" fault
  },

  // ---- Pasteurisation: reach targetC at least every everyDays ----------------
  past: {
    targetC: 60,
    everyDays: 7,
    fromMin: 780,   // 13:00 — afternoon, so morning solar gets the first go
    untilMin: 1320, // 22:00 (night: no grid heating)
  },

  // ---- Grid-heating window (local minutes of day) ---------------------------
  win: { fromMin: 0, untilMin: 1440 }, // all day: the night minimum is in sched

  // ---- Daily guarantees ------------------------------------------------------
  guar: {
    atMin: 900,    // 15:00: check what each geyser got today
    g1MinKwh: 0,   // geyser 1 heat (kWh) below this -> 100 % until met (0 = off)
  },

  // ---- Tank estimate (outlet-pipe sensor) ------------------------------------
  tank: {
    // The DS18B20 is clamped (copper wire, thermal paste, insulated) to the
    // brass outlet fitting screwed into the tank, so it reads the tank-top
    // temperature directly: control on it. The model below only bridges a
    // missing sensor (and is used for everything when sensorIsTank is false).
    sensorIsTank: true,
    sensorOffsetC: 0,  // tank top = sensor + offset
    litres: 150,
    // Static loss coefficient W/K: start value, then learnt from draw corrections
    // (persisted). 2026-11-15: geyser 1 has an internal leak (wet insulation),
    // so it starts high. SANS 151 new 150 L ~1.75.
    uaWK: 2.0, // new tank 2026-12-25 (the leaky one had needed ~6)
    adapt: { gain: 0.3, minH: 2, minUa: 1.5, maxUa: 20 },
    ambC: 20,   // ambient around the geyser
    thermostatC: 90,   // estimate never exceeds the real thermostat cut-out
    flowRiseC: 1.0,    // pipe rise within flowWindowS -> hot water is flowing
    flowWindowS: 60,
    drawMinS: 45,      // shorter draws may only correct the estimate upwards
    coolC: 0.3,        // pipe this far below its peak -> draw ended
  },

  // ---- Contactors: polled alternately, one per tick --------------------------
  // Geyser 1 contactor (.25; .24 commands it, its g1-boot script switches it on
  // if .24 is dead). Every OFF carries toggle_after: unknown -> assume connected
  // (the conservative choice for the current cap).
  g1: {
    enabled: true,
    url: "http://192.168.1.25/rpc/Switch.GetStatus?id=0",
    staleMs: 15000,
  },
  // Geyser 2 (.24 runs g2-controller, the staging brain): its status endpoint
  // gives the relay (output) and force (weekly grid pasteurisation of geyser 2).
  g2: {
    enabled: true,
    sensor: "temperature:101", // DS18B20 on geyser 2's outlet fitting (this add-on)
    maxC: 68,                  // backstop: no heat into geyser 2 alone at/above this (g2_max)
    url: "http://192.168.1.24/script/1/status",
    timeoutS: 3,
    staleMs: 15000, // no good reading for this long -> assume geyser 2 off
  },

  // ---- Flat-geyser controller watch ------------------------------------------
  flat: {
    url: "http://192.168.1.22/rpc/Script.GetStatus?id=1",
    everyMs: 60000,
    timeoutS: 3,
  },

  // ---- Output to the regulator (light:0, 0-10V) ------------------------------
  out: {
    lightId: 0,
    // [demand %, brightness %] pairs, ascending. Demand = % of connected element
    // power. Fill from the calibration sweep; first pair = cut-off brightness.
    // Calibrated 2026-11-14 (tools/calibrate.js, house load steady): cut-off
    // ~25 %, full power (1.88 kW) from 80 %.
    curve: [[0, 24], [3, 28], [7.8, 32], [14.1, 36], [23.3, 40], [32.9, 44], [45.3, 48],
      [54.5, 52], [64, 56], [72, 60], [90.4, 70], [100, 80]],
    onPct: 1,         // light turns on at demand >= onPct (brightness 25, the cut-off) ...
    offPct: 0,        // ... and off at demand <= offPct (0: only when nothing is wanted)
    minStep: 0.5,     // brightness change needed to send a new Light.Set
    wholeSteps: true,  // fw 2.0.3 silently IGNORES fractional brightness: round
    transitionS: 0.5,  // firmware minimum (Light.Set rejects < 0.5 s with -103)
    toggleAfterS: 120, // light self-drops if not re-asserted (dead script)
    reassertMs: 30000,
  },

  // ---- Fault reporting (virtual components) ----------------------------------
  vc: {
    enabled: true,
    fault: 200,  // boolean:200
    text: 200,   // text:200
    mode: 200,   // enum:200 (idle, divert, temp, g1guar, g2past, past, hot)
    tEst: 200,   // number:200
    u: 201,      // number:201
  },
  faultDelayMs: 60000, // a fault must persist this long before it is raised

  resetHour: 4,          // daily accumulators reset at this local hour
  kvsKey: "hdiv",
  kvsEveryMs: 900000,    // persist at most every 15 min (flash wear)

  debug: true,
  logEveryTicks: 5,
};
// ===========================================================================

let state = {
  nowMs: 0,
  ticks: 0,

  // grid
  divKw: 0.0,        // wanted diversion kW from the EM
  divTs: -100000000, // nowMs of the last command
  divFresh: false,

  // clock
  minOfDay: 0,
  localDay: 0,
  unixtime: 0,
  timeFresh: false,

  // controllers
  uDiv: 0.0,
  uTemp: 0.0,
  u: 0.0,
  src: "idle",

  // tank estimate
  tEst: null,
  tPipe: null,
  pipeRef: null,
  pipeRefMs: 0,
  inDraw: false,
  drawPeak: 0.0,
  drawStartMs: 0,
  drawEst0: 0,       // model estimate when the draw started
  ua: null,          // learnt loss coefficient (null = CONFIG.tank.uaWK)
  lossInt: 0,        // integral of (est - ambient) dt [K s] since the last correction
  corrMs: -1,        // nowMs of the last draw correction (-1 = none since boot)

  // daily accumulators (persisted)
  accDay: -1,
  g1Kwh: 0.0,
  g1Guar: false,
  hot: false,        // hard maximum active
  pastTs: 0,         // unixtime the estimate last reached past.targetC (persisted)
  pastSaved: 0,      // pastTs as last written to KVS
  pastActive: false,

  // contactors (read from their Shellys)
  g1On: true,        // unknown -> connected (conservative for the current cap)
  g1Ms: -100000000,
  g1Fails: 0,
  g2On: false,
  g2Force: false,
  g2Ms: -100000000,  // last good reading
  g2Fails: 0,
  relayNext: "g1",
  need: false,       // geyser 1 wants heat (reported to the staging brain)
  tG2: null,         // geyser 2 tank (outlet-fitting sensor)
  volts: null,       // supply voltage (dimmer's own measurement)
  cap: 100,          // current-limit cap on u (%)

  // other-HTTP channel (G2 relay poll + flat watch)
  ohInFlight: false,
  ohReqMs: 0,
  ohKind: "",
  flatPollMs: -100000000,
  flatFails: 0,

  // output
  outOn: false,
  lastB: -1, // -1 = nothing sent yet (first command always goes out)
  lastOn: false,
  lightSentMs: -100000000,
  lightInFlight: false,
  lightReqMs: 0,
  lightErr: false,
  lightBad: false,   // light's actual state differs from what was sent

  // misc local channel (KVS + virtual components)
  miscInFlight: false,
  miscReqMs: 0,
  kvsLoaded: false,
  kvsPendT: null, // stored estimate waiting for the clock to be aged properly
  kvsPendTs: 0,
  kvsSavedMs: -100000000,
  kvsForce: false,
  kvsErr: false,
  savedT: -1000,
  savedE: -1,
  pub: { fault: null, text: null, mode: null, tEst: null, u: null },
  vcWarned: false,

  // faults: raw-since timestamps (-1 = not present) and the active list
  since: { em: -1, sensor: -1, sensor2: -1, clock: -1, g1: -1, g2: -1, flat: -1, light: -1, kvs: -1, overtemp: -1 },
  faultText: "OK",
};

function log(msg) {
  if (CONFIG.debug) print("[hdiv] " + msg);
}

function clamp(x, lo, hi) {
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

function round1(x) {
  return Math.round(x * 10) / 10;
}

// Two-digit field (e.g. "07") at index i; -1 on garbage.
function twoDigit(s, i) {
  let a = s.charCodeAt(i) - 48;
  let b = s.charCodeAt(i + 1) - 48;
  if (a < 0 || a > 9 || b < 0 || b > 9) return -1;
  return a * 10 + b;
}

// ---- Pure helpers (unit-tested directly) -----------------------------------

// Piecewise-linear lookup in [[x, y], ...] (x ascending), clamped at the ends.
function curveLookup(c, x) {
  if (x <= c[0][0]) return c[0][1];
  for (let i = 1; i < c.length; i++) {
    if (x <= c[i][0]) {
      let x0 = c[i - 1][0];
      let y0 = c[i - 1][1];
      let x1 = c[i][0];
      let y1 = c[i][1];
      if (x1 === x0) return y1;
      return y0 + (y1 - y0) * (x - x0) / (x1 - x0);
    }
  }
  return c[c.length - 1][1];
}

// Is minute-of-day m inside [from, until)? Handles windows that wrap midnight.
function inWindow(m, from, until) {
  if (from <= until) return m >= from && m < until;
  return m >= from || m < until;
}

// Static loss (kW) at tank temperature T.
function ua() {
  return state.ua === null ? CONFIG.tank.uaWK : state.ua;
}

function lossKw(T) {
  return Math.max(0, ua() * (T - CONFIG.tank.ambC)) / 1000;
}

// Loss as a cooling rate (°C per hour) at tank temperature T.
function lossCph(T) {
  return lossKw(T) * 3600 / (CONFIG.tank.litres * 4.186);
}

// Scheduled setpoint at minute-of-day m (unknown clock -> the highest one).
function setpoint() {
  let sc = CONFIG.temp.sched;
  let sp = sc[sc.length - 1][1];
  if (!state.timeFresh) {
    for (let i = 0; i < sc.length; i++) { if (sc[i][1] > sp) sp = sc[i][1]; }
    return sp;
  }
  for (let i = 0; i < sc.length; i++) {
    if (state.minOfDay >= sc[i][0]) sp = sc[i][1];
  }
  return sp;
}

// Feed-forward: the output (%) that exactly balances static loss at SP.
function u0(sp) {
  return lossKw(sp) / CONFIG.g1Kw * 100;
}

// Temperature demand: P controller with loss feed-forward, so the steady state
// (heat in = static loss) is exactly the setpoint.
function tempDemand(tEst, active) {
  if (!active || tEst === null) return 0;
  let t = CONFIG.temp;
  let sp = setpoint();
  return clamp(u0(sp) + (sp - tEst) / t.bandC * 100, 0, 100);
}

function connectedKw() {
  return (state.g1On ? CONFIG.g1Kw : 0) + (state.g2On ? CONFIG.g2Kw : 0);
}

// Learn the loss coefficient from a long-draw correction: the model drift since
// the last correction, divided by the loss integral over that time. Drift from
// heat-in errors or draws lands here too, so it moves slowly and is clamped.
function adaptUa(est0, peak) {
  let a = CONFIG.tank.adapt;
  if (state.corrMs >= 0 && state.lossInt > 0 && state.nowMs - state.corrMs >= a.minH * 3600000) {
    let d = (est0 - peak) * CONFIG.tank.litres * 4186 / state.lossInt;
    state.ua = clamp(ua() + a.gain * d, a.minUa, a.maxUa);
    state.kvsForce = true;
    log("draw: model " + round1(est0) + " pipe " + round1(peak) + " -> UA " + round1(state.ua));
  }
  state.lossInt = 0;
  state.corrMs = state.nowMs;
}

// Power the DIVERSION controller is putting in (what the flat geyser may claim).
// Grid top-up (uTemp / guarantees) is not surplus. (While uTemp leads, uDiv is
// tracking u, so it must not be read as diversion power.)
function estimateDivKw() {
  if (state.src !== "divert" || !state.outOn) return 0; // off below the floor: nothing diverted
  return state.u / 100 * connectedKw();
}

// Boot estimate when nothing better is known: just under the uTemp=100 % point,
// so geyser 1 gets a short top-up instead of being assumed hot.
function bootEst() {
  return setpoint() - CONFIG.temp.hystC - 0.5;
}

// ---- Readers ----------------------------------------------------------------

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
  state.unixtime = sys.unixtime;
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

function readPipe() {
  let st = Shelly.getComponentStatus(CONFIG.temp.sensor);
  state.tPipe = (st && typeof st.tC === "number") ? st.tC : null;
  let s2 = Shelly.getComponentStatus(CONFIG.g2.sensor);
  state.tG2 = (s2 && typeof s2.tC === "number") ? s2.tC : null;
  let l = Shelly.getComponentStatus("light:" + CONFIG.out.lightId);
  state.volts = (l && typeof l.voltage === "number" && l.voltage > 150) ? l.voltage : null;
}

// ---- Tank estimate ------------------------------------------------------------

// Advance the tank estimate by dt seconds using the power applied over the last
// interval (state.u), standby loss, and outlet-pipe corrections.
function updateTank(dt) {
  let k = CONFIG.tank;
  if (k.sensorIsTank && state.tPipe !== null) {
    state.tEst = state.tPipe + k.sensorOffsetC;
    state.inDraw = false;
    state.pipeRef = null;
    return;
  }
  let est = state.tEst;
  if (est === null) est = bootEst();
  if (state.g1On) est += (state.u / 100) * CONFIG.g1Kw * dt / (k.litres * 4.186);
  est -= lossCph(est) * dt / 3600;
  state.lossInt += Math.max(0, est - k.ambC) * dt;

  let p = state.tPipe;
  if (p !== null) {
    if (!state.inDraw &&
        (state.pipeRef === null || state.nowMs - state.pipeRefMs >= k.flowWindowS * 1000)) {
      state.pipeRef = p;
      state.pipeRefMs = state.nowMs;
    }
    if (!state.inDraw && p - state.pipeRef >= k.flowRiseC) {
      state.inDraw = true;
      state.drawPeak = p;
      state.drawStartMs = state.nowMs;
      state.drawEst0 = est;
    }
    if (state.inDraw) {
      if (p > state.drawPeak) {
        state.drawPeak = p;
      } else if (p <= state.drawPeak - k.coolC) {
        // Draw over: the peak is the tank-top temperature. Long draws correct
        // both ways; short ones (pipe may not have fully heated) only upwards.
        let long = state.nowMs - state.drawStartMs >= k.drawMinS * 1000;
        if (long) adaptUa(state.drawEst0, state.drawPeak);
        if (long || state.drawPeak > est) est = state.drawPeak;
        state.inDraw = false;
        state.pipeRef = p;
        state.pipeRefMs = state.nowMs;
      }
    }
    if (p > est) est = p; // the pipe can't be hotter than the tank
  } else {
    state.inDraw = false; // sensor missing: model-only
    state.pipeRef = null;
  }
  if (est > k.thermostatC) est = k.thermostatC;
  state.tEst = est;
}

// ---- Daily accumulators & guarantees -------------------------------------------

function accumulate(dt) {
  if (state.g1On) state.g1Kwh += (state.u / 100) * CONFIG.g1Kw * dt / 3600;
}

function reconcileDay() {
  if (state.timeFresh && state.kvsLoaded && state.localDay !== state.accDay) {
    state.accDay = state.localDay;
    state.g1Kwh = 0;
    state.kvsForce = true;
    log("daily reset, day=" + state.localDay);
  }
}

function updateGuarantees() {
  let g = CONFIG.guar;
  let t = CONFIG.temp;
  let late = state.timeFresh && state.accDay === state.localDay &&
    state.minOfDay >= g.atMin && inWindow(state.minOfDay, CONFIG.win.fromMin, CONFIG.win.untilMin);
  // A measured pipe temperature at or above the comfort band is real proof the
  // tank is hot (the pipe can only read below the tank): no energy top-up.
  let pipeHot = state.tPipe !== null && state.tPipe >= setpoint();
  state.g1Guar = late && state.g1Kwh < g.g1MinKwh && !pipeHot;
}

// Hard maximum with hysteresis on the tank estimate.
function updateMax() {
  let t = CONFIG.temp;
  if (state.hot) {
    if (state.tEst < t.maxC - t.maxHystC) state.hot = false;
  } else if (state.tEst >= t.maxC) {
    state.hot = true;
    log("max temperature reached: heating stopped");
  }
}

// Pasteurisation: if the tank has not reached targetC for everyDays (by any
// means — solar counts), heat it there in the afternoon window. The date is
// kept in KVS (survives power cycles, firmware and script updates); unknown
// history starts the clock now.
function updatePast() {
  let c = CONFIG.past;
  if (!state.timeFresh) { state.pastActive = false; return; }
  if (state.pastTs <= 0) state.pastTs = state.unixtime;
  if (state.tEst >= c.targetC) {
    // reached (solar or grid): restart the week; persist now, then hourly
    if (state.pastActive || state.unixtime - state.pastSaved >= 3600) state.kvsForce = true;
    state.pastTs = state.unixtime;
    state.pastActive = false;
    return;
  }
  state.pastActive = (state.unixtime - state.pastTs >= c.everyDays * 86400) &&
    inWindow(state.minOfDay, c.fromMin, c.untilMin);
}

// ---- Controllers & selector ------------------------------------------------------

function control(dt) {
  let tempActive = !state.timeFresh ||
    inWindow(state.minOfDay, CONFIG.win.fromMin, CONFIG.win.untilMin);
  // Just after boot, a stored estimate may still be waiting for the clock to be
  // re-aged: give NTP up to 60 s before trusting the conservative boot estimate.
  if (state.kvsPendT !== null && state.nowMs < 60000) tempActive = false;
  state.uTemp = tempDemand(state.tEst, tempActive);

  let ck = connectedKw();
  state.uDiv = (state.divFresh && ck > 0) ? clamp(state.divKw / ck * 100, 0, 100) : 0;
  state.need = state.g1Guar || state.pastActive || state.uTemp > 0;

  let u = state.uDiv;
  let src = u > 0 ? "divert" : "idle";
  if (state.g1On) {
    if (state.uTemp > u) { u = state.uTemp; src = "temp"; }
    if (state.g1Guar) { u = 100; src = "g1guar"; }
    else if (state.pastActive) { u = 100; src = "past"; }
    if (state.hot) {
      u = 0;            // hard maximum overrides everything (geyser 1 connected)
      src = "hot";
    }
  } else if (state.g2On && state.g2Force) {
    u = 100;            // geyser 2 alone: weekly grid pasteurisation
    src = "g2past";
  }
  if (!state.g1On && state.g2On && state.tG2 !== null && state.tG2 >= CONFIG.g2.maxC) {
    u = 0;              // backstop: geyser 2 at its maximum
    src = "hot";
  }
  state.cap = capPct();
  if (u > state.cap) u = state.cap; // 18 A circuit limit, always last
  state.u = u;
  state.src = src;
}

// Highest output (%) that keeps the regulator current <= amps.maxA for every
// element that may be connected (geyser 2 counted while its relay is unknown).
function capPct() {
  let a = CONFIG.amps;
  let c = CONFIG.g2;
  // never read: maybe on for the first 150 s of uptime; lost: for 150 s after
  // the last reading (its ON self-expires after 120 s)
  let g2Maybe = state.g2On || (c.enabled && (state.g2Ms < 0 ? state.nowMs < 150000 :
    (state.nowMs - state.g2Ms > c.staleMs && state.nowMs - state.g2Ms < 150000)));
  let v = state.volts === null ? a.vDefault : state.volts * 1.02;
  let iFull = v * ((state.g1On ? 1 / a.g1Ohm : 0) + (g2Maybe ? 1 / a.g2Ohm : 0));
  if (iFull <= a.maxA) return 100;
  return 100 * (a.maxA / iFull) * (a.maxA / iFull);
}

// ---- Other-HTTP channel: the flat watch (when due), else one contactor per tick --

function ohFree() {
  if (state.ohInFlight && state.nowMs - state.ohReqMs > 10000) state.ohInFlight = false;
  return !state.ohInFlight;
}

// Readings too old -> fall back: geyser 1 connected, geyser 2 off (the EM's PI
// corrects the gain either way).
function staleRelays() {
  if (!CONFIG.g1.enabled) state.g1On = true;
  else if (!state.g1On && state.nowMs - state.g1Ms > CONFIG.g1.staleMs) {
    state.g1On = true;
    log("g1 relay state stale -> assume on");
  }
  if (!CONFIG.g2.enabled) { state.g2On = false; state.g2Force = false; }
  else if ((state.g2On || state.g2Force) && state.nowMs - state.g2Ms > CONFIG.g2.staleMs) {
    state.g2On = false;
    state.g2Force = false;
    log("g2 relay state stale -> assume off");
  }
}

function pollRelays() {
  staleRelays();
  if (!ohFree()) return;
  let kind = state.relayNext;
  state.relayNext = kind === "g1" ? "g2" : "g1";
  if (!CONFIG[kind].enabled) {
    kind = state.relayNext;
    if (!CONFIG[kind].enabled) return;
  }
  state.ohInFlight = true;
  state.ohReqMs = state.nowMs;
  state.ohKind = kind;
  Shelly.call("HTTP.GET", { url: CONFIG[kind].url, timeout: CONFIG.g2.timeoutS }, onOther);
}

function pollFlat() {
  if (state.nowMs - state.flatPollMs < CONFIG.flat.everyMs) return;
  if (!ohFree()) return;
  state.flatPollMs = state.nowMs;
  state.ohInFlight = true;
  state.ohReqMs = state.nowMs;
  state.ohKind = "flat";
  Shelly.call("HTTP.GET", { url: CONFIG.flat.url, timeout: CONFIG.flat.timeoutS }, onOther);
}

function onOther(res, ec, em) {
  try {
    state.ohInFlight = false;
    let ok = (ec === 0 && res && res.code === 200);
    if (state.ohKind === "flat") {
      let running = false;
      if (ok) {
        let st = null;
        try { st = JSON.parse(res.body); } catch (e) { st = null; }
        running = (st && st.running === true) ? true : false;
      }
      state.flatFails = running ? 0 : state.flatFails + 1;
      return;
    }
    let st = null;
    if (ok) {
      try { st = JSON.parse(res.body); } catch (e) { st = null; }
    }
    let good = st && typeof st.output === "boolean";
    if (state.ohKind === "g1") {
      if (good) {
        state.g1Fails = 0;
        state.g1Ms = state.nowMs;
        if (st.output !== state.g1On) log("g1 -> " + (st.output ? "ON" : "OFF"));
        state.g1On = st.output;
      } else state.g1Fails++;
      return;
    }
    if (good) {
      state.g2Fails = 0;
      state.g2Ms = state.nowMs;
      if (st.output !== state.g2On) log("g2 -> " + (st.output ? "ON" : "OFF"));
      state.g2On = st.output;
      state.g2Force = st.force === true;
    } else {
      state.g2Fails++;
    }
  } catch (e) {
    print("[hdiv] onOther error: " + e);
  }
}

// ---- Output -----------------------------------------------------------------------

function writeOutput() {
  let o = CONFIG.out;
  if (state.outOn) {
    if (state.u <= o.offPct) state.outOn = false;
  } else if (state.u >= o.onPct) {
    state.outOn = true;
  }
  let b = 0;
  if (state.outOn) {
    b = curveLookup(o.curve, state.u);
    if (o.wholeSteps) b = Math.round(b);
    b = clamp(b, 1, 100);
  }
  let changed = (state.outOn !== state.lastOn) || state.lastB < 0 ||
    Math.abs(b - state.lastB) >= o.minStep;
  let due = state.nowMs - state.lightSentMs >= o.reassertMs;
  if (!changed && !due) return;
  if (state.lightInFlight) {
    if (state.nowMs - state.lightReqMs <= 10000) return;
    state.lightInFlight = false; // stuck: re-arm
  }
  let params = { id: o.lightId, on: state.outOn, transition_duration: o.transitionS };
  if (state.outOn) {
    params.brightness = b;
    params.toggle_after = o.toggleAfterS;
  }
  state.lastB = b;
  state.lastOn = state.outOn;
  state.lightSentMs = state.nowMs;
  state.lightInFlight = true;
  state.lightReqMs = state.nowMs;
  Shelly.call("Light.Set", params, onLightSet);
}

// Read the light back: a command can be accepted but not applied (fw 2.0.3
// ignores fractional brightness). Mismatch -> resend; persisting -> "light" fault.
function checkLight() {
  let st = Shelly.getComponentStatus("light:" + CONFIG.out.lightId);
  if (!st || state.lightInFlight || state.lastB < 0 ||
      state.nowMs - state.lightSentMs < 4000) return;
  let bad = (st.output !== state.lastOn) ||
    (state.lastOn && typeof st.brightness === "number" &&
     Math.abs(st.brightness - state.lastB) > 1.5);
  if (bad && !state.lightBad) log("light mismatch: is " + st.output + "/" + st.brightness +
    ", sent " + state.lastOn + "/" + state.lastB);
  state.lightBad = bad;
  if (bad) state.lastB = -1; // resend next tick
}

function onLightSet(res, ec, em) {
  state.lightInFlight = false;
  state.lightErr = (ec !== 0);
  if (ec !== 0) {
    state.lastB = -1; // resend next tick
    log("Light.Set failed: " + em);
  }
}

// ---- Diversion command from the EM ------------------------------------------------

// kW applied over the last tick, as reported to the EM for its anti-windup.
// While the output waits below the switch-on threshold (onPct, at the
// regulator's cut-off) the demand itself is reported, not 0: a 0 reads as "dimmer limiting"
// and holds the EM's integral down, so a surplus under ~300 W never reached the
// threshold and was exported. Now the EM integrates up to it; at marginal
// surplus the output cycles between off and the floor, using the surplus on
// average.
function appliedKw() {
  return state.u / 100 * connectedKw();
}

// GET /script/<id>/div?kw=<kW>  ->  {applied, max}
function onDiv(req, res) {
  let q = (req && typeof req.query === "string") ? req.query : "";
  let i = q.indexOf("kw=");
  let kw = null;
  if (i >= 0) {
    let v = q.slice(i + 3);
    let amp = v.indexOf("&");
    if (amp >= 0) v = v.slice(0, amp);
    try { kw = JSON.parse(v); } catch (e) { kw = null; }
  }
  if (typeof kw === "number") {
    state.divKw = kw > 0 ? kw : 0;
    state.divTs = state.nowMs;
    state.divFresh = true;
    // Apply at once (not on the next 2 s tick): up to 2 s less loop delay.
    if (state.ticks > 0) {
      control(0);
      writeOutput();
    }
  }
  res.code = 200;
  res.headers = [["Content-Type", "application/json"]];
  res.body = JSON.stringify({
    applied: Math.round(appliedKw() * 1000) / 1000,
    max: Math.round(connectedKw() * state.cap / 100 * 1000) / 1000, // deliverable within 18 A
  });
  res.send();
}

// ---- Faults -----------------------------------------------------------------------

function raw(key, present) {
  if (!present) {
    state.since[key] = -1;
    return false;
  }
  if (state.since[key] < 0) state.since[key] = state.nowMs;
  return state.nowMs - state.since[key] >= CONFIG.faultDelayMs;
}

function updateFaults() {
  let list = "";
  if (raw("em", !state.divFresh)) list = list + ",em";
  if (raw("sensor", state.tPipe === null)) list = list + ",sensor";
  if (raw("sensor2", CONFIG.g2.enabled && state.tG2 === null)) list = list + ",sensor2";
  if (raw("clock", !state.timeFresh)) list = list + ",clock";
  if (raw("g1", CONFIG.g1.enabled && state.g1Fails >= 3)) list = list + ",g1";
  if (raw("g2", CONFIG.g2.enabled && state.g2Fails >= 3)) list = list + ",g2";
  if (raw("flat", state.flatFails >= 2)) list = list + ",flat";
  if (raw("light", state.lightErr || state.lightBad)) list = list + ",light";
  if (raw("kvs", state.kvsErr)) list = list + ",kvs";
  if (raw("overtemp", state.tEst >= CONFIG.temp.maxC + CONFIG.temp.overC)) list = list + ",overtemp";
  state.faultText = list.length > 0 ? list.slice(1) : "OK";
}

// ---- Misc local channel: KVS persistence first, then virtual components -----------

function miscFree() {
  if (state.miscInFlight && state.nowMs - state.miscReqMs > 10000) state.miscInFlight = false;
  return !state.miscInFlight;
}

function miscCall(method, params) {
  state.miscInFlight = true;
  state.miscReqMs = state.nowMs;
  Shelly.call(method, params, onMisc);
}

function onMisc(res, ec, em) {
  state.miscInFlight = false;
  if (ec !== 0 && !state.vcWarned) {
    state.vcWarned = true; // missing virtual component: warn once, not a fault
    log("misc RPC failed: " + em);
  }
}

function kvsValue() {
  return JSON.stringify({
    d: state.accDay,
    t: round1(state.tEst),
    ts: state.unixtime,
    e: Math.round(state.g1Kwh * 100) / 100,
    p: state.pastTs,
    a: state.ua === null ? null : round1(state.ua),
  });
}

function wantSave() {
  if (!state.kvsLoaded) return false;
  // Never persist before the clock is valid (ts would be useless) or while a
  // stored estimate is still waiting to be re-aged: that would overwrite a good
  // value with the conservative boot estimate.
  if (!state.timeFresh || state.kvsPendT !== null) return false;
  if (state.kvsForce) return true;
  if (state.nowMs - state.kvsSavedMs < CONFIG.kvsEveryMs) return false;
  return Math.abs(state.tEst - state.savedT) >= 0.5 ||
    Math.abs(state.g1Kwh - state.savedE) >= 0.05;
}

function saveState() {
  state.kvsForce = false;
  state.pastSaved = state.pastTs;
  state.kvsSavedMs = state.nowMs;
  state.savedT = state.tEst;
  state.savedE = state.g1Kwh;
  state.miscInFlight = true;
  state.miscReqMs = state.nowMs;
  Shelly.call("KVS.Set", { key: CONFIG.kvsKey, value: kvsValue() }, onKvsSave);
}

function onKvsSave(res, ec, em) {
  state.miscInFlight = false;
  state.kvsErr = (ec !== 0);
  if (ec !== 0) log("KVS.Set failed: " + em);
}

// Publish one changed virtual-component value per call.
function publish() {
  let v = CONFIG.vc;
  if (!v.enabled) return;
  let p = state.pub;
  let fault = state.faultText !== "OK";
  if (p.fault !== fault) { p.fault = fault; miscCall("Boolean.Set", { id: v.fault, value: fault }); return; }
  if (p.text !== state.faultText) { p.text = state.faultText; miscCall("Text.Set", { id: v.text, value: state.faultText }); return; }
  if (p.mode !== state.src) { p.mode = state.src; miscCall("Enum.Set", { id: v.mode, value: state.src }); return; }
  let t = Math.round(state.tEst * 2) / 2;
  if (p.tEst !== t) { p.tEst = t; miscCall("Number.Set", { id: v.tEst, value: t }); return; }
  let u = Math.round(state.u);
  if (p.u === null || Math.abs(p.u - u) >= 5 || (u === 0) !== (p.u === 0)) {
    p.u = u;
    miscCall("Number.Set", { id: v.u, value: u });
  }
}

function serviceMisc() {
  if (!miscFree()) return;
  if (wantSave()) { saveState(); return; }
  publish();
}

// ---- Boot: persisted state ----------------------------------------------------------

function loadState() {
  state.miscInFlight = true;
  state.miscReqMs = state.nowMs;
  Shelly.call("KVS.Get", { key: CONFIG.kvsKey }, onKvsLoad);
}

function onKvsLoad(res, ec, em) {
  try {
    state.miscInFlight = false;
    readClock();
    let v = null;
    if (ec === 0 && res) {
      v = res.value;
      if (typeof v === "string") {
        try { v = JSON.parse(v); } catch (e) { v = null; }
      }
    }
    if (v && typeof v.t === "number") {
      let hrs = (state.timeFresh && typeof v.ts === "number" && v.ts > 0) ?
        (state.unixtime - v.ts) / 3600 : -1;
      if (hrs >= 0 && hrs < 720) {
        state.tEst = Math.max(v.t - lossCph(v.t) * hrs, CONFIG.tank.ambC);
      } else {
        state.tEst = Math.min(v.t, bootEst()); // elapsed time unknown: be conservative
        if (!state.timeFresh && typeof v.ts === "number" && v.ts > 0) {
          state.kvsPendT = v.t; // re-age once the clock syncs (see agePending)
          state.kvsPendTs = v.ts;
        }
      }
    }
    if (v && typeof v.a === "number" && v.a > 0) state.ua = v.a;
    if (v && typeof v.p === "number" && v.p > 0) {
      state.pastTs = v.p;
      state.pastSaved = v.p;
    }
    if (v && typeof v.d === "number") {
      state.accDay = v.d;
      state.g1Kwh = typeof v.e === "number" ? v.e : 0;
    }
    if (v) {
      // What is stored now counts as "just saved": no immediate rewrite.
      state.kvsSavedMs = state.nowMs;
      state.savedT = state.tEst;
      state.savedE = state.g1Kwh;
        }
  } catch (e) {
    print("[hdiv] onKvsLoad error: " + e);
  }
  state.kvsLoaded = true;
}

// Boot without a clock started conservatively low. Once NTP syncs (normally
// seconds later), age the stored estimate properly and keep the higher value.
// Gives up after 10 min so a long-dead clock stays conservative.
function agePending() {
  if (state.kvsPendT === null) return;
  if (state.nowMs > 600000) { state.kvsPendT = null; return; }
  if (!state.timeFresh) return;
  let hrs = (state.unixtime - state.kvsPendTs) / 3600;
  if (hrs >= 0 && hrs < 720) {
    let aged = state.kvsPendT - lossCph(state.kvsPendT) * hrs;
    if (aged > state.tEst) state.tEst = aged;
  }
  state.kvsPendT = null;
}

// ---- Status endpoint (read by the flat-geyser controller) ---------------------------

function statusObj() {
  return {
    kw: Math.round(estimateDivKw() * 100) / 100,
    u: round1(state.u),
    uDiv: round1(state.uDiv),
    uTemp: round1(state.uTemp),
    src: state.src,
    g1: state.g1On,
    g2: state.g2On,
    need: state.need,
    sp: setpoint(),
    em: state.divFresh,
    want: state.divFresh ? Math.round(state.divKw * 100) / 100 : 0,
    tEst: round1(state.tEst),
    tPipe: state.tPipe,
    tG2: state.tG2,
    cap: round1(state.cap),
    faults: state.faultText,
  };
}

function onStatus(req, res) {
  res.code = 200;
  res.headers = [["Content-Type", "application/json"]];
  res.body = JSON.stringify(statusObj());
  res.send();
}

// ---- Main loop ----------------------------------------------------------------------

function step() {
  let dt = CONFIG.sampleMs / 1000;
  state.nowMs += CONFIG.sampleMs;
  state.ticks++;

  readClock();
  readPipe();
  agePending();
  if (!state.kvsLoaded && state.nowMs >= 30000) {
    state.kvsLoaded = true; // KVS.Get never answered: carry on with defaults
    log("KVS load timed out");
  }
  if (state.divFresh && state.nowMs - state.divTs > CONFIG.divMaxAgeMs) {
    state.divFresh = false;
    log("no diversion command from the EM");
  }

  reconcileDay();
  updateTank(dt);   // uses the u applied over the last interval
  accumulate(dt);
  updateGuarantees();
  updateMax();
  updatePast();
  control(dt);
  checkLight();
  writeOutput();
  updateFaults();

  pollFlat();
  pollRelays();
  serviceMisc();

  if (CONFIG.debug && state.ticks % CONFIG.logEveryTicks === 0) {
    log("dkw=" + state.divKw + " u=" + Math.round(state.u) + " " + state.src +
      " div=" + Math.round(state.uDiv) + " tmp=" + Math.round(state.uTemp) +
      " tE=" + round1(state.tEst) + " tP=" + state.tPipe + " g1=" + state.g1On + " g2=" + state.g2On +
      " kwh=" + round1(state.g1Kwh) + " f=" + state.faultText);
  }
}

function tick() {
  try {
    step();
  } catch (e) {
    print("[hdiv] tick error: " + e);
  }
}

function start() {
  state.tEst = bootEst();
  loadState();
  HTTPServer.registerEndpoint("status", onStatus);
  HTTPServer.registerEndpoint("div", onDiv);
  Timer.set(CONFIG.sampleMs, true, tick);
  log("started");
}

start();
