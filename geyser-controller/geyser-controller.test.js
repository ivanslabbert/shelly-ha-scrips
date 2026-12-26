const { test } = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./harness");

// A clean instance with runtime state zeroed (start() already ran on load()).
function fresh() {
  const h = load();
  h.CONFIG.debug = false;
  const s = h.state;
  s.gridW = 0;
  s.gridTs = 0;
  s.gridFresh = false;
  s.emInFlight = false;
  s.emReqMs = 0;
  s.minOfDay = 0;
  s.localDay = 0;
  s.timeFresh = false;
  s.relayOn = false;
  s.demandRaw = false;
  s.demandValid = true;
  s.reachedToday = false;
  s.reachedDay = 0;
  s.nowMs = 0;
  s.lastSwitchMs = -100000000;
  s.importCapStreak = 0;
  s.bootGuardDone = true;
  s.kvsLoaded = true;
  return h;
}

// Decision context with sensible defaults; override per test.
function ctx(over) {
  const c = {
    demand: true,
    kWimport: 0,
    kWexport: 0,
    minOfDay: 0,
    reachedTemp: false,
    timeFresh: true,
    gridFresh: true,
  };
  if (over) Object.assign(c, over);
  return c;
}

// Fixed clock so localDay is stable and time-of-day comes from the string.
function primeClock(h, timeStr) {
  h.setSys(timeStr, 1700000000, 0);
  h.readClock();
  h.state.reachedDay = h.state.localDay; // avoid a spurious daily reset inside tick()
}

function seedGrid(h, watts) {
  h.setHttpOk(200, JSON.stringify({ act_power: watts }));
  h.fetchGrid();
  h.state.gridTs = h.state.nowMs;
}

// ===========================================================================
//  Policy: solar in daylight, one afternoon cycle if short, otherwise off
// ===========================================================================

function dec(h, over, capOff, relayOn, onReason) {
  return h.decide(ctx(over), !!capOff, !!relayOn, onReason || "");
}

test("solar: >= 2 kW available in daylight turns on", function () {
  const h = fresh();
  assert.deepEqual(dec(h, { minOfDay: 600, kWexport: 2.0 }), { on: true, force: false, reason: "solar" });
  assert.equal(dec(h, { minOfDay: 360, kWexport: 2.5 }).on, true, "06:00 is daylight");
});

test("solar: below 2 kW available does not turn on", function () {
  const h = fresh();
  assert.equal(dec(h, { minOfDay: 600, kWexport: 1.9 }).on, false);
});

test("solar: no heating outside daylight, even with surplus", function () {
  const h = fresh();
  assert.equal(dec(h, { minOfDay: 359, kWexport: 3, reachedTemp: true }).on, false);
  assert.equal(dec(h, { minOfDay: 1170, kWexport: 3, reachedTemp: true }).on, false, "19:30 is night");
  assert.equal(dec(h, { minOfDay: 1170, kWexport: 3, reachedTemp: true }, false, true, "solar").on, false,
    "no hold at night");
});

test("solar: holds while on for solar, sheds on the debounced import cap", function () {
  const h = fresh();
  assert.equal(dec(h, { minOfDay: 700, kWexport: 0.5 }, false, true, "solar").on, true, "hold");
  assert.equal(dec(h, { minOfDay: 700, kWexport: 0 }, true, true, "solar").on, false, "cap sheds");
  assert.equal(dec(h, { minOfDay: 700, kWexport: 0.5 }, false, true, "").on, false, "no hold without solar reason");
});

test("solar: grid unknown -> off (can't see the sun)", function () {
  const h = fresh();
  assert.equal(dec(h, { minOfDay: 700, gridFresh: false, kWexport: 5 }, false, true, "solar").on, false);
});

test("import cap: > 1 kW (strict) while gridFresh", function () {
  const h = fresh();
  assert.equal(h.decideOff(ctx({ kWimport: 1.0 })), false);
  assert.equal(h.decideOff(ctx({ kWimport: 1.01 })), true);
  assert.equal(h.decideOff(ctx({ kWimport: 5, gridFresh: false })), false);
});

test("cycle: from 15:00 until 22:00 when today's on-time is short", function () {
  const h = fresh();
  assert.equal(dec(h, { minOfDay: 899 }).on, false);
  assert.deepEqual(dec(h, { minOfDay: 900 }), { on: true, force: false, reason: "cycle" });
  assert.equal(dec(h, { minOfDay: 1319 }).on, true);
  assert.equal(dec(h, { minOfDay: 1320 }).on, false, "window closed at 22:00");
});

