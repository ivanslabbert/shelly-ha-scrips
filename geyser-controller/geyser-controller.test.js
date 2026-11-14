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
//  Pure ON logic
// ===========================================================================

test("export >= 2 kW heats at any time", function () {
  const h = fresh();
  assert.equal(h.decideOn(ctx({ minOfDay: 0, kWexport: 2 })), true);
  assert.equal(h.decideOn(ctx({ minOfDay: 360, kWexport: 5 })), true);
});

test("export 1.5 kW before 10:00 does not heat", function () {
  const h = fresh();
  assert.equal(h.decideOn(ctx({ minOfDay: 540, kWexport: 1.5 })), false);
});

test("export 1 kW after 10:00 heats", function () {
  const h = fresh();
  assert.equal(h.decideOn(ctx({ minOfDay: 600, kWexport: 1.0 })), true);
});

test("export 1 kW before 10:00 does not heat (needs 2 kW)", function () {
  const h = fresh();
  assert.equal(h.decideOn(ctx({ minOfDay: 540, kWexport: 1.0 })), false);
});

test("after 11:00 heats unconditionally (no surplus)", function () {
  const h = fresh();
  assert.equal(h.decideOn(ctx({ minOfDay: 660, kWexport: 0 })), true);
});

test("after 15:00 and not yet hot heats with no surplus", function () {
  const h = fresh();
  assert.equal(
    h.decideOn(ctx({ minOfDay: 960, kWexport: 0, reachedTemp: false })),
    true
  );
});

test("no demand never heats", function () {
  const h = fresh();
  assert.equal(
    h.decideOn(ctx({ demand: false, kWexport: 5, minOfDay: 700 })),
    false
  );
});

test("grid unknown: export terms cannot fire", function () {
  const h = fresh();
  assert.equal(
    h.decideOn(ctx({ gridFresh: false, kWexport: 5, minOfDay: 540 })),
    false
  );
});

test("grid unknown: schedule term still fires after 11:00", function () {
  const h = fresh();
  assert.equal(h.decideOn(ctx({ gridFresh: false, minOfDay: 660 })), true);
});

test("time unknown: base export term still fires", function () {
  const h = fresh();
  assert.equal(
    h.decideOn(ctx({ timeFresh: false, kWexport: 2, minOfDay: 0 })),
    true
  );
});

test("time unknown: schedule terms suppressed", function () {
  const h = fresh();
  assert.equal(
    h.decideOn(ctx({ timeFresh: false, kWexport: 0, minOfDay: 660 })),
    false
  );
  // after-10 export term also needs the clock
  assert.equal(
    h.decideOn(ctx({ timeFresh: false, kWexport: 1, minOfDay: 600 })),
    false
  );
});

// ===========================================================================
//  Pure OFF (import cap) logic
// ===========================================================================

test("before 10:00 import > 2 kW sheds", function () {
  const h = fresh();
  assert.equal(h.decideOff(ctx({ minOfDay: 540, kWimport: 2.5 })), true);
});

test("before 10:00 import exactly 2 kW does not shed (strict >)", function () {
  const h = fresh();
  assert.equal(h.decideOff(ctx({ minOfDay: 540, kWimport: 2.0 })), false);
});

test("after 10:00 import > 3 kW sheds", function () {
  const h = fresh();
  assert.equal(h.decideOff(ctx({ minOfDay: 600, kWimport: 3.5 })), true);
});

test("after 10:00 import 2.5 kW does not shed (cap is 3)", function () {
  const h = fresh();
  assert.equal(h.decideOff(ctx({ minOfDay: 600, kWimport: 2.5 })), false);
});

test("grid unknown: import cap cannot be enforced", function () {
  const h = fresh();
  assert.equal(
    h.decideOff(ctx({ gridFresh: false, kWimport: 5, minOfDay: 540 })),
    false
  );
});

test("time unknown: import cap uses the stricter (before-10) limit", function () {
  const h = fresh();
  assert.equal(
    h.decideOff(ctx({ timeFresh: false, kWimport: 2.5, minOfDay: 600 })),
    true
  );
});

// ===========================================================================
//  computeKW
// ===========================================================================

test("computeKW splits export and import by sign", function () {
  const h = fresh();
  assert.deepEqual(h.computeKW(-2500), { kWimport: 0, kWexport: 2.5 });
  assert.deepEqual(h.computeKW(1500), { kWimport: 1.5, kWexport: 0 });
  assert.deepEqual(h.computeKW(0), { kWimport: 0, kWexport: 0 });
});

// ===========================================================================
//  Configurable power settings
// ===========================================================================

test("export ON thresholds are configurable", function () {
  const h = fresh();
  h.CONFIG.power.onExportAnytime = 4.0; // need 4 kW surplus to heat any time
  assert.equal(h.decideOn(ctx({ minOfDay: 0, kWexport: 3 })), false);
  assert.equal(h.decideOn(ctx({ minOfDay: 0, kWexport: 4 })), true);
  h.CONFIG.power.onExportAfter10 = 0.5; // 0.5 kW surplus is enough after 10:00
  assert.equal(h.decideOn(ctx({ minOfDay: 600, kWexport: 0.5 })), true);
});

