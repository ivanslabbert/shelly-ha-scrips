// Test harness for g2-controller.js: mocked Shelly / Timer / print / HTTPServer.
// The local relay (switch:0) mirrors Switch.Set like the device. HTTP.GET routes
// by URL: the dimmer status (settable, null = timeout), the EM grid power
// (number or function of the geyser 2 relay, null = timeout), and geyser 1's
// Switch.Set (recorded; mirrored into g1()).

const fs = require("fs");
const path = require("path");

const SRC_PATH = path.join(__dirname, "g2-controller.js");
const EXPORTS = [
  "CONFIG", "state", "fresh", "full", "decide", "updateStreaks", "apply", "poll",
  "onStatus", "updateFaults", "serviceG1", "pastDue", "onHttpStatus", "step", "tick", "start",
];

function load(opts) {
  opts = opts || {};
  const src = opts.src || fs.readFileSync(SRC_PATH, "utf8");
  const statuses = { "switch:0": { id: 0, output: false } };
  const kvs = Object.assign({}, opts.kvs || {});
  const calls = [];
  const logs = [];
  const timers = [];
  const endpoints = {};
  let status = null; // dimmer status object, or null = timeout
  let grid = 0;      // W, or function(g2On, g1On) -> W, or null = timeout
  let g1 = true;     // geyser 1 relay (.25)
  let g1Ok = true;

  const Shelly = {
    getComponentStatus: function (key) {
      return Object.prototype.hasOwnProperty.call(statuses, key) ? statuses[key] : null;
    },
    call: function (method, params, cb) {
      calls.push({ method: method, params: params });
      let r = [{}, 0, ""];
      if (method === "HTTP.GET") {
        const url = params.url;
        if (url.indexOf(api.CONFIG.house.url) === 0) {
          r = status === null ? [null, -104, "Deadline exceeded"] : [{ code: 200, body: JSON.stringify(status) }, 0, ""];
        } else if (url.indexOf(api.CONFIG.em.url) === 0) {
          const w = typeof grid === "function" ? grid(statuses["switch:0"].output, g1) : grid;
          r = w === null ? [null, -104, "Deadline exceeded"] : [{ code: 200, body: JSON.stringify({ id: 0, act_power: w }) }, 0, ""];
        } else if (url.indexOf(api.CONFIG.g1.url) === 0) {
          if (!g1Ok) r = [null, -104, "Deadline exceeded"];
          else {
            g1 = url.indexOf("on=true") !== -1;
            r = [{ code: 200, body: "{\"was_on\":true}" }, 0, ""];
          }
        } else r = [null, -114, "unavailable"];
      } else if (method === "Switch.Set") {
        statuses["switch:" + params.id] = { id: params.id, output: params.on };
      } else if (method === "KVS.Get") {
        r = Object.prototype.hasOwnProperty.call(kvs, params.key) ?
          [{ value: kvs[params.key] }, 0, ""] : [null, -105, "No value"];
      } else if (method === "KVS.Set") {
        kvs[params.key] = params.value;
      }
      if (cb) cb(r[0], r[1], r[2]);
    },
  };
  const Timer = {
    set: function (ms, repeat, cb) { timers.push({ ms: ms, repeat: repeat, cb: cb }); return timers.length; },
    clear: function () {},
  };
  const HTTPServer = {
    registerEndpoint: function (name, cb) { endpoints[name] = cb; return "/script/1/" + name; },
  };
  const print = function (m) { logs.push(String(m)); };

  const ret = "\nreturn {" + EXPORTS.map((n) => n + ": " + n).join(", ") + "};";
  const api = new Function("Shelly", "Timer", "print", "HTTPServer", src + ret)(Shelly, Timer, print, HTTPServer);

  return Object.assign({}, api, {
    calls: calls,
    logs: logs,
    timers: timers,
    endpoints: endpoints,
    kvs: kvs,
    setStatus: function (s) { status = s; },
    setGrid: function (g) { grid = g; },
    setG1Ok: function (ok) { g1Ok = ok; },
    g1: function () { return g1; },
    setSys: function (time, unixtime) { statuses.sys = { time: time, unixtime: unixtime }; },
    relay: function () { return statuses["switch:0"].output; },
    setRelay: function (on) { statuses["switch:0"] = { id: 0, output: on }; },
    switchCalls: function () { return calls.filter((c) => c.method === "Switch.Set"); },
    g1Calls: function () { return calls.filter((c) => c.method === "HTTP.GET" && c.params.url.indexOf(api.CONFIG.g1.url) === 0); },
    httpStatus: function () {
      const res = { send: function () {} };
      endpoints.status({}, res);
      return JSON.parse(res.body);
    },
    run: function (n) { for (let i = 0; i < n; i++) api.step(); },
  });
}

module.exports = { load, SRC_PATH };