test("cycle: beats the import cap and needs no grid reading", function () {
  const h = fresh();
  assert.equal(dec(h, { minOfDay: 960, gridFresh: false, kWimport: 4 }, true).on, true);
});

test("cycle: done once the on-time target is reached -> off", function () {
  const h = fresh();
  assert.equal(dec(h, { minOfDay: 960, reachedTemp: true }, false, true, "cycle").on, false);
});

test("night: off, no grid heating", function () {
  const h = fresh();
  assert.equal(dec(h, { minOfDay: 0, reachedTemp: false }).on, false);
  assert.equal(dec(h, { minOfDay: 1400 }, false, true, "cycle").on, false);
});

test("no clock: heats like a plain geyser", function () {
  const h = fresh();
  assert.deepEqual(dec(h, { timeFresh: false, gridFresh: false }), { on: true, force: false, reason: "noclock" });
});

test("no demand (thermostat mode) always off, forced", function () {
  const h = fresh();
  assert.deepEqual(dec(h, { demand: false, minOfDay: 960, kWexport: 5 }), { on: false, force: true, reason: "" });
});

test("computeKW splits export and import by sign", function () {
  const h = fresh();
  let kw = h.computeKW(-1500);
  assert.equal(kw.kWexport, 1.5);
  assert.equal(kw.kWimport, 0);
  kw = h.computeKW(800);
  assert.equal(kw.kWexport, 0);
  assert.equal(kw.kWimport, 0.8);
});

test("thresholds are configurable", function () {
  const h = fresh();
  h.CONFIG.power.solarOnKw = 1.0;
  assert.equal(h.decideOn(ctx({ minOfDay: 700, kWexport: 1.2 })), true);
  h.CONFIG.power.importCapKw = 2.0;
  assert.equal(h.decideOff(ctx({ kWimport: 1.5 })), false);
});

test("checkConfig warns when the element is bigger than the deadband", function () {
  const h = fresh();
  h.CONFIG.debug = true;
  h.CONFIG.power.geyserKw = 5.0;
  h.checkConfig();
  assert.ok(h.logs.some(function (l) { return l.indexOf("WARN") !== -1; }));
});

test("checkConfig is quiet for the shipped configuration", function () {
  const h = fresh();
  h.CONFIG.debug = true;
  h.checkConfig();
  assert.ok(!h.logs.some(function (l) { return l.indexOf("WARN") !== -1; }));
});

// ===========================================================================
//  tick() integration
// ===========================================================================

test("satisfied tank turns off immediately, bypassing dwell", function () {
  const h = fresh();
  h.CONFIG.thermostat = true; // wired-thermostat mode
  primeClock(h, "12:00");
  h.setInput(false);
  h.setSwitch(true);
  h.state.lastSwitchMs = h.state.nowMs;
  h.tick();
  assert.equal(h.lastSwitch(), false);
});

test("sunny day: on with surplus, holds, sheds after the debounce when the sun fades", function () {
  const h = fresh();
  primeClock(h, "11:00");
  h.state.reachedToday = true;
  h.setSwitch(false);
  h.state.gridFresh = true;
  h.state.gridTs = 1e12;
  h.state.gridW = -2500;
  h.tick();
  assert.equal(h.lastSwitch(), true);
  assert.equal(h.state.onReason, "solar");
  h.setSwitch(true);
  h.state.gridW = 500; // flat eats the surplus: 0.5 kW import, within the cap
  h.tick();
  assert.equal(h.switchCalls.length, 1, "holds");
  h.state.gridW = 1800; // cloud: import over the 1 kW cap
  h.state.nowMs += 200000; // past the dwell
  h.tick();
  h.tick();
  assert.equal(h.switchCalls.length, 1, "debouncing");
  h.tick();
  assert.equal(h.lastSwitch(), false);
});

test("cloudy day: one cycle from 15:00 until the thermostat cuts out (detected), then off", function () {
  const h = fresh();
  primeClock(h, "15:00");
  h.setHttpFor("http://192.168.1.23/script/1/status", 200, JSON.stringify({ kw: 0 }));
  h.state.reachedToday = false;
  h.setSwitch(false);
  const grid = function (w) { h.setHttpOk(200, JSON.stringify({ act_power: w })); };
  const run = function (n) {
    for (let i = 0; i < n; i++) {
      h.tick();
      h.setSwitch(h.state.relayOn); // the relay follows the command, like the device
    }
  };
  grid(500);
  run(4); // relay closes for the cycle; baseline sampled
  assert.equal(h.state.relayOn, true);
  assert.equal(h.state.onReason, "cycle");
  grid(3500); // element drawing 3 kW
  run(20);
  assert.equal(h.state.reachedToday, false, "still heating");
  grid(500); // thermostat opens: load drops 3 kW
  run(12);
  assert.equal(h.state.reachedToday, true, "full detected via probe");
  assert.equal(h.state.relayOn, false, "cycle over");
});

