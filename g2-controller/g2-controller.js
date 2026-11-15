// g2-controller — house geyser staging, on geyser 2's Shelly 1 Mini Gen3 (.24).
//
// Both house geysers share the phase-angle regulator driven by the
// house-diverter (0-10V dimmer, .23). This script decides which of them are
// connected, from the dimmer's status endpoint and the EM's grid reading:
//   geyser 2: the local relay (contactor, normally open; ON carries toggle_after
//             so it drops if this script dies)
//   geyser 1: its own Shelly (.25, no script) over HTTP. Normally-open contactor,
//             so its power-on default is ON; every OFF carries toggle_after, so
//             geyser 1 reconnects by itself if this script or the network dies.
//
// Modes:
//   norm   geyser 1 connected. Geyser 2 joins while diversion is saturated and
//          geyser 1 is at/above its setpoint (the original rule).
//   store  geyser 1 OFF, geyser 2 alone takes the solar: entered while diversion
//          leads and geyser 1 is at/above store.aboveC (or at its max limit).
//          Left when geyser 1 needs heat, drops below aboveC - hystC, the sun
//          goes, or geyser 2 saturates (probe below).
//   past   weekly grid pasteurisation of geyser 2 (no sensor): geyser 1 OFF,
//          geyser 2 forced to 100 % by the dimmer until its thermostat cuts out.
// Probe: geyser 2 is opened for a few seconds and the grid step measured. A drop
// of ~g2Kw means it was drawing (in store: surplus exceeds geyser 2 -> both
// connected); no change means its thermostat has cut out (geyser 2 full, which
// also counts as pasteurised: thermostat set to 65 °C).
//
// Faults: boolean:200 / text:200 (house, em, g1, kvs, g2past).
//
// Engine: Shelly mJS (ES5.1 subset). `let` only, no arrow functions, no classes,
// no closures over locals, NO HOISTING (functions before the final start()).

// ===========================================================================
//  VARIABLE SECTION — edit everything in here.
// ===========================================================================
let CONFIG = {
  enabled: false, // true once geyser 2 is confirmed filled (element must never run dry)
  switchId: 0,
  g2Kw: 1.88,

  house: {
    url: "http://192.168.1.23/script/1/status",
    timeoutS: 3,
    staleMs: 15000, // older status -> geyser 1 on, geyser 2 off
  },
  em: {
    url: "http://192.168.1.21/rpc/EM1.GetStatus?id=0",
    staleMs: 20000,
  },
  g1: {
    enabled: true,
    url: "http://192.168.1.25/rpc/Switch.Set?id=0",
    timeoutS: 3,
    minOnMs: 300000, // reconnected geyser 1 stays on at least this long
  },

  // norm: geyser 2 alongside geyser 1
  onPct: 95,        // demand >= this for onMs (diversion leading) -> connect
  onMs: 60000,
  offPct: 30,       // demand <= this for offMs -> disconnect
  offMs: 60000,
  minOffMs: 300000, // geyser 2 stays off at least this long before re-closing
  hystC: 2,         // geyser 1 this far below its setpoint -> geyser 2 off

  store: {
    enabled: true,
    aboveC: 58,      // geyser 1 at/above this -> solar goes to geyser 2 alone
    hystC: 2,        // ... until geyser 1 drops below aboveC - hystC
    enterMs: 60000,  // diversion leading this long first
    bothPct: 45,     // from both-connected: only once demand fits geyser 2 alone
    idleMs: 300000,  // no diversion this long -> back to norm
  },
  probe: {
    settleMs: 6000,       // after opening geyser 2, wait this long for a reading
    drawFrac: 0.7,        // grid drop >= drawFrac * g2Kw -> geyser 2 was drawing
    fullFrac: 0.33,       // grid drop <  fullFrac * g2Kw -> thermostat cut out
    gapMs: 300000,        // minimum time between probes
    fullHoldMs: 7200000,  // geyser 2 counted full this long after a full probe
  },
  past: {
    enabled: true,
    everyDays: 7,
    fromMin: 780,          // 13:00 (morning solar first)
    untilMin: 1320,        // 22:00
    maxMs: 18000000,       // 5 h a day at most, then g2past fault, retry tomorrow
    probeEveryMs: 600000,  // probe for the thermostat cut-out every 10 min
    minOnMs: 60000,        // geyser 2 on this long before a probe
  },

  toggleAfterS: 300,
  reassertMs: 60000,

  sampleMs: 4000,
  vc: { enabled: true, fault: 200, text: 200 },
  faultDelayMs: 60000,
  kvsKey: "g2c",
  debug: true,
  logEveryTicks: 15,
};
// ===========================================================================

