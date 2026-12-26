// Test harness for house-diverter.js.
//
// Loads the pure-mJS device script with mocked Shelly / Timer / print /
// HTTPServer globals and exposes its internals via an appended `return`.
// Each load() is a fresh, isolated instance.
//
// Shelly.call mock:
//   - HTTP.GET answers from a per-URL-prefix response table (default: transport
//     error), so the EM, the G2 contactor and the flat watch can differ.
//   - KVS.Get/Set back onto an in-memory store (missing key = error).
//   - Light.Set / Boolean|Text|Enum|Number.Set are recorded and succeed.
// Deferred mode queues callbacks instead of answering synchronously, so tests
// can measure how many RPC calls are in flight at once (Shelly allows 5).

const fs = require("fs");
const path = require("path");

const SRC_PATH = path.join(__dirname, "house-diverter.js");

const EXPORTS = [
  "CONFIG", "state", "clamp", "curveLookup", "inWindow", "tempDemand", "lossKw", "lossCph", "setpoint", "u0", "connectedKw", "estimateDivKw", "bootEst", "readClock",
  "readPipe", "updateTank", "accumulate", "reconcileDay", "updateGuarantees",
  "updateMax", "updatePast", "control", "capPct", "pollRelays", "staleRelays", "adaptUa", "ua", "pollFlat",
  "onOther", "writeOutput", "checkLight", "onLightSet", "appliedKw", "onDiv", "updateFaults",
  "kvsValue", "wantSave", "saveState", "publish", "serviceMisc", "loadState",
  "onKvsLoad", "agePending", "statusObj", "onStatus", "step", "tick", "start",
];

function load(opts) {
  opts = opts || {};
  const src = opts.src || fs.readFileSync(SRC_PATH, "utf8");

  const statuses = {};
  const kvs = Object.assign({}, opts.kvs || {});
  const calls = []; // every Shelly.call { method, params }
  const logs = [];
  const timers = [];
  const endpoints = {};
  const http = {}; // url prefix -> { ec, em, result }
  const queue = []; // deferred callbacks
  let deferred = false;
  let divKw = null; // diversion command the "EM" sends before every step (null = silent)
  let inFlight = 0;
  let maxInFlight = 0;

  function httpFor(url) {
    let best = null;
    for (const k of Object.keys(http)) {
      if (url.indexOf(k) === 0 && (best === null || k.length > best.length)) best = k;
    }
    return best === null ? { ec: -114, em: "unavailable", result: null } : http[best];
  }

  function answer(method, params) {
    if (method === "HTTP.GET") {
      const r = httpFor(params.url);
      return [r.result, r.ec, r.em];
    }
    if (method === "KVS.Get") {
      if (Object.prototype.hasOwnProperty.call(kvs, params.key)) {
        return [{ value: kvs[params.key], etag: "e" }, 0, ""];
      }
      return [null, -105, "No value for key"];
    }
    if (method === "KVS.Set") {
      kvs[params.key] = params.value;
      return [{ etag: "e", rev: 1 }, 0, ""];
    }
    if (method === "Light.Set") {
      // Mirror onto light status like the device; optionally mimic fw 2.0.3,
      // which silently ignores fractional brightness.
      const cur = statuses["light:" + params.id] || { output: false, brightness: 0 };
      const b = params.brightness;
      const apply = typeof b === "number" && !(opts.ignoreFraction && b !== Math.round(b));
      statuses["light:" + params.id] = {
        output: params.on,
        brightness: apply ? b : cur.brightness,
      };
      return [null, 0, ""];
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

  const HTTPServer = {
    registerEndpoint: function (name, cb) {
      endpoints[name] = cb;
      return "/script/1/" + name;
    },
  };

  const print = function (m) {
    logs.push(String(m));
  };

  const ret = "\nreturn {" + EXPORTS.map((n) => n + ": " + n).join(", ") + "};";
  const factory = new Function("Shelly", "Timer", "print", "HTTPServer", src + ret);
  const api = factory(Shelly, Timer, print, HTTPServer);

  // Geyser 1 contactor answers "on" unless a test says otherwise.
  http[api.CONFIG.g1.url] = { ec: 0, em: "", result: { code: 200, body: JSON.stringify({ id: 0, output: true }) } };

  const h = Object.assign({}, api);
  Object.assign(h, {
    calls: calls,
    logs: logs,
    timers: timers,
    endpoints: endpoints,
    kvs: kvs,
    setStatus: function (k, v) { statuses[k] = v; },
    setPipe: function (tC) {
      if (tC === null) delete statuses[api.CONFIG.temp.sensor];
      else statuses[api.CONFIG.temp.sensor] = { id: 100, tC: tC };
    },
    setSys: function (timeStr, unixtime, utcOffset) {
      const s = { time: timeStr, unixtime: unixtime };
      if (utcOffset !== undefined) s.utc_offset = utcOffset;
      statuses.sys = s;
    },
    clearSys: function () { delete statuses.sys; },
    setHttp: function (prefix, code, body) {
      http[prefix] = { ec: 0, em: "", result: { code: code, body: body } };
    },
    setHttpErr: function (prefix, ec) {
      http[prefix] = { ec: ec || -114, em: "err", result: null };
    },
    // Diversion command from the EM, re-sent before every run() step like the
    // real EM does every 2 s. null = the EM is silent.
    setDiv: function (kw) { divKw = kw; },
    // Old tests think in grid watts: export -> that many kW wanted, import -> 0.
    setGrid: function (watts) { divKw = watts < 0 ? -watts / 1000 : 0; },
    sendDiv: function (kw) {
      const res = { send: function () {} };
      api.onDiv({ query: "kw=" + kw }, res);
      return JSON.parse(res.body);
    },
    defer: function (on) { deferred = on; },
    flush: function () {
      while (queue.length) queue.shift()();
    },
    maxInFlight: function () { return maxInFlight; },
    callsOf: function (method) {
      return calls.filter((c) => c.method === method);
    },
    lastCall: function (method) {
      const c = h.callsOf(method);
      return c.length ? c[c.length - 1].params : undefined;
    },
    run: function (n) {
      for (let i = 0; i < n; i++) {
        if (divKw !== null) h.sendDiv(divKw);
        api.step();
      }
    },
  });
  return h;
}

module.exports = { load, SRC_PATH };