test("cycle: a passing cloud is not mistaken for cut-out (probe sees the element drawing)", function () {
  const h = fresh();
  primeClock(h, "15:00");
  h.setHttpFor("http://192.168.1.23/script/1/status", 200, JSON.stringify({ kw: 0 }));
  h.state.reachedToday = false;
  h.setSwitch(false);
  let load = 0; // flat element drawing?
  let base = 500;
  const run = function (n) {
    for (let i = 0; i < n; i++) {
      h.setHttpOk(200, JSON.stringify({ act_power: base + (h.state.relayOn ? load : 0) }));
      h.tick();
      h.setSwitch(h.state.relayOn);
    }
  };
  load = 3000;
  run(20); // heating
  base = -2500; // sun breaks through: 3 kW more export, element still drawing
  run(14);
  assert.equal(h.state.reachedToday, false, "not marked full");
  assert.equal(h.state.relayOn, true, "heating resumed after the probe");
});

test("switch-on with no load rise means the tank is already full", function () {
  const h = fresh();
  primeClock(h, "15:00");
  h.setHttpFor("http://192.168.1.23/script/1/status", 200, JSON.stringify({ kw: 0 }));
  h.state.reachedToday = false;
  h.setSwitch(false);
  h.setHttpOk(200, JSON.stringify({ act_power: 400 })); // nothing changes when the relay closes
  primeClock(h, "14:58"); // before the cycle: establish a grid baseline
  for (let i = 0; i < 4; i++) h.tick();
  primeClock(h, "15:00");
  for (let i = 0; i < 6; i++) { h.tick(); h.setSwitch(h.state.relayOn); }
  assert.equal(h.state.reachedToday, true, "detected within ~1 min");
  for (let i = 0; i < 10; i++) { h.tick(); h.setSwitch(h.state.relayOn); }
  assert.equal(h.state.relayOn, false, "off once the 2-min dwell allows (element wasn't drawing anyway)");
});

test("cycle is capped at cycle.maxMin of relay time", function () {
  const h = fresh();
  assert.equal(h.cycleWanted(ctx({ minOfDay: 960, cycleOnS: 179 * 60 })), true);
  assert.equal(h.cycleWanted(ctx({ minOfDay: 960, cycleOnS: 180 * 60 })), false);
});

test("after 'full', solar may retry only after the refill hold", function () {
  const h = fresh();
  assert.equal(h.decide(ctx({ minOfDay: 700, kWexport: 3, reachedTemp: true, refillOk: false }), false, false, "").on, false);
  assert.equal(h.decide(ctx({ minOfDay: 700, kWexport: 3, reachedTemp: true, refillOk: true }), false, false, "").on, true);
});

test("cycle time is persisted and restored; reset daily", function () {
  const h = fresh();
  h.state.cycleOnS = 1234;
  h.writeKvs();
  const saved = JSON.parse(h.kvsSets[h.kvsSets.length - 1].value);
  assert.equal(saved.cyc, 1234);
  const h2 = fresh();
  h2.putKvs("geyser_flat_state", JSON.stringify({ day: 7, reached: false, onS: 0, cyc: 600 }));
  h2.loadState();
  assert.equal(h2.state.cycleOnS, 600);
  h2.state.reachedDay = 7;
  h2.state.localDay = 8;
  h2.reconcileDay();
  assert.equal(h2.state.cycleOnS, 0);
});

test("evening and night: no grid heating at all", function () {
  const h = fresh();
  primeClock(h, "20:00");
  h.state.reachedToday = true;
  h.setSwitch(true); // e.g. left on by a reboot
  h.state.lastSwitchMs = -1e9;
  h.tick();
  assert.equal(h.lastSwitch(), false);
});

test("no redundant Switch.Set when already in the desired state", function () {
  const h = fresh();
  primeClock(h, "16:00");
  h.state.reachedToday = false;
  h.setSwitch(true);
  h.tick();
  assert.equal(h.switchCalls.length, 0);
});

