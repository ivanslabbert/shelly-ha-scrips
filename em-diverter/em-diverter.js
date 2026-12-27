// em-diverter — solar-diversion PI loop on the Shelly EM Gen3 (grid meter).
//
// Holds grid power at the setpoint (0 kW) by asking the house diverter (the
// 0-10V dimmer) to divert a number of kW into the house geysers. The loop runs
// here, next to the meter: grid power is read locally (em1:0), unsmoothed.
//
//   every 1 s:  grid (local, refreshed every 1 s) -> PI -> wanted diversion kW
//               -> GET http://<dimmer>/script/1/div?kw=<kW>
//               <- {applied, max}  (kW actually applied, connected element kW)
//
// The dimmer turns kW into % of whatever elements are connected (1 or 2
// geysers), so switching geyser 2 needs no gain change here. Anti-windup is
// back-calculation towards the APPLIED kW: when the dimmer applies less (65 °C
// limit, thermostat) the integral comes down; when it applies more (its own
// temperature controller leads) the integral follows up, so handover is
// bumpless both ways. If the dimmer doesn't answer, the output is 0 and the
// integral resets; the dimmer treats a silent EM as "no diversion".
//
// Faults surface on virtual components: boolean:200, text:200 ("link",
// "meter"), number:200 = wanted diversion kW.
//
// Engine: Shelly mJS (ES5.1 subset). `let` only, no arrow functions, no classes,
// no closures over locals, NO HOISTING (functions before the final start()).

// ===========================================================================
//  VARIABLE SECTION — edit everything in here.
// ===========================================================================
let CONFIG = {
  meter: "em1:0",  // grid CT; act_power in W, +import / -export
  scale: 1.0,      // -1 flips CT polarity
  // Target grid kW (negative = export). The grid swings about ±150 W every
  // ~2.5 s regardless of the diverter (inverter or appliance, too fast to
  // cancel). Export earns nothing and import costs, so aim 50 W low: the
  // swing's import drops from ~55 W to ~30 W for ~50 W less diverted.
  spKw: -0.05,

  // Tuned 2026-12-26 on a recorded partly-cloudy morning (replayed through a
  // loop model that reproduced the measured losses): settles a step in ~12 s
  // (was ~67 s with 0.2 / 0.04 every 2 s), robust to a 50 % curve error plus
  // 1 s extra delay. The dimmer applies each command on arrival.
  kp: 0.3,         // kW diverted per kW of grid error (exporting)
  ki: 0.2,         // kW per kW per second (exporting)
  // While importing, cut back harder than we build up: import costs more than
  // export earns. Model: a 1 kW import step settles in ~8 s instead of ~13 s,
  // stable at the measured curve gain (~0.87) and at 1.0 after recalibration.
  kpImport: 0.4,
  kiImport: 0.3,
  trackS: 5,       // back-calculation time constant towards the applied kW
  trackTolKw: 0.05, // ignore applied-vs-command differences below this (rounding)
  maxKwDefault: 3.2, // connected element kW until the dimmer reports it (3 kW elements)

  dimmer: {
    url: "http://192.168.1.23/script/1/div?kw=",
    timeoutS: 2,
  },
  sampleMs: 1000,
  linkMisses: 6,   // consecutive missed replies (s) before the link counts as down

  vc: { enabled: true, fault: 200, text: 200, kw: 200 },
  faultDelayMs: 60000,

  debug: true,
  logEveryTicks: 10,
  kwPublishMs: 5000, // number:200 (wanted kW) at most this often
};
// ===========================================================================

let state = {
  nowMs: 0,
  ticks: 0,
  gridKw: 0.0,
  meterOk: false,
  i: 0.0,          // integral, kW
  out: 0.0,        // wanted diversion kW (last sent)
  out1: 0.0,       // the command before that (the dimmer's reply lags by one)
  applied: 0.0,    // kW the dimmer reported as applied
  maxKw: 0.0,      // connected element kW reported by the dimmer
  linkOkMs: -100000000,
  linkFails: 0,
  inFlight: false,
  reqMs: 0,
  miscInFlight: false,
  miscReqMs: 0,
  pub: { fault: null, text: null, kw: null, kwMs: -100000000 },
  since: { link: -1, meter: -1 },
  faultText: "OK",
};

function log(msg) {
  if (CONFIG.debug) print("[emdiv] " + msg);
}

