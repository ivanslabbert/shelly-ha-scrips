// Test harness for geyser-controller.js.
//
// Same idea as pid-controller/harness.js: read the pure-mJS device script, wrap it
// in a function that injects mocked Shelly / Timer / print globals, and expose its
// internals via an appended `return`. Each load() is a fresh, isolated instance.
//
// The Shelly.call mock dispatches by method: HTTP.GET returns a configurable
// response, KVS.Get/Set back onto an in-memory store (a missing key is an error),
// and Switch.Set records the command and mirrors it onto the switch:0 status so the
// next readInputs() sees it — like the real device.

const fs = require("fs");
const path = require("path");

function load() {
  const src = fs.readFileSync(
    path.join(__dirname, "geyser-controller.js"),
    "utf8"
  );

  const statuses = {}; // component key -> status object
  const kvs = {}; // key -> stored value (string)
  const switchCalls = []; // recorded Switch.Set { id, on }
  const kvsSets = []; // recorded KVS.Set { key, value }
  const httpCalls = []; // recorded HTTP.GET { url, timeout }
  const logs = [];
  const allCalls = []; // every Shelly.call
  const timers = []; // { ms, repeat, cb }

  // Response the HTTP.GET mock returns. Default: EM unreachable (transport error).
  let http = { ec: -114, em: "unavailable", result: null };
  const httpByUrl = {}; // url prefix -> response, overrides `http`

  const Shelly = {
    getComponentStatus: function (key) {
      return Object.prototype.hasOwnProperty.call(statuses, key)
        ? statuses[key]
        : null;
    },
    call: function (method, params, cb) {
      allCalls.push({ method: method, params: params });
      if (method === "HTTP.GET") {
        httpCalls.push({ url: params.url, timeout: params.timeout });
        let r = http;
        for (const k of Object.keys(httpByUrl)) {
          if (params.url.indexOf(k) === 0) r = httpByUrl[k];
        }
        if (cb) cb(r.result, r.ec, r.em);
        return;
      }
      if (method === "KVS.Get") {
        if (Object.prototype.hasOwnProperty.call(kvs, params.key)) {
          if (cb) cb({ value: kvs[params.key], etag: "e" }, 0, "");
        } else {
          if (cb) cb(null, -105, "No value for key"); // missing key = error
        }
        return;
      }
      if (method === "KVS.Set") {
        kvs[params.key] = params.value;
        kvsSets.push({ key: params.key, value: params.value });
        if (cb) cb({ etag: "e", rev: 1 }, 0, "");
        return;
      }
      if (method === "Switch.Set") {
        switchCalls.push({ id: params.id, on: params.on });
        statuses["switch:" + params.id] = { output: params.on }; // mirror to status
        if (cb) cb({ was_on: !params.on }, 0, "");
        return;
      }
      if (cb) cb(null, 0, "");
    },
  };

  const Timer = {
    set: function (ms, repeat, cb) {
      timers.push({ ms: ms, repeat: repeat, cb: cb });
      return timers.length;
    },
    clear: function () {},
  };

  const print = function (m) {
    logs.push(String(m));
  };

  const factory = new Function(
    "Shelly",
    "Timer",
    "print",
    src +
      "\nreturn { CONFIG: CONFIG, state: state, clamp: clamp," +
      " computeKW: computeKW, decideOn: decideOn, decideOff: decideOff," +
      " readInputs: readInputs, readClock: readClock, fetchGrid: fetchGrid," +
      " onGrid: onGrid, loadState: loadState, saveState: saveState," +
      " reconcileDay: reconcileDay, recordReached: recordReached," +
      " setRelay: setRelay, tick: tick, start: start," +
      " onStartupElapsed: onStartupElapsed, checkConfig: checkConfig," +
      " decide: decide, cycleWanted: cycleWanted, inDaylight: inDaylight," +
      " detectFull: detectFull, updateProxy: updateProxy, markFull: markFull," +
      " fetchHouse: fetchHouse, onHouse: onHouse, fetchRemote: fetchRemote," +
      " trackOnTime: trackOnTime, updateFaults: updateFaults," +
      " serviceMisc: serviceMisc, writeKvs: writeKvs };"
  );
  const api = factory(Shelly, Timer, print);

  return {
    // script internals
    CONFIG: api.CONFIG,
    state: api.state,
    clamp: api.clamp,
    computeKW: api.computeKW,
    decideOn: api.decideOn,
    decideOff: api.decideOff,
    readInputs: api.readInputs,
    readClock: api.readClock,
    fetchGrid: api.fetchGrid,
    onGrid: api.onGrid,
    loadState: api.loadState,
    saveState: api.saveState,
    reconcileDay: api.reconcileDay,
    recordReached: api.recordReached,
    setRelay: api.setRelay,
    tick: api.tick,
    start: api.start,
    onStartupElapsed: api.onStartupElapsed,
    checkConfig: api.checkConfig,
    decide: api.decide,
    detectFull: api.detectFull,
    updateProxy: api.updateProxy,
    markFull: api.markFull,
    cycleWanted: api.cycleWanted,
    inDaylight: api.inDaylight,
    fetchHouse: api.fetchHouse,
    onHouse: api.onHouse,
    fetchRemote: api.fetchRemote,
    trackOnTime: api.trackOnTime,
    updateFaults: api.updateFaults,
    serviceMisc: api.serviceMisc,
    writeKvs: api.writeKvs,

    // --- test helpers ---
    setStatus: function (component, obj) {
      statuses[component] = obj;
    },
    setSwitch: function (on) {
      statuses["switch:" + api.CONFIG.switchId] = { output: on };
    },
    setInput: function (stateVal) {
      statuses["input:" + api.CONFIG.inputId] = { state: stateVal };
    },
    setSys: function (timeStr, unixtime, utcOffset) {
      let s = { time: timeStr, unixtime: unixtime };
      if (utcOffset !== undefined) s.utc_offset = utcOffset;
      statuses["sys"] = s;
    },
    setHttpOk: function (code, body) {
      http = { ec: 0, em: "", result: { code: code, body: body } };
    },
    setHttpErr: function (ec, em) {
      http = { ec: ec, em: em || "err", result: null };
    },
    setHttpFor: function (prefix, code, body) {
      httpByUrl[prefix] = { ec: 0, em: "", result: { code: code, body: body } };
    },
    setHttpErrFor: function (prefix, ec) {
      httpByUrl[prefix] = { ec: ec || -114, em: "err", result: null };
    },
    vcCalls: function () {
      return allCalls.filter(function (c) { return /^(Boolean|Text|Number)\.Set$/.test(c.method); });
    },
    putKvs: function (key, value) {
      kvs[key] = value;
    },
    getKvs: function (key) {
      return kvs[key];
    },
    advance: function (ms) {
      api.state.nowMs += ms;
    },
    fireTimers: function (repeatFlag) {
      for (let i = 0; i < timers.length; i++) {
        if (timers[i].repeat === repeatFlag) timers[i].cb();
      }
    },
    timers: timers,
    switchCalls: switchCalls,
    kvsSets: kvsSets,
    httpCalls: httpCalls,
    logs: logs,
    lastSwitch: function () {
      if (switchCalls.length === 0) return undefined;
      return switchCalls[switchCalls.length - 1].on;
    },
  };
}

module.exports = { load };