test("minimum dwell blocks a second change inside the window", function () {
  const h = fresh();
  h.state.nowMs = 1000000;
  h.setRelay(true, false);
  assert.equal(h.switchCalls.length, 1);
  h.state.nowMs += 30000;
  h.setRelay(false, false);
  assert.equal(h.switchCalls.length, 1);
  h.state.nowMs += 200000;
  h.setRelay(false, false);
  assert.equal(h.switchCalls.length, 2);
  assert.equal(h.lastSwitch(), false);
});

test("force bypasses the dwell window", function () {
  const h = fresh();
  h.state.nowMs = 1000000;
  h.setRelay(true, false);
  h.state.nowMs += 1000;
  h.setRelay(false, true);
  assert.equal(h.switchCalls.length, 2);
  assert.equal(h.lastSwitch(), false);
});

// ===========================================================================
//  Persistence, daily reset, boot guard
// ===========================================================================

test("daily reset clears the reached flag and persists once", function () {
  const h = fresh();
  h.state.reachedToday = true;
  h.state.reachedDay = 5;
  h.state.localDay = 6;
  h.reconcileDay();
  assert.equal(h.state.reachedToday, false);
  assert.equal(h.state.reachedDay, 6);
  assert.equal(h.kvsSets.length, 1);
  // Same day again -> no further write.
  h.reconcileDay();
  assert.equal(h.kvsSets.length, 1);
});

test("recordReached writes exactly once on false->true", function () {
  const h = fresh();
  h.state.demandRaw = false; // tank satisfied
  h.state.reachedToday = false;
  h.recordReached();
  assert.equal(h.state.reachedToday, true);
  assert.equal(h.kvsSets.length, 1);
  h.recordReached(); // already true
  assert.equal(h.kvsSets.length, 1);
});

test("startup guard suppresses recording the reached flag", function () {
  const h = fresh();
  h.CONFIG.thermostat = true; // wired-thermostat mode
  primeClock(h, "08:00");
  h.state.bootGuardDone = false;
  h.setInput(false); // satisfied
  h.setSwitch(false);
  h.tick();
  assert.equal(h.state.reachedToday, false); // not recorded during the guard
  h.onStartupElapsed(); // 30 s elapsed
  h.tick();
  assert.equal(h.state.reachedToday, true);
});

test("KVS missing key -> first-boot defaults, no crash", function () {
  const h = fresh();
  h.state.reachedToday = true; // will be overwritten by load only if key present
  h.state.reachedDay = 99;
  h.loadState(); // key absent
  assert.equal(h.state.kvsLoaded, true);
  // Defaults untouched because nothing was loaded.
  assert.equal(h.state.reachedDay, 99);
});

test("KVS corrupt value -> defaults, no crash", function () {
  const h = fresh();
  h.putKvs(h.CONFIG.kvsKey, "{not valid json");
  h.state.reachedToday = false;
  h.state.reachedDay = 0;
  h.loadState();
  assert.equal(h.state.kvsLoaded, true);
  assert.equal(h.state.reachedToday, false);
});

test("KVS existing value is loaded", function () {
  const h = fresh();
  h.putKvs(h.CONFIG.kvsKey, JSON.stringify({ day: 9, reached: true }));
  h.loadState();
  assert.equal(h.state.reachedDay, 9);
  assert.equal(h.state.reachedToday, true);
});

// ===========================================================================
//  Async grid fetch
// ===========================================================================

test("onGrid happy path parses act_power and marks fresh", function () {
  const h = fresh();
  h.setHttpOk(200, JSON.stringify({ act_power: -2500 }));
  h.fetchGrid();
  assert.equal(h.state.gridW, -2500);
  assert.equal(h.state.gridFresh, true);
  assert.deepEqual(h.computeKW(h.state.gridW), { kWimport: 0, kWexport: 2.5 });
});

test("transport error keeps the last good reading", function () {
  const h = fresh();
  h.setHttpOk(200, JSON.stringify({ act_power: -1000 }));
  h.fetchGrid();
  h.setHttpErr(-114, "unavailable");
  h.fetchGrid();
  assert.equal(h.state.gridW, -1000); // unchanged
  assert.equal(h.state.gridFresh, true);
});

test("HTTP non-200 does not update the reading", function () {
  const h = fresh();
  h.setHttpOk(500, "oops");
  h.fetchGrid();
  assert.equal(h.state.gridFresh, false);
});

test("bad JSON body does not throw or update", function () {
  const h = fresh();
  h.setHttpOk(200, "not json");
  h.fetchGrid();
  assert.equal(h.state.gridFresh, false);
});