let state = {
  nowMs: 0,
  ticks: 0,
  st: null,          // latest dimmer status
  stMs: -100000000,
  grid: 0,           // EM act_power W (+import)
  gridMs: -100000000,
  inFlight: false,
  reqMs: 0,

  mode: "norm",
  on: false,         // geyser 2 relay output (read locally)
  onAtMs: -100000000,
  offAtMs: -100000000,
  sentMs: -100000000,
  bypass: false,     // next geyser 2 close skips the min-off dwell (probe resume)
  bothPending: false,
  highMs: 0,
  lowMs: 0,
  halfMs: 0,
  divMs: 0,
  idleMs: 0,

  wantG1: true,
  g1OnAtMs: -100000000,
  g1Sent: null,
  g1SentMs: -100000000,
  g1InFlight: false,
  g1ReqMs: 0,
  g1Fails: 0,

  probe: false,
  prWhy: "",
  prT0: 0,
  prP0: 0,
  lastProbeMs: -100000000,
  fullMs: -100000000,

  timeFresh: false,
  unixtime: 0,
  minOfDay: 0,
  pastTs: 0,         // unixtime geyser 2 last reached its thermostat (persisted)
  pastRunMs: 0,
  pastFail: false,
  kvsLoaded: false,
  kvsDirty: false,
  kvsErr: false,

  miscInFlight: false,
  miscReqMs: 0,
  pub: { fault: null, text: null },
  since: { house: -1, em: -1, g1: -1, kvs: -1, g2past: -1 },
  faultText: "OK",
};

function log(msg) {
  if (CONFIG.debug) print("[g2] " + msg);
}

function fresh() {
  return state.st !== null && state.nowMs - state.stMs <= CONFIG.house.staleMs;
}

function gridFresh() {
  return state.nowMs - state.gridMs <= CONFIG.em.staleMs;
}

// A grid reading recent enough to be the "before" sample of a probe.
function gridNow() {
  return state.nowMs - state.gridMs <= 2 * CONFIG.sampleMs;
}

function full() {
  return state.nowMs - state.fullMs < CONFIG.probe.fullHoldMs;
}

function inWindow(m, from, until) {
  if (from <= until) return m >= from && m < until;
  return m >= from || m < until;
}

function twoDigit(s, i) {
  let a = s.charCodeAt(i) - 48;
  let b = s.charCodeAt(i + 1) - 48;
  if (a < 0 || a > 9 || b < 0 || b > 9) return -1;
  return a * 10 + b;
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
  if (hh < 0 || mm < 0) {
    state.timeFresh = false;
    return;
  }
  state.minOfDay = hh * 60 + mm;
  state.unixtime = sys.unixtime;
  state.timeFresh = true;
}

function pastDue() {
  let c = CONFIG.past;
  if (!c.enabled || !state.timeFresh || !state.kvsLoaded) return false;
  if (state.pastTs <= 0) {
    state.pastTs = state.unixtime; // unknown history: start the clock now
    state.kvsDirty = true;
  }
  return state.unixtime - state.pastTs >= c.everyDays * 86400 &&
    inWindow(state.minOfDay, c.fromMin, c.untilMin);
}

function g2CanClose() {
  return state.on || state.nowMs - state.offAtMs >= CONFIG.minOffMs;
}

function g1CanOpen() {
  return !state.wantG1 || state.nowMs - state.g1OnAtMs >= CONFIG.g1.minOnMs;
}

function setWant(g1, g2) {
  if (g1 && !state.wantG1) state.g1OnAtMs = state.nowMs;
  state.wantG1 = g1;
  return g2;
}