function clamp(x, lo, hi) {
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

function linkUp() {
  return state.linkFails < CONFIG.linkMisses;
}

// One PI step. e = grid error in kW (positive = exporting = divert more).
// Importing (e < 0) uses the faster cut-back gains; both terms are 0 at e = 0,
// so switching gains is bumpless.
// Clamping anti-windup at 0 and maxKw, then back-calculation towards applied.
function piStep(e, dt) {
  let max = state.maxKw > 0 ? state.maxKw : CONFIG.maxKwDefault;
  let imp = e < 0;
  let P = (imp ? CONFIG.kpImport : CONFIG.kp) * e;
  let iNew = state.i + (imp ? CONFIG.kiImport : CONFIG.ki) * e * dt;
  if (e > 0 && P + iNew > max) iNew = Math.max(state.i, max - P);
  iNew = clamp(iNew, 0, max);
  let out = clamp(P + iNew, 0, max);
  // Pull the integral towards what the dimmer actually applied — but only when
  // it is clearly outside the last two commands (its reply describes its last
  // tick, which used an older command): below both = the dimmer is limiting,
  // above both = its temperature controller leads.
  let lo = Math.min(state.out, state.out1) - CONFIG.trackTolKw;
  let hi = Math.max(state.out, state.out1) + CONFIG.trackTolKw;
  if (state.applied < lo || state.applied > hi) {
    iNew = clamp(iNew + (state.applied - state.out) * dt / CONFIG.trackS, 0, max);
  }
  state.i = iNew;
  state.out1 = state.out;
  state.out = out;
  return out;
}

function readMeter() {
  let st = Shelly.getComponentStatus(CONFIG.meter);
  if (!st || typeof st.act_power !== "number") {
    state.meterOk = false;
    return;
  }
  state.meterOk = true;
  state.gridKw = st.act_power * CONFIG.scale / 1000.0;
}

function send(kw) {
  if (state.inFlight) {
    if (state.nowMs - state.reqMs <= CONFIG.dimmer.timeoutS * 1000 + 3000) {
      state.linkFails++; // previous request still hanging counts as a miss
      return;
    }
    state.inFlight = false;
  }
  state.inFlight = true;
  state.reqMs = state.nowMs;
  let url = CONFIG.dimmer.url + (Math.round(kw * 100) / 100);
  Shelly.call("HTTP.GET", { url: url, timeout: CONFIG.dimmer.timeoutS }, onReply);
}

function onReply(res, ec, em) {
  state.inFlight = false;
  let st = null;
  if (ec === 0 && res && res.code === 200) {
    try { st = JSON.parse(res.body); } catch (e) { st = null; }
  }
  if (!st || typeof st.applied !== "number") {
    state.linkFails++;
    return;
  }
  state.linkFails = 0;
  state.linkOkMs = state.nowMs;
  state.applied = st.applied > 0 ? st.applied : 0;
  if (typeof st.max === "number" && st.max > 0) state.maxKw = st.max;
}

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
  if (raw("link", !linkUp())) list = list + ",link";
  if (raw("meter", !state.meterOk)) list = list + ",meter";
  state.faultText = list.length > 0 ? list.slice(1) : "OK";
}

function onMisc(res, ec, em) {
  state.miscInFlight = false;
}

function vcSet(method, id, value) {
  state.miscInFlight = true;
  state.miscReqMs = state.nowMs;
  Shelly.call(method, { id: id, value: value }, onMisc);
}

// One changed virtual-component value per tick.
function publish() {
  let v = CONFIG.vc;
  if (!v.enabled) return;
  if (state.miscInFlight && state.nowMs - state.miscReqMs <= 10000) return;
  state.miscInFlight = false;
  let p = state.pub;
  let fault = state.faultText !== "OK";
  if (p.fault !== fault) { p.fault = fault; vcSet("Boolean.Set", v.fault, fault); return; }
  if (p.text !== state.faultText) { p.text = state.faultText; vcSet("Text.Set", v.text, state.faultText); return; }
  let kw = Math.round(state.out * 10) / 10;
  if (p.kw !== kw && state.nowMs - p.kwMs >= CONFIG.kwPublishMs) {
    p.kw = kw;
    p.kwMs = state.nowMs;
    vcSet("Number.Set", v.kw, kw);
  }
}

function step() {
  let dt = CONFIG.sampleMs / 1000;
  state.nowMs += CONFIG.sampleMs;
  state.ticks++;

  readMeter();
  let out = 0;
  if (state.meterOk && linkUp()) {
    out = piStep(CONFIG.spKw - state.gridKw, dt);
  } else {
    state.i = 0; // no meter or no dimmer: nothing to integrate against
    state.out = 0;
    state.applied = 0;
  }
  send(out); // keeps probing a silent dimmer every tick

  updateFaults();
  publish();

  if (CONFIG.debug && state.ticks % CONFIG.logEveryTicks === 0) {
    log("grid=" + Math.round(state.gridKw * 1000) + "W out=" + (Math.round(out * 100) / 100) +
      " applied=" + state.applied + " max=" + state.maxKw + " i=" + (Math.round(state.i * 100) / 100) +
      " f=" + state.faultText);
  }
}

function tick() {
  try {
    step();
  } catch (e) {
    print("[emdiv] tick error: " + e);
  }
}

function start() {
  Timer.set(CONFIG.sampleMs, true, tick);
  log("started");
}

start();