test("null act_power does not update", function () {
  const h = fresh();
  h.setHttpOk(200, JSON.stringify({ act_power: null }));
  h.fetchGrid();
  assert.equal(h.state.gridFresh, false);
});

test("scale flips the CT sign", function () {
  const h = fresh();
  h.CONFIG.em.scale = -1;
  h.setHttpOk(200, JSON.stringify({ act_power: 2500 })); // device says +2500
  h.fetchGrid();
  assert.equal(h.state.gridW, -2500); // becomes export after the flip
});

test("overlap guard prevents a second concurrent request", function () {
  const h = fresh();
  h.state.nowMs = 1000;
  h.state.emInFlight = true;
  h.state.emReqMs = 1000;
  h.fetchGrid();
  assert.equal(h.httpCalls.length, 0);
});

test("a stuck in-flight request is re-issued after the timeout", function () {
  const h = fresh();
  h.state.emInFlight = true;
  h.state.emReqMs = 0;
  h.state.nowMs = h.CONFIG.em.timeoutS * 1000 + 6000; // past timeout + margin
  h.setHttpErr(-114, "x"); // re-issue; response irrelevant
  h.fetchGrid();
  assert.equal(h.httpCalls.length, 1);
});

test("a stale reading becomes unknown in tick()", function () {
  const h = fresh();
  primeClock(h, "12:00");
  h.setInput(true);
  h.state.gridW = -3000;
  h.state.gridFresh = true;
  h.state.gridTs = 0;
  h.state.nowMs = 60000; // tick adds sampleMs -> 70 s since gridTs > 60 s max age
  h.setHttpErr(-114, "x"); // the tick's own fetch fails, so it stays unknown
  h.tick();
  assert.equal(h.state.gridFresh, false);
});

// ===========================================================================
//  Wiring / startup
// ===========================================================================

test("input typed as button (state null) is treated as no demand", function () {
  const h = fresh();
  h.CONFIG.thermostat = true; // wired-thermostat mode
  primeClock(h, "12:00");
  h.setInput(null); // stateless button-type input
  h.setSwitch(true);
  h.readInputs();
  assert.equal(h.state.demandValid, false);
  h.tick();
  assert.equal(h.lastSwitch(), false); // no demand -> off
});

test("start() registers a repeating tick and a one-shot guard", function () {
  const h = fresh();
  let repeat = 0;
  let oneShot = 0;
  for (let i = 0; i < h.timers.length; i++) {
    if (h.timers[i].repeat === true) repeat++;
    else oneShot++;
  }
  assert.ok(repeat >= 1, "a repeating timer is set");
  assert.ok(oneShot >= 1, "a one-shot timer is set");
});

// ===========================================================================
//  Blind thermostat, on-time "reached", house surplus, no-clock fallback, faults
// ===========================================================================

const HOUSE = "http://192.168.1.23/script/1/status";

test("blind mode assumes demand regardless of the input", function () {
  const h = fresh();
  h.CONFIG.thermostat = false;
  h.setInput(false);
  h.readInputs();
  assert.equal(h.state.demandRaw, true);
  assert.equal(h.state.demandValid, false, "never infers 'reached' from the input");
});

test("detection disabled: 90 min of relay on-time marks the tank hot today", function () {
  const h = fresh();
  h.CONFIG.detect.enabled = false;
  primeClock(h, "12:00");
  h.setSwitch(true);
  h.state.relayOn = true;
  h.state.onS = 89 * 60;
  for (let i = 0; i < 5; i++) { h.advance(10000); h.trackOnTime(); }
  assert.equal(h.state.reachedToday, false);
  for (let i = 0; i < 2; i++) { h.advance(10000); h.trackOnTime(); }
  assert.equal(h.state.reachedToday, true);
  const saved = JSON.parse(h.kvsSets[h.kvsSets.length - 1].value);
  assert.equal(saved.reached, true);
  assert.ok(saved.onS >= 5400);
});

test("on-time is persisted every 10 min while on and when the relay turns off", function () {
  const h = fresh();
  primeClock(h, "12:00");
  h.setSwitch(true);
  h.state.relayOn = true;
  h.state.onSavedMs = h.state.nowMs;
  for (let i = 0; i < 59; i++) { h.advance(10000); h.trackOnTime(); }
  assert.equal(h.kvsSets.length, 0);
  h.advance(10000);
  h.trackOnTime();
  assert.equal(h.kvsSets.length, 1);
  h.setSwitch(false);
  h.state.relayOn = false;
  h.advance(10000);
  h.trackOnTime();
  assert.equal(h.kvsSets.length, 2, "saved on switch-off");
});