function updateStreaks(dt) {
  let ms = dt * 1000;
  let s = fresh() ? state.st : null;
  let u = (s && typeof s.u === "number") ? s.u : 0;
  let div = s !== null && s.em === true && s.src === "divert";
  state.highMs = (div && u >= CONFIG.onPct) ? state.highMs + ms : 0;
  state.lowMs = (u <= CONFIG.offPct) ? state.lowMs + ms : 0;
  state.halfMs = (div && u <= CONFIG.store.bothPct) ? state.halfMs + ms : 0;
  state.divMs = (div && u > 0) ? state.divMs + ms : 0;
  state.idleMs = div ? 0 : state.idleMs + ms;
}

// ---- Probe: open geyser 2 briefly and measure the grid step --------------------

function startProbe(why) {
  state.probe = true;
  state.prWhy = why;
  state.prT0 = state.nowMs;
  state.prP0 = state.grid;
  log("probe (" + why + ") at grid " + state.grid + " W");
  return setWant(false, false);
}

function endProbe(res) {
  state.probe = false;
  state.lastProbeMs = state.nowMs;
  log("probe result: " + res);
  if (res === "full") {
    state.fullMs = state.nowMs;
    state.pastFail = false;
    if (state.timeFresh) state.pastTs = state.unixtime;
    state.kvsDirty = true;
    state.mode = "norm";
    return setWant(true, false);
  }
  state.bypass = true; // resume without the min-off dwell
  if (state.prWhy === "store" && res === "draw") {
    state.mode = "norm"; // more surplus than geyser 2 alone: both
    state.bothPending = true;
    return setWant(true, true);
  }
  return setWant(false, true);
}

function probeStep() {
  let p = CONFIG.probe;
  if (state.gridMs >= state.prT0 + p.settleMs) {
    let dropKw = (state.prP0 - state.grid) / 1000;
    if (dropKw >= p.drawFrac * CONFIG.g2Kw) return endProbe("draw");
    if (dropKw < p.fullFrac * CONFIG.g2Kw) return endProbe("full");
    return endProbe("unclear");
  }
  if (state.nowMs - state.prT0 > 30000) return endProbe("unclear"); // no EM reading
  return setWant(false, false);
}

// ---- Decision -----------------------------------------------------------------

// geyser 2 alongside a connected geyser 1 (norm)
function bothRule(s) {
  if (s.em !== true || full() || s.tEst < s.sp - CONFIG.hystC) return false;
  if (state.bothPending) return true;
  if (s.src !== "divert") return false;
  if (state.on) return state.lowMs < CONFIG.offMs;
  return state.highMs >= CONFIG.onMs && s.tEst >= s.sp;
}

// Returns geyser 2's wanted state; sets state.wantG1.
function decide() {
  let s = fresh() ? state.st : null;
  if (!CONFIG.enabled || s === null || typeof s.tEst !== "number" || typeof s.sp !== "number") {
    state.probe = false;
    state.mode = "norm";
    return setWant(true, false);
  }
  if (state.probe) return probeStep();
  let need = s.need === true || s.tEst < s.sp;
  let em = s.em === true;
  let st = CONFIG.store;
  let c = CONFIG.past;
  let isFull = full();

  // weekly grid pasteurisation of geyser 2 (geyser 1 first when it needs heat)
  if (pastDue() && !isFull) {
    if (state.mode === "past") state.pastRunMs += CONFIG.sampleMs;
    if (state.pastRunMs >= c.maxMs) {
      log("geyser 2 pasteurisation: no thermostat cut-out in time");
      state.pastFail = true;
      state.pastTs = state.unixtime - (c.everyDays - 1) * 86400; // retry tomorrow
      state.kvsDirty = true;
    } else if (!need && (state.mode === "past" || (g2CanClose() && g1CanOpen()))) {
      state.mode = "past";
      if (state.on && gridNow() && state.nowMs - state.onAtMs >= c.minOnMs &&
          s.u >= CONFIG.onPct && state.nowMs - state.lastProbeMs >= c.probeEveryMs) {
        return startProbe("past");
      }
      return setWant(false, true);
    }
  } else {
    state.pastRunMs = 0;
  }
  if (state.mode === "past") state.mode = "norm";

  if (state.mode === "store") {
    if (need || !em || isFull || s.tEst < st.aboveC - st.hystC || state.idleMs >= st.idleMs) {
      state.mode = "norm";
      log("store -> norm");
    } else {
      if (state.highMs >= CONFIG.onMs && gridNow() &&
          state.nowMs - state.lastProbeMs >= CONFIG.probe.gapMs) {
        return startProbe("store");
      }
      return setWant(false, true);
    }
  }

  // norm: enter store?
  if (st.enabled && em && !isFull && !need && s.tEst >= st.aboveC && g2CanClose() && g1CanOpen() &&
      ((s.src === "hot" && s.uDiv > 0) ||
       (state.divMs >= st.enterMs && (!state.on || state.halfMs >= st.enterMs)))) {
    state.mode = "store";
    state.bothPending = false;
    state.idleMs = 0;
    log("norm -> store");
    return setWant(false, true);
  }
  return setWant(true, bothRule(s));
}

