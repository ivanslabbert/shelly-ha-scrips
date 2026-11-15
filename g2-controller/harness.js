// Test harness for g2-controller.js: mocked Shelly / Timer / print. The relay
// (switch:0) mirrors Switch.Set like the device; HTTP.GET returns a settable
// dimmer status (or a timeout).

const fs = require("fs");
const path = require("path");

const SRC_PATH = path.join(__dirname, "g2-controller.js");
const EXPORTS = [
  "CONFIG", "state", "fresh", "decide", "updateStreaks", "apply", "poll",
  "onStatus", "updateFaults", "publish", "step", "tick", "start",
];

function load(opts) {
  opts = opts || {};
  const src = opts.src || fs.readFileSync(SRC_PATH, "utf8");
  const statuses = { "switch:0": { id: 0, output: false } };
  const calls = [];
  const logs = [];
  const timers = [];
  let status = null; // dimmer status object, or null = timeout

  const Shelly = {
    getComponentStatus: function (key) {
      return Object.prototype.hasOwnProperty.call(statuses, key) ? statuses[key] : null;
    },
    call: function (method, params, cb) {
      calls.push({ method: method, params: params });
      if (method === "HTTP.GET") {
        if (status === null) { if (cb) cb(null, -104, "Deadline exceeded"); return; }
        if (cb) cb({ code: 200, body: JSON.stringify(status) }, 0, "");
        return;
      }
      if (method === "Switch.Set") {
        statuses["switch:" + params.id] = { id: params.id, output: params.on };
      }
      if (cb) cb({}, 0, "");
    },
  };
  const Timer = {
    set: function (ms, repeat, cb) { timers.push({ ms: ms, repeat: repeat, cb: cb }); return timers.length; },
    clear: function () {},
  };
  const print = function (m) { logs.push(String(m)); };

  const ret = "\nreturn {" + EXPORTS.map((n) => n + ": " + n).join(", ") + "};";
  const api = new Function("Shelly", "Timer", "print", src + ret)(Shelly, Timer, print);

  return Object.assign({}, api, {
    calls: calls,
    logs: logs,
    timers: timers,
    setStatus: function (s) { status = s; },
    relay: function () { return statuses["switch:0"].output; },
    setRelay: function (on) { statuses["switch:0"] = { id: 0, output: on }; },
    switchCalls: function () { return calls.filter((c) => c.method === "Switch.Set"); },
    run: function (n) { for (let i = 0; i < n; i++) api.step(); },
  });
}

module.exports = { load, SRC_PATH };