test("import cap thresholds are configurable", function () {
  const h = fresh();
  h.CONFIG.power.importCapAfter10 = 1.0; // shed above 1 kW import after 10:00
  assert.equal(h.decideOff(ctx({ minOfDay: 600, kWimport: 1.5 })), true);
  assert.equal(h.decideOff(ctx({ minOfDay: 600, kWimport: 0.8 })), false);
});

test("checkConfig warns when the element is bigger than the deadband", function () {
  const h = fresh();
  h.CONFIG.debug = true;
  h.logs.length = 0;
  h.CONFIG.power.geyserKw = 10; // deadband = importCapAfter10 + onExportAfter10 = 4
  h.checkConfig();
  let warned = false;
  for (let i = 0; i < h.logs.length; i++) {
    if (h.logs[i].indexOf("WARN") !== -1) warned = true;
  }
  assert.ok(warned, "expected a cycling warning");
});

test("checkConfig is quiet for a sane element/threshold combination", function () {
  const h = fresh();
  h.CONFIG.debug = true;
  h.logs.length = 0;
  h.CONFIG.power.geyserKw = 3; // deadband 4 >= 3
  h.checkConfig();
  let warned = false;
  for (let i = 0; i < h.logs.length; i++) {
    if (h.logs[i].indexOf("WARN") !== -1) warned = true;
  }
  assert.equal(warned, false);
});

// ===========================================================================
//  tick() integration: precedence, hold, chatter
// ===========================================================================

test("satisfied tank turns off immediately, bypassing dwell", function () {
  const h = fresh();
  h.CONFIG.thermostat = true; // wired-thermostat mode
  primeClock(h, "12:00");
  h.setInput(false); // thermostat satisfied
  h.setSwitch(true); // relay currently on
  h.state.lastSwitchMs = h.state.nowMs; // pretend it just switched
  h.tick();
  assert.equal(h.lastSwitch(), false);
});

test("last resort (after 15:00, never hot) overrides the import cap", function () {
  const h = fresh();
  primeClock(h, "16:00");
  h.state.reachedToday = false;
  h.state.reachedDay = h.state.localDay;
  h.setInput(true);
  h.setSwitch(false);
  seedGrid(h, 4000); // importing 4 kW, over the cap
  // Run past the debounce window: the cap would shed if not for last-resort.
  h.tick();
  h.tick();
  h.tick();
  h.tick();
  assert.equal(h.state.relayOn, true);
  assert.equal(h.lastSwitch(), true);
});

test("import cap sheds only after the debounce window", function () {
  const h = fresh();
  primeClock(h, "10:30"); // after 10:00, before 11:00 -> no schedule ON term
  h.state.reachedToday = true; // no last resort
  h.state.reachedDay = h.state.localDay;
  h.setInput(true);
  h.setSwitch(true); // relay on
  seedGrid(h, 3500); // importing 3.5 kW, over the 3 kW cap
  h.CONFIG.importCapDebounceTicks = 3;
  h.tick(); // streak 1 -> hold
  h.tick(); // streak 2 -> hold
  assert.equal(h.switchCalls.length, 0);
  h.tick(); // streak 3 -> shed
  assert.equal(h.switchCalls.length, 1);
  assert.equal(h.lastSwitch(), false);
});

test("no redundant Switch.Set when already in the desired state", function () {
  const h = fresh();
  primeClock(h, "12:00"); // after 11:00 -> desired ON
  h.setInput(true);
  h.setSwitch(true); // already on
  h.tick();
  assert.equal(h.switchCalls.length, 0);
});

test("holds in the deadband (surplus below ON, no import) — no switching", function () {
  const h = fresh();
  primeClock(h, "09:00");
  h.setInput(true);
  h.state.gridW = -1000; // exporting 1 kW: below the 2 kW before-10 ON threshold
  h.state.gridFresh = true;
  h.state.gridTs = 1000000000; // never stale
  h.setSwitch(false);
  h.tick();
  assert.equal(h.switchCalls.length, 0); // stays off
  h.setSwitch(true);
  h.tick();
  assert.equal(h.switchCalls.length, 0); // stays on
});

test("minimum dwell blocks a second change inside the window", function () {
  const h = fresh();
  h.state.nowMs = 1000000;
  h.setRelay(true, false); // off -> on, allowed (first switch)
  assert.equal(h.switchCalls.length, 1);
  h.state.nowMs += 30000; // 30 s < 120 s dwell
  h.setRelay(false, false); // blocked
  assert.equal(h.switchCalls.length, 1);
  h.state.nowMs += 200000; // past the dwell
  h.setRelay(false, false); // allowed
  assert.equal(h.switchCalls.length, 2);
  assert.equal(h.lastSwitch(), false);
});

test("force bypasses the dwell window", function () {
  const h = fresh();
  h.state.nowMs = 1000000;
  h.setRelay(true, false); // on
  h.state.nowMs += 1000; // well within dwell
  h.setRelay(false, true); // forced off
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

test("blind mode: 90 min of relay on-time marks the tank hot today", function () {
  const h = fresh();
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
