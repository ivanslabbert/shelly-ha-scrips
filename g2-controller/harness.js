// Test harness for g2-controller.js: mocked Shelly / Timer / print / HTTPServer.
// The local relay (switch:0) mirrors Switch.Set like the device. HTTP.GET routes
// by URL: the dimmer status (settable, null = timeout), geyser 1's Switch.Set
// (moves the simulated .25 relay) and Switch.GetStatus (reads it back). Both can
// be made to fail. overlap() reports whether both relays were ever on together.

const fs = require("fs");
const path = require("path");

const SRC_PATH = path.join(__dirname, "g2-controller.js");
const EXPORTS = [
  "CONFIG", "state", "fresh", "target", "sequence", "g1Open", "updateSurplus", "updateFull",
  "updateSel", "g2CanClose", "poll", "onStatus", "updateFaults", "serviceG1", "pastDue",
  "onHttpStatus", "step", "tick", "start",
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
  let status = null;  // dimmer status object, or null = timeout
  let g1 = true;      // geyser 1 relay (.25)
  let g1SetOk = true;
  let g1GetOk = true;
  let overlap = false;
  let kvsSetOk = true;

  function check() {
    if (g1 && statuses["switch:0"].output) overlap = true;
  }

  let api = null;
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
        } else if (url.indexOf(api.CONFIG.g1.setUrl) === 0) {
          if (!g1SetOk) r = [null, -104, "Deadline exceeded"];
          else {
            g1 = url.indexOf("on=true") !== -1;
            check();
            r = [{ code: 200, body: "{\"was_on\":true}" }, 0, ""];
          }
        } else if (url.indexOf(api.CONFIG.g1.getUrl) === 0) {
          r = !g1GetOk ? [null, -104, "Deadline exceeded"] :
            [{ code: 200, body: JSON.stringify({ id: 0, output: g1 }) }, 0, ""];
        } else r = [null, -114, "unavailable"];
      } else if (method === "Switch.Set") {
        statuses["switch:" + params.id] = { id: params.id, output: params.on };
        check();
      } else if (method === "KVS.Get") {
        r = Object.prototype.hasOwnProperty.call(kvs, params.key) ?
          [{ value: kvs[params.key] }, 0, ""] : [null, -105, "No value"];
      } else if (method === "KVS.Set") {
        if (kvsSetOk) kvs[params.key] = params.value;
        else r = [null, -1, "flash error"];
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
  api = new Function("Shelly", "Timer", "print", "HTTPServer", src + ret)(Shelly, Timer, print, HTTPServer);

  return Object.assign({}, api, {
    calls: calls,
    logs: logs,
    timers: timers,
    endpoints: endpoints,
    kvs: kvs,
    setStatus: function (s) { status = s; },
    setG1SetOk: function (ok) { g1SetOk = ok; },
    setG1GetOk: function (ok) { g1GetOk = ok; },
    setKvsSetOk: function (ok) { kvsSetOk = ok; },
    g1: function () { return g1; },
    setG1: function (on) { g1 = on; check(); },
    overlap: function () { return overlap; },
    setSys: function (time, unixtime) { statuses.sys = { time: time, unixtime: unixtime }; },
    relay: function () { return statuses["switch:0"].output; },
    setRelay: function (on) { statuses["switch:0"] = { id: 0, output: on }; check(); },
    switchCalls: function () { return calls.filter((c) => c.method === "Switch.Set"); },
    g1Sets: function () { return calls.filter((c) => c.method === "HTTP.GET" && c.params.url.indexOf(api.CONFIG.g1.setUrl) === 0); },
    httpStatus: function () {
      const res = { send: function () {} };
      endpoints.status({}, res);
      return JSON.parse(res.body);
    },
    run: function (n) { for (let i = 0; i < n; i++) api.step(); },
  });
}

module.exports = { load, SRC_PATH };
