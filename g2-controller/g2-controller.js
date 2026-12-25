// g2-controller — house geyser staging, on geyser 2's Shelly 1 Mini Gen3 (.24).
//
// Both house geysers (3 kW each, 2026-12-25) share the phase-angle regulator
// driven by the house-diverter (0-10V dimmer, .23). The regulator is on a 20 A
// circuit and must NEVER carry more than 18 A: one element is ~13-14 A, both
// ~27 A. So exactly ONE geyser is connected at a time, switched
// break-before-make:
//   geyser 2: the local relay (contactor, normally open). Every ON carries
//             toggle_after 120 s and is re-asserted every 30 s.
//   geyser 1: its own Shelly (.25, no script) over HTTP. Normally-open
//             contactor, power-on default ON. Every OFF carries toggle_after
//             300 s and is re-asserted every 60 s.
//   If this script dies, geyser 2 drops (<= 120 s) well before geyser 1
//   returns (>= 240 s after the last re-assert).
//   Geyser 2 closes only after .25 has been READ BACK open, after the OFF was
//   acknowledged; it stays closed only while that keeps being confirmed. Geyser
//   1 is commanded on only once the geyser 2 relay reads open.
//
// Which one (from the dimmer status, incl. both tank sensors):
//   norm   geyser 1 (default and every fallback).
//   store  geyser 2 takes the solar: diversion has led for 60 s, geyser 1 is
//          at/above store.aboveC (or at its max with surplus) and geyser 2 is
//          below its maximum. Back to geyser 1 when geyser 1 needs heat or drops
//          below aboveC - hystC, geyser 2 reaches its maximum, or the sun goes.
//   past   weekly grid pasteurisation of geyser 2: if its sensor has not read
//          >= past.targetC for past.everyDays, 13:00-22:00, the dimmer forces
//          100 % into geyser 2 until it does. Geyser 1 first when it needs heat.
// Geyser 2 is only used while the dimmer reports its sensor (tG2).
//
// Faults: boolean:200 / text:200 (house, g1, kvs, g2past).
//
// Engine: Shelly mJS (ES5.1 subset). `let` only, no arrow functions, no classes,
// no closures over locals, NO HOISTING (functions before the final start()).