// ---- Outputs --------------------------------------------------------------------

function onSwitch(res, ec, em) {
  if (ec !== 0) log("Switch.Set failed: " + em);
}

function apply(want) {
  if (want && !state.on && !state.bypass && state.nowMs - state.offAtMs < CONFIG.minOffMs) want = false;
  state.bypass = false;
  if (want) {
    if (!state.on || state.nowMs - state.sentMs >= CONFIG.reassertMs) {
      if (!state.on) {
        log("connect geyser 2");
        state.onAtMs = state.nowMs;
      }
      state.sentMs = state.nowMs;
      state.on = true;
      state.bothPending = false;
      Shelly.call("Switch.Set", { id: CONFIG.switchId, on: true, toggle_after: CONFIG.toggleAfterS }, onSwitch);
    }
  } else if (state.on) {
    log("disconnect geyser 2");
    state.on = false;
    state.offAtMs = state.nowMs;
    Shelly.call("Switch.Set", { id: CONFIG.switchId, on: false }, onSwitch);
  }
}

function onG1(res, ec, em) {
  state.g1InFlight = false;
  let ok = ec === 0 && res && res.code === 200;
  state.g1Fails = ok ? 0 : state.g1Fails + 1;
  if (!ok) state.g1Sent = null; // resend next tick
}

// Command geyser 1's Shelly on change and every reassertMs (OFF self-expires).
function serviceG1() {
  if (!CONFIG.g1.enabled) return;
  if (state.g1Sent === state.wantG1 && state.nowMs - state.g1SentMs < CONFIG.reassertMs) return;
  if (state.g1InFlight && state.nowMs - state.g1ReqMs <= 10000) return;
  if (state.g1Sent !== state.wantG1) log("geyser 1 " + (state.wantG1 ? "ON" : "OFF"));
  state.g1Sent = state.wantG1;
  state.g1SentMs = state.nowMs;
  state.g1InFlight = true;
  state.g1ReqMs = state.nowMs;
  let url = CONFIG.g1.url + (state.wantG1 ? "&on=true" : "&on=false&toggle_after=" + CONFIG.toggleAfterS);
  Shelly.call("HTTP.GET", { url: url, timeout: CONFIG.g1.timeoutS }, onG1);
}

// ---- Inputs: dimmer status, then the EM, one request at a time ---------------------

function poll() {
  if (state.inFlight) {
    if (state.nowMs - state.reqMs <= 2 * CONFIG.house.timeoutS * 1000 + 3000) return;
    state.inFlight = false;
  }
  state.inFlight = true;
  state.reqMs = state.nowMs;
  Shelly.call("HTTP.GET", { url: CONFIG.house.url, timeout: CONFIG.house.timeoutS }, onStatus);
}

function onStatus(res, ec, em) {
  try {
    if (ec === 0 && res && res.code === 200) {
      let s = null;
      try { s = JSON.parse(res.body); } catch (e) { s = null; }
      if (s && typeof s.src === "string") {
        state.st = s;
        state.stMs = state.nowMs;
      }
    }
  } catch (e) {
    print("[g2] onStatus error: " + e);
  }
  Shelly.call("HTTP.GET", { url: CONFIG.em.url, timeout: CONFIG.house.timeoutS }, onGrid);
}

function onGrid(res, ec, em) {
  state.inFlight = false;
  if (ec !== 0 || !res || res.code !== 200) return;
  let g = null;
  try { g = JSON.parse(res.body); } catch (e) { g = null; }
  if (g && typeof g.act_power === "number") {
    state.grid = g.act_power;
    state.gridMs = state.nowMs;
  }
}

