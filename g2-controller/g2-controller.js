// g2-controller — house geyser 2 contactor, on its own Shelly 1 Mini Gen3.
//
// Geyser 2 shares the phase-angle regulator with geyser 1 (driven by the
// house-diverter on the 0-10V dimmer). This script decides when to connect
// geyser 2, from the dimmer's status endpoint (polled every 4 s):
//   ON   diversion leads at >= onPct for onMs (more surplus than geyser 1 can
//        take) AND geyser 1 is at/above its current setpoint
//   OFF  demand <= offPct for offMs, another mode leads (temperature, top-up,
//        pasteurise, max-temperature), geyser 1 more than hystC below its
//        setpoint, the EM link is down, or the dimmer status is stale
//   Minimum off time minOffMs before re-closing (contactor protection).
// Every ON carries toggle_after and is re-asserted every reassertMs, so the
// contactor drops by itself if this script dies. The dimmer reads this relay
// to know the connected element kW; the EM asks for kW, so switching is
// bumpless with no gain change anywhere.
//
// Faults: boolean:200 / text:200 ("house" = dimmer status silent).
//
// Engine: Shelly mJS (ES5.1 subset). `let` only, no arrow functions, no classes,
// no closures over locals, NO HOISTING (functions before the final start()).

// ===========================================================================
//  VARIABLE SECTION — edit everything in here.
// ===========================================================================
let CONFIG = {
  enabled: false, // true once geyser 2 is wired to the contactor
  switchId: 0,

  house: {
    url: "http://192.168.1.23/script/1/status",
    timeoutS: 3,
    staleMs: 15000, // older status -> geyser 2 off
  },

  onPct: 95,        // demand >= this for onMs (diversion leading) -> connect
  onMs: 60000,
  offPct: 30,       // demand <= this for offMs -> disconnect
  offMs: 60000,
  minOffMs: 300000, // stay off at least this long before re-closing
  hystC: 2,         // geyser 1 this far below its setpoint -> disconnect
  toggleAfterS: 300,
  reassertMs: 60000,

  sampleMs: 4000,
  vc: { enabled: true, fault: 200, text: 200 },
  faultDelayMs: 60000,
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
  on: false,         // relay output (read locally)
  highMs: 0,
  lowMs: 0,
  offAtMs: -100000000,
  sentMs: -100000000,
  miscInFlight: false,
  miscReqMs: 0,
  pub: { fault: null, text: null },
  since: { house: -1 },
  faultText: "OK",
};

function log(msg) {
  if (CONFIG.debug) print("[g2] " + msg);
}

function fresh() {
  return state.st !== null && state.nowMs - state.stMs <= CONFIG.house.staleMs;
}

// Pure decision from the latest status. Returns true to connect geyser 2.
function decide() {
  if (!CONFIG.enabled || !fresh()) return false;
  let s = state.st;
  if (s.em !== true) return false;
  if (s.src !== "divert") return false; // temp / top-up / pasteurise / hot / idle
  if (typeof s.tEst !== "number" || typeof s.sp !== "number") return false;
  if (s.tEst < s.sp - CONFIG.hystC) return false;
  if (state.on) return state.lowMs < CONFIG.offMs;
  return state.highMs >= CONFIG.onMs && s.tEst >= s.sp;
}

function updateStreaks(dt) {
  let ms = dt * 1000;
  let s = fresh() ? state.st : null;
  let u = (s && typeof s.u === "number") ? s.u : 0;
  state.highMs = (s && s.src === "divert" && u >= CONFIG.onPct) ? state.highMs + ms : 0;
  state.lowMs = (u <= CONFIG.offPct) ? state.lowMs + ms : 0;
}

function onSwitch(res, ec, em) {
  if (ec !== 0) log("Switch.Set failed: " + em);
}

function apply(want) {
  if (want && !state.on && state.nowMs - state.offAtMs < CONFIG.minOffMs) want = false;
  if (want) {
    if (!state.on || state.nowMs - state.sentMs >= CONFIG.reassertMs) {
      if (!state.on) log("connect geyser 2");
      state.sentMs = state.nowMs;
      state.on = true;
      Shelly.call("Switch.Set", { id: CONFIG.switchId, on: true, toggle_after: CONFIG.toggleAfterS }, onSwitch);
    }
  } else if (state.on) {
    log("disconnect geyser 2");
    state.on = false;
    state.offAtMs = state.nowMs;
    Shelly.call("Switch.Set", { id: CONFIG.switchId, on: false }, onSwitch);
  }
}

function poll() {
  if (state.inFlight) {
    if (state.nowMs - state.reqMs <= CONFIG.house.timeoutS * 1000 + 3000) return;
    state.inFlight = false;
  }
  state.inFlight = true;
  state.reqMs = state.nowMs;
  Shelly.call("HTTP.GET", { url: CONFIG.house.url, timeout: CONFIG.house.timeoutS }, onStatus);
}

function onStatus(res, ec, em) {
  state.inFlight = false;
  if (ec !== 0 || !res || res.code !== 200) return;
  let s = null;
  try { s = JSON.parse(res.body); } catch (e) { s = null; }
  if (!s || typeof s.src !== "string") return;
  state.st = s;
  state.stMs = state.nowMs;
}

function updateFaults() {
  let bad = !fresh();
  if (!bad) state.since.house = -1;
  else if (state.since.house < 0) state.since.house = state.nowMs;
  let raised = bad && state.nowMs - state.since.house >= CONFIG.faultDelayMs;
  state.faultText = raised ? "house" : "OK";
}

function onMisc(res, ec, em) {
  state.miscInFlight = false;
}

function publish() {
  let v = CONFIG.vc;
  if (!v.enabled) return;
  if (state.miscInFlight && state.nowMs - state.miscReqMs <= 10000) return;
  state.miscInFlight = false;
  let fault = state.faultText !== "OK";
  let call = null;
  if (state.pub.fault !== fault) {
    state.pub.fault = fault;
    call = ["Boolean.Set", v.fault, fault];
  } else if (state.pub.text !== state.faultText) {
    state.pub.text = state.faultText;
    call = ["Text.Set", v.text, state.faultText];
  }
  if (call === null) return;
  state.miscInFlight = true;
  state.miscReqMs = state.nowMs;
  Shelly.call(call[0], { id: call[1], value: call[2] }, onMisc);
}

function step() {
  let dt = CONFIG.sampleMs / 1000;
  state.nowMs += CONFIG.sampleMs;
  state.ticks++;

  let sw = Shelly.getComponentStatus("switch:" + CONFIG.switchId);
  state.on = (sw && sw.output === true) ? true : false;

  updateStreaks(dt);
  apply(decide());
  updateFaults();
  poll();
  publish();

  if (CONFIG.debug && state.ticks % CONFIG.logEveryTicks === 0) {
    let s = state.st;
    log((s ? ("src=" + s.src + " u=" + s.u + " tE=" + s.tEst + " sp=" + s.sp) : "no status") +
      " on=" + state.on + " hi=" + state.highMs + " lo=" + state.lowMs + " f=" + state.faultText);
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
  Timer.set(CONFIG.sampleMs, true, tick);
  log("started, enabled=" + CONFIG.enabled);
}

start();
