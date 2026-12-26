// Test harness for em-diverter.js.
//
// Loads the pure-mJS device script with mocked Shelly / Timer / print and
// exposes its internals. The meter status (em1:0) is settable, and HTTP.GET to
// the dimmer is answered by a pluggable function, so tests can either script
// the dimmer's replies or wire in the real house-diverter harness (closed loop).

const fs = require("fs");
const path = require("path");

const SRC_PATH = path.join(__dirname, "em-diverter.js");
const EXPORTS = [
  "CONFIG", "state", "clamp", "linkUp", "piStep", "readMeter", "send", "onReply",
  "updateFaults", "publish", "step", "tick", "start",
];

function load(opts) {
  opts = opts || {};
  const src = opts.src || fs.readFileSync(SRC_PATH, "utf8");
  const statuses = {};
  const calls = [];
  const logs = [];
  const timers = [];
  const queue = [];
  let deferred = false;
  let inFlight = 0;
  let maxInFlight = 0;

  // Default dimmer: applies whatever it is asked for, up to 1.88 kW.
  let dimmer = function (kw) {
    return { code: 200, body: JSON.stringify({ applied: Math.min(kw, 1.88), max: 1.88 }) };
  };

  function answer(method, params) {
    if (method === "HTTP.GET") {
      const m = /kw=([-0-9.]+)/.exec(params.url);
      const r = dimmer(m ? parseFloat(m[1]) : NaN);
      if (r === null) return [null, -104, "Deadline exceeded"];
      return [r, 0, ""];
    }
    return [{}, 0, ""];
  }

  const Shelly = {
    getComponentStatus: function (key) {
      return Object.prototype.hasOwnProperty.call(statuses, key) ? statuses[key] : null;
    },
    call: function (method, params, cb) {
      calls.push({ method: method, params: params });
      const a = answer(method, params);
      if (!deferred) {
        if (cb) cb(a[0], a[1], a[2]);
        return;
      }
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      queue.push(function () {
        inFlight--;
        if (cb) cb(a[0], a[1], a[2]);
      });
    },
  };
  const Timer = {
    set: function (ms, repeat, cb) {
      timers.push({ ms: ms, repeat: repeat, cb: cb });
      return timers.length;
    },
    clear: function () {},
  };
  const print = function (m) { logs.push(String(m)); };

  const ret = "\nreturn {" + EXPORTS.map((n) => n + ": " + n).join(", ") + "};";
  const api = new Function("Shelly", "Timer", "print", src + ret)(Shelly, Timer, print);

  const h = Object.assign({}, api, {
    calls: calls,
    logs: logs,
    timers: timers,
    setGrid: function (watts) { statuses["em1:0"] = { id: 0, act_power: watts }; },
    clearMeter: function () { delete statuses["em1:0"]; },
    setDimmer: function (fn) { dimmer = fn; },
    defer: function (on) { deferred = on; },
    flush: function () { while (queue.length) queue.shift()(); },
    maxInFlight: function () { return maxInFlight; },
    lastSentKw: function () {
      const g = calls.filter((c) => c.method === "HTTP.GET");
      if (!g.length) return undefined;
      return parseFloat(/kw=([-0-9.]+)/.exec(g[g.length - 1].params.url)[1]);
    },
    run: function (n) { for (let i = 0; i < n; i++) api.step(); },
  });
  return h;
}

module.exports = { load, SRC_PATH };