// ---- Faults, KVS, virtual components, status endpoint -----------------------------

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
  if (raw("house", !fresh())) list = list + ",house";
  if (raw("em", !gridFresh())) list = list + ",em";
  if (raw("g1", CONFIG.g1.enabled && state.g1Fails >= 3)) list = list + ",g1";
  if (raw("kvs", state.kvsErr)) list = list + ",kvs";
  if (state.pastFail) list = list + ",g2past";
  state.faultText = list.length > 0 ? list.slice(1) : "OK";
}

function onMisc(res, ec, em) {
  state.miscInFlight = false;
}

function onKvsSave(res, ec, em) {
  state.miscInFlight = false;
  state.kvsErr = ec !== 0;
  if (ec !== 0) state.kvsDirty = true;
}

function serviceMisc() {
  if (state.miscInFlight && state.nowMs - state.miscReqMs <= 10000) return;
  state.miscInFlight = false;
  let call = null;
  let cb = onMisc;
  let v = CONFIG.vc;
  let fault = state.faultText !== "OK";
  if (state.kvsDirty && state.kvsLoaded) {
    state.kvsDirty = false;
    call = ["KVS.Set", { key: CONFIG.kvsKey, value: JSON.stringify({ p: state.pastTs, f: state.pastFail }) }];
    cb = onKvsSave;
  } else if (v.enabled && state.pub.fault !== fault) {
    state.pub.fault = fault;
    call = ["Boolean.Set", { id: v.fault, value: fault }];
  } else if (v.enabled && state.pub.text !== state.faultText) {
    state.pub.text = state.faultText;
    call = ["Text.Set", { id: v.text, value: state.faultText }];
  }
  if (call === null) return;
  state.miscInFlight = true;
  state.miscReqMs = state.nowMs;
  Shelly.call(call[0], call[1], cb);
}

function onKvsLoad(res, ec, em) {
  state.miscInFlight = false;
  if (ec === 0 && res && typeof res.value === "string") {
    let v = null;
    try { v = JSON.parse(res.value); } catch (e) { v = null; }
    if (v && typeof v.p === "number") state.pastTs = v.p;
    if (v && v.f === true) state.pastFail = true;
  }
  state.kvsLoaded = true;
}

// GET /script/<id>/status — read by the house-diverter every 4 s.
function onHttpStatus(req, res) {
  res.code = 200;
  res.headers = [["Content-Type", "application/json"]];
  res.body = JSON.stringify({
    output: state.on,
    force: state.mode === "past" && !state.probe,
    mode: state.probe ? "probe" : state.mode,
    g1: state.wantG1,
    full: full(),
    past: state.pastTs,
    faults: state.faultText,
  });
  res.send();
}

// ---- Main loop ------------------------------------------------------------------

function step() {
  let dt = CONFIG.sampleMs / 1000;
  state.nowMs += CONFIG.sampleMs;
  state.ticks++;

  let sw = Shelly.getComponentStatus("switch:" + CONFIG.switchId);
  state.on = (sw && sw.output === true) ? true : false;
  readClock();
  if (!state.kvsLoaded && state.nowMs >= 30000) state.kvsLoaded = true;

  updateStreaks(dt);
  apply(decide());
  serviceG1();
  updateFaults();
  poll();
  serviceMisc();

  if (CONFIG.debug && state.ticks % CONFIG.logEveryTicks === 0) {
    let s = state.st;
    log(state.mode + (s ? (" src=" + s.src + " u=" + s.u + " tE=" + s.tEst + " sp=" + s.sp) : " no status") +
      " g1=" + state.wantG1 + " g2=" + state.on + " grid=" + state.grid + " f=" + state.faultText);
  }
}

function tick() {
  try {
    step();
  } catch (e) {
    print("[g2] tick error: " + e);
  }
}

function start() {
  state.miscInFlight = true;
  state.miscReqMs = 0;
  Shelly.call("KVS.Get", { key: CONFIG.kvsKey }, onKvsLoad);
  HTTPServer.registerEndpoint("status", onHttpStatus);
  Timer.set(CONFIG.sampleMs, true, tick);
  log("started, enabled=" + CONFIG.enabled);
}

start();
