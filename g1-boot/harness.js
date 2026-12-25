// Test harness for g1-boot.js: mocked Shelly / Timer / print. HTTP.GET routes
// to .24's script status and .24's relay; each can answer, fail, or be set.

const fs = require("fs");
const path = require("path");

const SRC_PATH = path.join(__dirname, "g1-boot.js");
const EXPORTS = ["CONFIG", "state", "commanded", "tick", "start"];

function load(opts) {
  opts = opts || {};
  const src = fs.readFileSync(SRC_PATH, "utf8");
  const relay = { id: 0, output: false, source: "init" };
  let g2Status = null; // object = answers, null = timeout
  let g2Relay = null;  // object = answers, null = timeout
  let stopped = false;
  const calls = [];
  const logs = [];
  const timers = [];

  let api = null;
  const Shelly = {
    getComponentStatus: function (key) { return key === "switch:0" ? relay : null; },
    getCurrentScriptId: function () { return 7; },
    call: function (method, params, cb) {
      calls.push({ method: method, params: params });
      let r = [{}, 0, ""];
      if (method === "HTTP.GET") {
        const body = params.url === api.CONFIG.g2Status ? g2Status :
          params.url === api.CONFIG.g2Relay ? g2Relay : null;
        r = body === null ? [null, -104, "Deadline exceeded"] : [{ code: 200, body: JSON.stringify(body) }, 0, ""];
      } else if (method === "Switch.Set") {
        relay.output = params.on;
        relay.source = "script";
      } else if (method === "Script.Stop") {
        stopped = true;
      }
      if (cb) cb(r[0], r[1], r[2]);
    },
  };
  const Timer = {
    set: function (ms, repeat, cb) { timers.push({ ms: ms, repeat: repeat, cb: cb, live: true }); return timers.length; },
    clear: function (h) { if (timers[h - 1]) timers[h - 1].live = false; },
  };
  const print = function (m) { logs.push(String(m)); };

  const ret = "\nreturn {" + EXPORTS.map((n) => n + ": " + n).join(", ") + "};";
  api = new Function("Shelly", "Timer", "print", src + ret)(Shelly, Timer, print);
  api.CONFIG.debug = false;

  return Object.assign({}, api, {
    calls: calls,
    logs: logs,
    timers: timers,
    relay: relay,
    setG2Status: function (v) { g2Status = v; },
    setG2Relay: function (v) { g2Relay = v; },
    command: function (on) { relay.output = on; relay.source = "HTTP_in"; },
    stopped: function () { return stopped; },
    // advance n timer periods (only while the timer is live, like the device)
    run: function (n) {
      for (let i = 0; i < n; i++) if (timers[0] && timers[0].live && !stopped) timers[0].cb();
    },
  });
}

module.exports = { load, SRC_PATH };
