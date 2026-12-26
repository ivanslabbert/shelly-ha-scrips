// g1-boot — start-up guard for geyser 1's contactor relay (.25, Shelly 1 Gen3).
//
// The relay powers up OFF (initial_state: off), so a reboot of this device
// (firmware update, crash) can never close geyser 1 while geyser 2 is on: the
// regulator's 20 A circuit must never carry more than 18 A (one 3 kW element
// at a time). The staging brain on .24 (g2-controller) commands this relay.
//
// This script only decides who switches geyser 1 on after a boot:
//   - Anyone commands the relay (normally .24)   -> stand down.
//   - .24's g2-controller status answers         -> stand down: .24 is in charge.
//   - .24's script silent for aloneMs (150 s; by then any geyser 2 ON has
//     self-expired, toggle_after 120 s) -> read .24's relay:
//       off or the device unreachable -> geyser 1 ON (it heats if the rest of
//       the system is dead, under the dimmer's control).
//       on (not the script's doing)   -> keep waiting; geyser 1 stays off.
// After acting or standing down the script stops itself; it runs again at the
// next boot ("Run on startup").
//
// Engine: Shelly mJS (ES5.1 subset). `let` only, no arrow functions, no classes,
// NO HOISTING (functions before the final start()).

// ===========================================================================
//  VARIABLE SECTION
// ===========================================================================
let CONFIG = {
  switchId: 0,
  g2Status: "http://192.168.1.24/script/1/status",
  g2Relay: "http://192.168.1.24/rpc/Switch.GetStatus?id=0",
  timeoutS: 3,
  everyMs: 5000,
  aloneMs: 150000, // > geyser 2's toggle_after (120 s)
  debug: true,
};
// ===========================================================================

let state = {
  ms: 0,
  busy: false,
  busyMs: 0,
  done: false,
  timer: null,
};

function log(msg) {
  if (CONFIG.debug) print("[g1boot] " + msg);
}

function finish(msg) {
  if (state.done) return;
  state.done = true;
  log(msg);
  if (state.timer !== null) Timer.clear(state.timer);
  Shelly.call("Script.Stop", { id: Shelly.getCurrentScriptId() });
}

// Has anyone switched the relay since boot?
function commanded() {
  let sw = Shelly.getComponentStatus("switch:" + CONFIG.switchId);
  return sw !== null && (sw.output === true || (typeof sw.source === "string" && sw.source !== "init"));
}

function parse(res, ec) {
  if (ec !== 0 || !res || res.code !== 200) return null;
  let v = null;
  try { v = JSON.parse(res.body); } catch (e) { v = null; }
  return v;
}

function onG2Status(res, ec, em) {
  state.busy = false;
  if (state.done) return;
  let v = parse(res, ec);
  if (v !== null && typeof v.output === "boolean") {
    finish(".24 g2-controller is running: it commands geyser 1");
    return;
  }
  if (state.ms < CONFIG.aloneMs) return;
  state.busy = true;
  state.busyMs = state.ms;
  Shelly.call("HTTP.GET", { url: CONFIG.g2Relay, timeout: CONFIG.timeoutS }, onG2Relay);
}

function onG2Relay(res, ec, em) {
  state.busy = false;
  if (state.done || commanded()) return;
  let v = parse(res, ec);
  if (v !== null && v.output === true) {
    log("geyser 2 relay is ON without its script: geyser 1 stays off");
    return;
  }
  Shelly.call("Switch.Set", { id: CONFIG.switchId, on: true });
  finish(".24 script silent for " + (state.ms / 1000) + " s, geyser 2 " +
    (v !== null ? "off" : "unreachable") + ": geyser 1 ON");
}

function tick() {
  state.ms += CONFIG.everyMs;
  if (state.done) return;
  if (commanded()) {
    finish("relay commanded: standing down");
    return;
  }
  if (state.busy && state.ms - state.busyMs <= 2 * CONFIG.timeoutS * 1000 + CONFIG.everyMs) return;
  state.busy = true;
  state.busyMs = state.ms;
  Shelly.call("HTTP.GET", { url: CONFIG.g2Status, timeout: CONFIG.timeoutS }, onG2Status);
}

function start() {
  state.timer = Timer.set(CONFIG.everyMs, true, tick);
  log("started");
}

start();