// ===========================================================================
//  VARIABLE SECTION — edit everything in here.
// ===========================================================================
let CONFIG = {
  enabled: true, // staging on/off; false = geyser 1 only
  switchId: 0,

  house: {
    url: "http://192.168.1.23/script/1/status",
    timeoutS: 3,
    staleMs: 15000, // older status -> geyser 1
  },
  g1: {
    enabled: true, // must stay true: geyser 2 never closes without confirming geyser 1 open
    setUrl: "http://192.168.1.25/rpc/Switch.Set?id=0",
    getUrl: "http://192.168.1.25/rpc/Switch.GetStatus?id=0",
    timeoutS: 3,
    offToggleS: 300,  // every OFF self-expires (geyser 1 back on)
    reassertMs: 60000,
    minOnMs: 300000,  // reconnected geyser 1 stays on at least this long
    readOkMs: 10000,  // geyser 1 "open" reading must be this fresh to keep geyser 2 on
    ackOkMs: 120000,  // ... and an OFF acknowledged within this (>= 180 s of OFF left)
  },
  g2: {
    maxC: 65,         // geyser 2 full (no tempering valve yet)
    hystC: 3,         // re-enter only below maxC - hystC
    toggleS: 120,     // every ON self-expires
    reassertMs: 30000,
    minOffMs: 300000, // stays off at least this long before re-closing
    closeWaitMs: 30000, // geyser 2 not closed this long after asking -> back to geyser 1 ...
    blockMs: 600000,    // ... and no new attempt for this long
  },
  store: {
    enabled: true,
    aboveC: 58,      // geyser 1 at/above this -> solar goes to geyser 2
    hystC: 2,        // ... until geyser 1 drops below aboveC - hystC
    enterMs: 60000,  // diversion leading this long first
    idleMs: 300000,  // no diversion this long -> back to geyser 1
  },
  past: {
    enabled: true,
    targetC: 60,
    everyDays: 7,
    fromMin: 780,    // 13:00 (morning solar first)
    untilMin: 1320,  // 22:00
    maxMs: 18000000, // 5 h a day at most, then g2past fault, retry tomorrow
  },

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
  inFlight: false,
  reqMs: 0,

  mode: "norm",
  on: false,         // geyser 2 relay output (read locally)
  offAtMs: -100000000,
  sentMs: -100000000,
  divMs: 0,
  idleMs: 0,
  waitMs: 0,         // asking for geyser 2 but not (yet) closed
  blockUntilMs: -1,

  wantG1: true,
  g1OnAtMs: -100000000,
  g1Sent: null,
  g1SentMs: -100000000,
  g1InFlight: false,
  g1ReqMs: 0,
  g1Fails: 0,
  g1OffSinceMs: -1,      // first acknowledged OFF of this off-period (-1 = none)
  g1OffAckMs: -100000000, // last acknowledged OFF
  g1Out: null,           // geyser 1 relay as last read from .25
  g1ReadMs: -100000000,
  g1ClashMs: -100000000, // geyser 1 last seen on while geyser 2 was on

  timeFresh: false,
  unixtime: 0,
  minOfDay: 0,
  pastTs: 0,         // unixtime geyser 2 last read >= past.targetC (persisted)
  pastSaved: 0,
  pastRunMs: 0,
  pastFail: false,
  kvsLoaded: false,
  kvsDirty: false,
  kvsErr: false,

  miscInFlight: false,
  miscReqMs: 0,
  pub: { fault: null, text: null },
  since: { house: -1, g1: -1, kvs: -1 },
  faultText: "OK",
};

function log(msg) {
  if (CONFIG.debug) print("[g2] " + msg);
}