test("daily reset clears the on-time; persisted on-time is restored on boot", function () {
  let h = fresh();
  h.state.onS = 3000;
  h.state.reachedDay = 5;
  h.state.localDay = 6;
  h.state.timeFresh = true;
  h.reconcileDay();
  assert.equal(h.state.onS, 0);

  h = fresh();
  h.putKvs("geyser_flat_state", JSON.stringify({ day: 7, reached: false, onS: 1234 }));
  h.loadState();
  assert.equal(h.state.onS, 1234);
});

test("house diverter power counts as available surplus", function () {
  const h = fresh();
  let kw = h.computeKW(-500, 1.5); // exporting 0.5 + house soaking 1.5
  assert.equal(kw.kWexport, 2.0);
  assert.equal(kw.kWimport, 0);
  kw = h.computeKW(300, 1.0); // importing 0.3 while the house diverts 1.0
  assert.ok(Math.abs(kw.kWexport - 0.7) < 1e-9);
  assert.ok(Math.abs(kw.kWimport - 0.3) < 1e-9);
  assert.equal(h.computeKW(-500).kWexport, 0.5, "no house diverter");
});

test("flat takes surplus first: turns on when house diversion makes 2 kW available", function () {
  const h = fresh();
  primeClock(h, "09:00"); // before 10:00: needs 2 kW
  h.state.reachedToday = true;
  h.setSwitch(false);
  h.state.gridW = -200;
  h.state.gridFresh = true;
  h.state.gridTs = 1e12;
  h.state.houseKw = 1.9;
  h.state.houseFresh = true;
  h.state.houseTs = 1e12;
  h.tick();
  assert.equal(h.lastSwitch(), true);
});

test("house status endpoint is parsed; stale house -> houseKw 0", function () {
  const h = fresh();
  h.setHttpFor(HOUSE, 200, JSON.stringify({ kw: 1.25, u: 60, src: "divert" }));
  h.fetchHouse();
  assert.equal(h.state.houseKw, 1.25);
  assert.equal(h.state.houseFresh, true);
  h.state.houseTs = h.state.nowMs;
  h.setHttpErrFor(HOUSE);
  h.setHttpErr(-114, "x");
  primeClock(h, "12:00");
  for (let i = 0; i < 7; i++) h.tick(); // 70 s > 60 s max age
  assert.equal(h.state.houseFresh, false);
  assert.equal(h.state.houseKw, 0);
});

test("grid and house reads alternate: one HTTP request per tick", function () {
  const h = fresh();
  primeClock(h, "12:00");
  h.setSwitch(true);
  const before = h.httpCalls.length;
  for (let i = 0; i < 6; i++) h.tick();
  const urls = h.httpCalls.slice(before).map(function (c) { return c.url; });
  assert.equal(urls.length, 6);
  assert.equal(urls.filter(function (u) { return u.indexOf(HOUSE) === 0; }).length, 3);
});

test("no clock: heats like a plain geyser, even over the import cap (no cycling)", function () {
  const h = fresh();
  h.setSys("garbage", 0); // clock unknown
  h.setSwitch(false);
  seedGrid(h, 4000); // importing well over every cap
  for (let i = 0; i < 6; i++) {
    h.state.gridTs = h.state.nowMs + 10000;
    h.tick();
  }
  assert.equal(h.state.relayOn, true);
  assert.equal(h.switchCalls.filter(function (c) { return c.on === false; }).length, 0);
});

test("faults are debounced, listed, and published to virtual components", function () {
  const h = fresh();
  h.state.timeFresh = false;
  h.setSys("garbage", 0);
  h.setHttpErr(-114, "x");
  h.setHttpErrFor(HOUSE);
  h.setSwitch(false);
  for (let i = 0; i < 5; i++) h.tick();
  assert.equal(h.state.faultText, "OK", "debounced");
  for (let i = 0; i < 4; i++) h.tick();
  assert.equal(h.state.faultText, "grid,house,clock");
  for (let i = 0; i < 4; i++) h.tick();
  const vc = h.vcCalls();
  assert.ok(vc.some(function (c) { return c.method === "Boolean.Set" && c.params.value === true; }));
  assert.ok(vc.some(function (c) { return c.method === "Text.Set" && c.params.value === "grid,house,clock"; }));
});