function fresh() {
  return state.st !== null && state.nowMs - state.stMs <= CONFIG.house.staleMs;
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

// ---- Interlock ----------------------------------------------------------------

// Geyser 1 confirmed open: read back open after an acknowledged OFF, recently.
function g1Open(closing) {
  let c = CONFIG.g1;
  if (!c.enabled || state.wantG1 || state.g1Out !== false) return false;
  if (state.nowMs - state.g1ReadMs > c.readOkMs) return false;
  if (state.nowMs - state.g1OffAckMs > c.ackOkMs) return false;
  // to CLOSE geyser 2, the open reading must come from a later tick than the
  // first acknowledged OFF (the read may have been answered before the switch)
  if (closing) return state.g1OffSinceMs >= 0 && state.g1ReadMs > state.g1OffSinceMs;
  return true;
}

function g2CanClose() {
  return state.on || state.nowMs - state.offAtMs >= CONFIG.g2.minOffMs;
}

function g1CanOpen() {
  return !state.wantG1 || state.nowMs - state.g1OnAtMs >= CONFIG.g1.minOnMs;
}

// ---- Decision: which geyser ------------------------------------------------------

function updateStreaks(dt) {
  let ms = dt * 1000;
  let s = fresh() ? state.st : null;
  let u = (s && typeof s.u === "number") ? s.u : 0;
  let div = s !== null && s.em === true && s.src === "divert";
  state.divMs = (div && u > 0) ? state.divMs + ms : 0;
  state.idleMs = div ? 0 : state.idleMs + ms;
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

// Geyser 2 at the pasteurisation temperature: restart the week (persist hourly).
function notePast(tG2) {
  if (tG2 < CONFIG.past.targetC || !state.timeFresh) return;
  state.pastTs = state.unixtime;
  state.pastRunMs = 0;
  if (state.pastFail || state.unixtime - state.pastSaved >= 3600) {
    state.pastFail = false;
    state.kvsDirty = true;
  }
}

// "g1" or "g2"
function target() {
  let s = fresh() ? state.st : null;
  if (!CONFIG.enabled || s === null || typeof s.tEst !== "number" || typeof s.sp !== "number" ||
      typeof s.tG2 !== "number" || state.nowMs < state.blockUntilMs) {
    state.mode = "norm";
    return "g1";
  }
  let tG2 = s.tG2;
  notePast(tG2);
  let need = s.need === true || s.tEst < s.sp;
  let em = s.em === true;
  let st = CONFIG.store;
  let c = CONFIG.past;
  let g2Max = CONFIG.g2.maxC;

  // weekly grid pasteurisation of geyser 2 (geyser 1 first when it needs heat)
  if (pastDue() && tG2 < c.targetC) {
    if (state.mode === "past") state.pastRunMs += CONFIG.sampleMs;
    if (state.pastRunMs >= c.maxMs) {
      log("geyser 2 pasteurisation: " + c.targetC + " C not reached in time");
      state.pastFail = true;
      state.pastTs = state.unixtime - (c.everyDays - 1) * 86400; // retry tomorrow
      state.pastRunMs = 0;
      state.kvsDirty = true;
    } else if (!need && (state.mode === "past" || (g2CanClose() && g1CanOpen()))) {
      if (state.mode !== "past") log("-> past");
      state.mode = "past";
      return "g2";
    }
  } else if (!pastDue()) {
    state.pastRunMs = 0;
  }
  if (state.mode === "past") state.mode = "norm";

  if (state.mode === "store") {
    if (need || !em || tG2 >= g2Max || s.tEst < st.aboveC - st.hystC || state.idleMs >= st.idleMs) {
      state.mode = "norm";
      log("store -> norm");
    } else {
      return "g2";
    }
  }

  if (st.enabled && em && !need && s.tEst >= st.aboveC && tG2 < g2Max - CONFIG.g2.hystC &&
      g2CanClose() && g1CanOpen() &&
      ((s.src === "hot" && s.uDiv > 0) || state.divMs >= st.enterMs)) {
    state.mode = "store";
    state.idleMs = 0;
    log("norm -> store");
    return "g2";
  }
  return "g1";
}

// ---- Outputs: break-before-make -------------------------------------------------------

function onSwitch(res, ec, em) {
  if (ec !== 0) log("Switch.Set failed: " + em);
}

function setG2(want) {
  if (want && !state.on && state.nowMs - state.offAtMs < CONFIG.g2.minOffMs) want = false;
  if (want) {
    if (!state.on || state.nowMs - state.sentMs >= CONFIG.g2.reassertMs) {
      if (!state.on) log("connect geyser 2");
      state.sentMs = state.nowMs;
      state.on = true;
      Shelly.call("Switch.Set", { id: CONFIG.switchId, on: true, toggle_after: CONFIG.g2.toggleS }, onSwitch);
    }
  } else if (state.on) {
    log("disconnect geyser 2");
    state.on = false;
    state.offAtMs = state.nowMs;
    Shelly.call("Switch.Set", { id: CONFIG.switchId, on: false }, onSwitch);
  }
}

function setWantG1(g1) {
  if (g1 && !state.wantG1) state.g1OnAtMs = state.nowMs;
  if (!g1 && state.wantG1) state.g1OffSinceMs = -1;
  state.wantG1 = g1;
}

function sequence(t) {
  let g2 = false;
  // Asking for geyser 2 without getting it (no confirmation, dwell): don't sit
  // with nothing connected — back to geyser 1 and pause the staging.
  state.waitMs = (t === "g2" && !state.on) ? state.waitMs + CONFIG.sampleMs : 0;
  if (state.waitMs > CONFIG.g2.closeWaitMs) {
    log("geyser 2 did not close: back to geyser 1");
    state.waitMs = 0;
    state.mode = "norm";
    state.blockUntilMs = state.nowMs + CONFIG.g2.blockMs;
    t = "g1";
  }
  if (t === "g2") {
    setWantG1(false);                   // 1. open geyser 1 ...
    g2 = g1Open(!state.on);             // 2. ... close geyser 2 once confirmed open
  } else if (!state.on) {
    setWantG1(true);                    // geyser 2 reads open: geyser 1 back
  }
  // Interlock: geyser 1 seen on (or unconfirmed) while geyser 2 is on -> open now.
  if (state.on && !g1Open(false)) {
    if (state.g1Out === true && state.nowMs - state.g1ReadMs <= CONFIG.g1.readOkMs) {
      log("INTERLOCK: geyser 1 on while geyser 2 on");
      state.g1ClashMs = state.nowMs;
    }
    g2 = false;
  }
  setG2(g2);
}

function onG1(res, ec, em) {
  state.g1InFlight = false;
  let ok = ec === 0 && res && res.code === 200;
  state.g1Fails = ok ? 0 : state.g1Fails + 1;
  if (!ok) {
    state.g1Sent = null; // resend next tick
    return;
  }
  if (state.g1Sent === false) {
    state.g1OffAckMs = state.g1SentMs;
    if (state.g1OffSinceMs < 0) state.g1OffSinceMs = state.g1SentMs;
  }
}

// Command geyser 1's Shelly on change and every reassertMs (OFF self-expires).
function serviceG1() {
  if (!CONFIG.g1.enabled) return;
  if (state.g1Sent === state.wantG1 && state.nowMs - state.g1SentMs < CONFIG.g1.reassertMs) return;
  if (state.g1InFlight && state.nowMs - state.g1ReqMs <= 10000) return;
  if (state.g1Sent !== state.wantG1) log("geyser 1 " + (state.wantG1 ? "ON" : "OFF"));
  state.g1Sent = state.wantG1;
  state.g1SentMs = state.nowMs;
  state.g1InFlight = true;
  state.g1ReqMs = state.nowMs;
  let url = CONFIG.g1.setUrl + (state.wantG1 ? "&on=true" : "&on=false&toggle_after=" + CONFIG.g1.offToggleS);
  Shelly.call("HTTP.GET", { url: url, timeout: CONFIG.g1.timeoutS }, onG1);
}

// ---- Inputs: dimmer status, then geyser 1's relay, one request at a time ------------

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
  Shelly.call("HTTP.GET", { url: CONFIG.g1.getUrl, timeout: CONFIG.g1.timeoutS }, onG1Read);
}

function onG1Read(res, ec, em) {
  state.inFlight = false;
  if (ec !== 0 || !res || res.code !== 200) return;
  let g = null;
  try { g = JSON.parse(res.body); } catch (e) { g = null; }
  if (g && typeof g.output === "boolean") {
    state.g1Out = g.output;
    state.g1ReadMs = state.nowMs;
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
  if (state.nowMs - state.g1ClashMs < 600000 || raw("g1", CONFIG.g1.enabled &&
      (state.g1Fails >= 3 || state.nowMs - state.g1ReadMs > 30000))) list = list + ",g1";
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
    state.pastSaved = state.pastTs;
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
    if (v && typeof v.p === "number") {
      state.pastTs = v.p;
      state.pastSaved = v.p;
    }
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
    force: state.mode === "past" && state.on,
    mode: state.mode,
    g1: state.wantG1,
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
  sequence(target());
  serviceG1();
  updateFaults();
  poll();
  serviceMisc();

  if (CONFIG.debug && state.ticks % CONFIG.logEveryTicks === 0) {
    let s = state.st;
    log(state.mode + (s ? (" src=" + s.src + " u=" + s.u + " t1=" + s.tEst + " t2=" + s.tG2 + " sp=" + s.sp) : " no status") +
      " g1=" + state.wantG1 + "/" + state.g1Out + " g2=" + state.on + " f=" + state.faultText);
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
