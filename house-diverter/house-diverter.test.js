const { test } = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./harness");

const T0 = 1794600000; // arbitrary unixtime

// Fresh instance: clock at `time` (UTC offset 0), pipe sensor present, EM ok.
function fresh(time, opts) {
  const h = load(opts);
  h.CONFIG.debug = false;
  h.setSys(time || "12:00", T0, 0);
  h.setPipe(40);
  h.setGrid(0);
  h.setHttp(h.CONFIG.flat.url, 200, JSON.stringify({ id: 1, running: true }));
  h.setHttp(h.CONFIG.g2.url, 200, JSON.stringify({ was_on: false }));
  return h;
}

// Hot tank, no sensor-driven corrections in the way.
function hot(h) {
  h.state.tEst = 60;
  h.setPipe(30);
}

function near(a, b, tol, msg) {
  assert.ok(Math.abs(a - b) <= tol, (msg || "") + " expected " + b + " ± " + tol + ", got " + a);
}

// ===========================================================================
//  Pure helpers
// ===========================================================================

test("curveLookup interpolates and clamps at both ends", function () {
  const h = fresh();
  const c = [[0, 30], [50, 60], [100, 80]];
  assert.equal(h.curveLookup(c, -5), 30);
  assert.equal(h.curveLookup(c, 0), 30);
  assert.equal(h.curveLookup(c, 25), 45);
  assert.equal(h.curveLookup(c, 75), 70);
  assert.equal(h.curveLookup(c, 100), 80);
  assert.equal(h.curveLookup(c, 120), 80);
});

test("inWindow handles normal and midnight-wrapping windows", function () {
  const h = fresh();
  assert.equal(h.inWindow(239, 240, 1380), false);
  assert.equal(h.inWindow(240, 240, 1380), true);
  assert.equal(h.inWindow(1379, 240, 1380), true);
  assert.equal(h.inWindow(1380, 240, 1380), false);
  assert.equal(h.inWindow(1430, 1380, 240), true);
  assert.equal(h.inWindow(100, 1380, 240), true);
  assert.equal(h.inWindow(600, 1380, 240), false);
});

test("tempDemand: P with loss feed-forward around the 55 °C day setpoint", function () {
  const h = fresh("12:00");
  h.readClock();
  const u0 = h.u0(55);
  near(u0, 70 / 1880 * 100, 0.01); // 2 W/K x 35 K / 1.88 kW
  near(h.tempDemand(55, true), u0, 1e-9, "outputs exactly the loss at SP");
  assert.equal(h.tempDemand(55 + 2 * u0 / 100 + 0.01, true), 0, "0 % just above SP");
  near(h.tempDemand(54, true), u0 + 50, 1e-9);
  assert.equal(h.tempDemand(53, true), 100);
  assert.equal(h.tempDemand(40, false), 0);
  assert.equal(h.tempDemand(null, true), 0);
});

test("setpoint schedule: 50 °C 04:00-10:00 and 20:00-22:00, 55 °C 10:00-20:00", function () {
  const h = fresh();
  const at = function (t) { h.setSys(t, T0, 0); h.readClock(); return h.setpoint(); };
  assert.equal(at("04:00"), 50);
  assert.equal(at("09:59"), 50);
  assert.equal(at("10:00"), 55);
  assert.equal(at("19:59"), 55);
  assert.equal(at("20:00"), 50);
  assert.equal(at("21:59"), 50);
  h.clearSys();
  h.readClock();
  assert.equal(h.setpoint(), 55, "unknown clock -> highest setpoint");
});

test("static loss model: UA x (T - ambient)", function () {
  const h = fresh();
  near(h.lossKw(55), 0.070, 1e-9);
  near(h.lossKw(50), 0.060, 1e-9);
  assert.equal(h.lossKw(10), 0, "never negative");
});

test("diversion leads while exporting with a hot tank", function () {
  const h = fresh("12:00");
  hot(h);
  h.setGrid(-1500);
  h.run(5);
  assert.equal(h.state.src, "divert");
  assert.equal(h.state.uTemp, 0);
  assert.ok(h.state.u > 0);
});

test("temperature band leads when the tank is cold and nothing is exported", function () {
  const h = fresh("12:00");
  h.state.tEst = 50;
  h.setPipe(30);
  h.setGrid(500);
  h.run(3);
  assert.equal(h.state.src, "temp");
  assert.equal(h.state.u, 100);
});

test("while temp leads, the endpoint reports the applied kW (for the EM's tracking)", function () {
  const h = fresh("12:00");
  h.state.tEst = 54; // uTemp = u0 + 50
  h.setPipe(30);
  h.CONFIG.tank.litres = 1e9;
  h.setDiv(0.2);
  h.run(3);
  assert.equal(h.state.src, "temp");
  const r = h.sendDiv(0.2);
  near(r.applied, h.state.u / 100 * 1.88, 0.001);
  assert.equal(r.max, 1.88);
});

test("no windup: after a sunny spell, import pulls the output down fast", function () {
  const h = fresh("12:00");
  hot(h);
  h.setGrid(-3000);
  h.run(60);
  assert.equal(h.state.u, 100);
  h.setGrid(1500); // sun gone, importing
  h.run(12); // < 25 s back to zero
  assert.equal(h.state.u, 0);
});

test("temperature band is off outside 04:00-22:00 and on when the clock is unknown", function () {
  let h = fresh("22:00");
  h.state.tEst = 50;
  h.setPipe(30);
  h.setGrid(500);
  h.run(1);
  assert.equal(h.state.uTemp, 0);

  h = fresh("03:59");
  h.state.tEst = 50;
  h.setPipe(30);
  h.run(1);
  assert.equal(h.state.uTemp, 0);

  h = fresh("04:00");
  h.state.tEst = 45; // below the 50 °C morning setpoint
  h.setPipe(30);
  h.run(1);
  assert.equal(h.state.uTemp, 100);

  h = fresh("02:00");
  h.clearSys();
  h.state.tEst = 50;
  h.setPipe(30);
  h.run(1);
  assert.equal(h.state.uTemp, 100, "no clock -> window treated as open");
});

// ===========================================================================
//  Tank estimate
// ===========================================================================

test("tank model: 1 h at full power on 150 L adds g1Kw*3600/(150*4.186) °C", function () {
  const h = fresh();
  h.CONFIG.tank.uaWK = 0;
  h.state.tEst = 40;
  h.state.u = 100;
  h.state.tPipe = null;
  for (let i = 0; i < 1800; i++) h.updateTank(2);
  near(h.state.tEst, 40 + h.CONFIG.g1Kw * 3600 / (150 * 4.186), 0.05);
});

test("tank model: 1 h of standby at 55 °C loses ~0.4 °C (70 W)", function () {
  const h = fresh();
  h.state.tEst = 55;
  h.state.u = 0;
  h.state.tPipe = null;
  for (let i = 0; i < 1800; i++) h.updateTank(2);
  near(55 - h.state.tEst, h.lossCph(55), 0.01);
});

test("tank model never exceeds the thermostat cut-out", function () {
  const h = fresh();
  const cap = h.CONFIG.tank.thermostatC;
  h.state.tEst = cap - 0.1;
  h.state.u = 100;
  h.state.tPipe = null;
  for (let i = 0; i < 100; i++) h.updateTank(2);
  assert.equal(h.state.tEst, cap);
});

test("a long draw corrects the estimate down to the pipe peak", function () {
  const h = fresh();
  h.state.u = 0;
  h.state.tEst = 60;
  h.state.tPipe = 25;
  h.updateTank(2); // sets the reference
  const seq = [30, 40, 46, 48, 49, 49.5, 49.5, 49.5, 49.5, 49.5, 49.5, 49.5,
    49.5, 49.5, 49.5, 49.5, 49.5, 49.5, 49.5, 49.5, 49.5, 49.5, 49.5, 49.5, 49.5, 49.0];
  for (const p of seq) {
    h.state.nowMs += 2000;
    h.state.tPipe = p;
    h.updateTank(2);
  }
  assert.equal(h.state.inDraw, false);
  near(h.state.tEst, 49.5, 0.01);
});

test("a short draw may only raise the estimate", function () {
  const h = fresh();
  h.state.u = 0;
  h.state.tEst = 60;
  h.state.tPipe = 25;
  h.updateTank(2);
  for (const p of [35, 42, 41]) { // brief splash: peak 42, then cooling
    h.state.nowMs += 2000;
    h.state.tPipe = p;
    h.updateTank(2);
  }
  assert.ok(h.state.tEst > 59.9, "not dragged down by a short draw");
});

test("pipe hotter than the estimate raises it", function () {
  const h = fresh();
  h.state.u = 0;
  h.state.tEst = 45;
  h.state.tPipe = 52;
  h.updateTank(2);
  assert.equal(h.state.tEst, 52);
});

test("missing sensor: the estimate keeps running on the model", function () {
  const h = fresh();
  h.setPipe(null);
  h.state.tEst = 50;
  h.setGrid(500);
  h.run(30);
  assert.equal(h.state.tPipe, null);
  assert.ok(h.state.tEst > 50, "heating raised the modelled temperature");
});

// ===========================================================================
//  Boot & persistence
// ===========================================================================

test("boot without KVS starts just below the full-demand point", function () {
  const h = fresh();
  assert.equal(h.state.tEst, 52.5);
  assert.equal(h.state.kvsLoaded, true);
});

test("boot with KVS and a clock ages the stored estimate by elapsed time", function () {
  const h = load({ kvs: { hdiv: JSON.stringify({ d: 5, t: 60, ts: T0 - 5 * 3600, e: 1, g: 2 }) } });
  h.setSys("12:00", T0, 0);
  h.onKvsLoad({ value: h.kvs.hdiv }, 0, "");
  near(h.state.tEst, 60 - h.lossCph(60) * 5, 0.01);
  assert.equal(h.state.accDay, 5);
  assert.equal(h.state.g1Kwh, 1);
});

test("boot with KVS but no clock is conservative", function () {
  const h = load({ kvs: { hdiv: JSON.stringify({ d: 5, t: 60, ts: T0, e: 1, g: 2 }) } });
  assert.equal(h.state.tEst, 52.5); // min(stored 60, boot estimate)
});

test("boot before NTP: stored estimate is re-aged once the clock syncs", function () {
  const h = load({ kvs: { hdiv: JSON.stringify({ d: 5, t: 57.4, ts: T0 - 600, e: 1, g: 0 }) } });
  h.CONFIG.debug = false;
  assert.equal(h.state.tEst, 52.5, "conservative until the clock is known");
  h.run(3); // still no clock
  h.setSys("19:30", T0, 0);
  h.run(1);
  assert.ok(h.state.tEst > 57.2 && h.state.tEst < 57.5, "re-aged: " + h.state.tEst);
  assert.equal(h.state.kvsPendT, null);
});

test("boot before NTP never overwrites the stored estimate", function () {
  const stored = JSON.stringify({ d: 5, t: 57.4, ts: T0 - 600, e: 1, g: 0 });
  const h = load({ kvs: { hdiv: stored } });
  h.CONFIG.debug = false;
  h.run(20); // no clock yet
  assert.equal(h.kvs.hdiv, stored, "untouched while the clock is unknown");
  assert.equal(h.callsOf("KVS.Set").length, 0);
});

test("boot before NTP: a clock that never comes keeps the conservative estimate", function () {
  const h = load({ kvs: { hdiv: JSON.stringify({ d: 5, t: 60, ts: T0 - 600, e: 1, g: 0 }) } });
  h.CONFIG.debug = false;
  h.run(301); // > 10 min without a clock
  h.setSys("19:30", T0, 0);
  h.run(1);
  assert.ok(h.state.tEst < 60, "not re-aged after giving up");
});

test("corrupt KVS value falls back to defaults", function () {
  const h = load({ kvs: { hdiv: "{not json" } });
  assert.equal(h.state.tEst, 52.5);
  assert.equal(h.state.kvsLoaded, true);
});

test("KVS.Get that never answers does not block the loop", function () {
  const h = load();
  h.CONFIG.debug = false;
  h.state.kvsLoaded = false; // pretend the reply never came
  h.setSys("12:00", T0, 0);
  h.run(15);
  assert.equal(h.state.kvsLoaded, true);
});

test("persisted value stays well under the 253-char KVS limit", function () {
  const h = fresh();
  h.state.accDay = 20000;
  h.state.tEst = 64.987;
  h.state.unixtime = 1794669537;
  h.state.g1Kwh = 12.3456;
  h.state.g2Min = 123.456;
  assert.ok(h.kvsValue().length < 200);
});

test("daily reset clears accumulators and forces a save", function () {
  const h = fresh("12:00");
  h.state.accDay = 1;
  h.state.g1Kwh = 5;
  h.state.g2Min = 50;
  h.run(1);
  assert.equal(h.state.accDay, h.state.localDay);
  assert.ok(h.state.g1Kwh < 0.01);
  assert.ok(h.callsOf("KVS.Set").length >= 1);
});

test("KVS writes are rate-limited", function () {
  const h = fresh("12:00");
  h.run(1); // daily reset save
  const n = h.callsOf("KVS.Set").length;
  h.setGrid(500);
  h.run(400); // ~13 min of heating
  assert.equal(h.callsOf("KVS.Set").length, n);
  h.run(60); // past 15 min
  assert.equal(h.callsOf("KVS.Set").length, n + 1);
});

// ===========================================================================
//  Daily guarantees
// ===========================================================================

test("G1 guarantee forces 100 % after 15:00 when today's heat is short", function () {
  const h = fresh("15:00");
  hot(h);
  h.setGrid(1000);
  h.run(1);
  assert.equal(h.state.g1Guar, true);
  assert.equal(h.state.u, 100);
  assert.equal(h.state.src, "g1guar");
});

test("G1 guarantee ends once the energy is met, and is off at 22:00 / without clock", function () {
  let h = fresh("15:00");
  hot(h);
  h.run(1);
  h.state.g1Kwh = 3.0;
  h.run(1);
  assert.equal(h.state.g1Guar, false);

  h = fresh("22:00");
  hot(h);
  h.run(1);
  assert.equal(h.state.g1Guar, false);

  h = fresh("16:00");
  h.clearSys();
  hot(h);
  h.run(1);
  assert.equal(h.state.g1Guar, false);
});

test("G2 catch-up needs geyser 1 hot, and only forces 100 % once G2 is confirmed on", function () {
  const h = fresh("15:30");
  h.CONFIG.g2.enabled = true;
  hot(h);
  h.run(1);
  h.state.g1Kwh = 5; // geyser 1 satisfied
  h.setHttpErr(h.CONFIG.g2.url); // contactor unreachable
  h.setGrid(800);
  h.run(3);
  assert.equal(h.state.g2Catch, true);
  assert.equal(h.state.g2On, false);
  assert.notEqual(h.state.src, "g2catch", "no forced grid heat without G2");
  h.setHttp(h.CONFIG.g2.url, 200, "{}");
  h.state.g2SentMs = -1e9; // let the re-assert go out
  h.run(2);
  assert.equal(h.state.g2On, true);
  assert.equal(h.state.src, "g2catch");
  assert.equal(h.state.u, 100);
});

test("G2 catch-up stops when its minutes are met", function () {
  const h = fresh("15:30");
  h.CONFIG.g2.enabled = true;
  hot(h);
  h.run(1);
  h.state.g1Kwh = 5;
  h.state.g2Min = 90;
  h.run(1);
  assert.equal(h.state.g2Catch, false);
});

// ===========================================================================
//  Geyser 2 contactor
// ===========================================================================

function sunny(h) {
  h.CONFIG.g2.enabled = true;
  hot(h);
  h.state.g1Kwh = 5; // no guarantees in the way
  h.setGrid(-3000);
}

test("G2 switches in after sustained saturation, with toggle_after", function () {
  const h = fresh("11:00");
  sunny(h);
  h.run(20);
  assert.equal(h.state.g2On, false, "not before 60 s at >= 95 %");
  h.run(30);
  assert.equal(h.state.g2On, true);
  const url = h.lastCall("HTTP.GET") && h.callsOf("HTTP.GET")
    .map((c) => c.params.url).filter((u) => u.indexOf("on=true") !== -1).pop();
  assert.ok(url.indexOf("toggle_after=300") !== -1);
});

test("switching geyser 2 changes connected kW: the same kW command halves u", function () {
  const h = fresh("11:00");
  hot(h);
  h.state.g1Kwh = 5;
  h.setDiv(1.0);
  h.run(2);
  near(h.state.uDiv, 1.0 / 1.88 * 100, 0.01);
  h.state.g2OkMs = h.state.nowMs + 1e9; // confirmed, don't let it expire mid-test
  h.setG2State(true);
  h.run(1);
  near(h.state.uDiv, 1.0 / 3.76 * 100, 0.01);
  near(h.appliedKw(), 1.0, 0.01, "same kW applied either way");
});

test("G2 drops after sustained low demand", function () {
  const h = fresh("11:00");
  sunny(h);
  h.run(50);
  assert.equal(h.state.g2On, true);
  h.setGrid(1000); // surplus gone
  h.run(40);
  assert.equal(h.state.g2On, false);
});

test("G2 drops immediately when the temperature band leads", function () {
  const h = fresh("11:00");
  sunny(h);
  h.run(50);
  assert.equal(h.state.g2On, true);
  h.state.tEst = 52; // geyser 1 suddenly cold (big draw)
  h.setPipe(30);
  h.setGrid(1000);
  h.run(2);
  assert.equal(h.state.g2On, false);
});

test("min-off dwell blocks re-closing the contactor", function () {
  const h = fresh("11:00");
  sunny(h);
  h.run(50);
  h.setGrid(1000);
  h.run(40);
  assert.equal(h.state.g2On, false);
  h.setGrid(-3000);
  h.run(60); // 2 min: saturated again, but < 5 min off
  assert.equal(h.state.g2On, false);
  h.run(120);
  assert.equal(h.state.g2On, true);
});

test("G2 is re-asserted every 60 s and expires without confirmation", function () {
  const h = fresh("11:00");
  sunny(h);
  h.run(50);
  assert.equal(h.state.g2On, true);
  const n = h.callsOf("HTTP.GET").filter((c) => c.params.url.indexOf(h.CONFIG.g2.url) === 0).length;
  h.run(31);
  const m = h.callsOf("HTTP.GET").filter((c) => c.params.url.indexOf(h.CONFIG.g2.url) === 0).length;
  assert.ok(m > n, "re-asserted");
  h.setHttpErr(h.CONFIG.g2.url);
  h.run(160); // > toggle_after
  assert.equal(h.state.g2On, false);
});

test("disabled G2 sends nothing", function () {
  const h = fresh("11:00");
  sunny(h);
  h.CONFIG.g2.enabled = false;
  h.run(100);
  assert.equal(h.callsOf("HTTP.GET").filter((c) => c.params.url.indexOf(h.CONFIG.g2.url) === 0).length, 0);
});

// ===========================================================================
//  Output
// ===========================================================================

test("first Light.Set always goes out, with toggle_after while on", function () {
  const h = fresh("12:00");
  h.state.tEst = 50;
  h.setPipe(30);
  h.run(1);
  const p = h.lastCall("Light.Set");
  assert.equal(p.on, true);
  const c = h.CONFIG.out.curve;
  assert.equal(p.brightness, c[c.length - 1][1], "full demand -> curve's full-on brightness");
  assert.equal(p.toggle_after, h.CONFIG.out.toggleAfterS);
});

test("light hysteresis at the cut-off", function () {
  const h = fresh();
  h.state.u = 2;
  h.writeOutput();
  assert.equal(h.state.outOn, false);
  h.state.u = 3;
  h.writeOutput();
  assert.equal(h.state.outOn, true);
  h.state.u = 1.5;
  h.writeOutput();
  assert.equal(h.state.outOn, true);
  h.state.u = 0.5;
  h.writeOutput();
  assert.equal(h.state.outOn, false);
});

test("output goes through the curve; small changes are suppressed until re-assert", function () {
  const h = fresh();
  h.CONFIG.out.curve = [[0, 30], [100, 80]];
  h.CONFIG.out.wholeSteps = false;
  h.state.u = 50;
  h.writeOutput();
  assert.equal(h.lastCall("Light.Set").brightness, 55);
  const n = h.callsOf("Light.Set").length;
  h.state.u = 50.5; // 0.25 % brightness change
  h.writeOutput();
  assert.equal(h.callsOf("Light.Set").length, n);
  h.state.nowMs += 30000;
  h.writeOutput();
  assert.equal(h.callsOf("Light.Set").length, n + 1);
});

test("wholeSteps (default) rounds brightness", function () {
  const h = fresh();
  h.CONFIG.out.curve = [[0, 30], [100, 80]];
  assert.equal(h.CONFIG.out.wholeSteps, true);
  h.state.u = 51;
  h.writeOutput();
  assert.equal(h.lastCall("Light.Set").brightness, 56);
});

test("a failed Light.Set is resent on the next tick", function () {
  const h = fresh();
  h.state.u = 50;
  h.writeOutput();
  h.onLightSet(null, -1, "x");
  assert.equal(h.state.lastB, -1);
  const n = h.callsOf("Light.Set").length;
  h.writeOutput();
  assert.equal(h.callsOf("Light.Set").length, n + 1);
});

// ===========================================================================
//  Grid loss & recovery (no latching)
// ===========================================================================

test("stale grid ramps diversion down; temperature band still works", function () {
  const h = fresh("12:00");
  hot(h);
  h.setGrid(-3000);
  h.run(30);
  assert.equal(h.state.u, 100);
  h.setDiv(null);
  h.run(30);
  assert.equal(h.state.divFresh, false);
  assert.equal(h.state.uDiv, 0);
  h.state.tEst = 50;
  h.run(1);
  assert.equal(h.state.u, 100, "temperature band unaffected by grid loss");
});

test("everything recovers after a long outage of every remote device", function () {
  const h = fresh("11:00");
  sunny(h);
  h.setDiv(null);
  h.setHttpErr(h.CONFIG.g2.url);
  h.setHttpErr(h.CONFIG.flat.url);
  h.run(2000);
  assert.equal(h.state.divFresh, false);
  h.setGrid(-3000);
  h.setHttp(h.CONFIG.g2.url, 200, "{}");
  h.setHttp(h.CONFIG.flat.url, 200, JSON.stringify({ running: true }));
  h.run(200);
  assert.equal(h.state.divFresh, true);
  assert.equal(h.state.g2On, true);
  near(h.state.u, 3.0 / 3.76 * 100, 0.01, "3 kW wanted over both geysers");
  assert.equal(h.state.faultText, "OK");
});

test("cold boot with no clock, grid, or sensor still heats geyser 1", function () {
  const h = load();
  h.CONFIG.debug = false;
  h.run(20);
  assert.equal(h.state.u, 100);
  assert.equal(h.lastCall("Light.Set").on, true);
});

// ===========================================================================
//  Faults & virtual components
// ===========================================================================

test("a missing sensor is raised after 60 s and cleared when it returns", function () {
  const h = fresh("12:00");
  hot(h);
  h.setPipe(null);
  h.run(20);
  assert.equal(h.state.faultText, "OK", "debounced");
  h.run(15);
  assert.equal(h.state.faultText, "sensor");
  h.run(5);
  assert.ok(h.callsOf("Boolean.Set").some((c) => c.params.value === true));
  assert.ok(h.callsOf("Text.Set").some((c) => c.params.value === "sensor"));
  h.setPipe(40);
  h.run(5);
  assert.equal(h.state.faultText, "OK");
});

test("faults list EM-link, clock and flat-script problems", function () {
  const h = fresh("12:00");
  hot(h);
  h.clearSys();
  h.setDiv(null);
  h.setHttp(h.CONFIG.flat.url, 200, JSON.stringify({ running: false }));
  h.run(150);
  assert.equal(h.state.faultText, "em,clock,flat");
});

test("virtual-component publishing writes only on change", function () {
  const h = fresh("12:00");
  hot(h);
  h.run(20);
  const n = h.calls.filter((c) => /^(Boolean|Text|Enum|Number)\.Set$/.test(c.method)).length;
  h.run(20);
  const m = h.calls.filter((c) => /^(Boolean|Text|Enum|Number)\.Set$/.test(c.method)).length;
  assert.ok(m - n <= 2, "steady state publishes almost nothing (" + (m - n) + ")");
});

// ===========================================================================
//  Status endpoint, limits, wiring
// ===========================================================================

test("status endpoint reports diversion power only while diverting", function () {
  const h = fresh("12:00");
  hot(h);
  h.setGrid(-1000);
  h.run(30);
  let res = { send: function () { this.sent = true; } };
  h.endpoints.status({}, res);
  assert.equal(res.code, 200);
  assert.equal(res.sent, true);
  let body = JSON.parse(res.body);
  assert.equal(body.src, "divert");
  near(body.kw, h.state.u / 100 * h.CONFIG.g1Kw, 0.01); // u % of geyser 1's rating

  h.state.tEst = 50; // temp band leads: grid top-up is not claimable surplus
  h.setGrid(1000);
  h.run(2);
  res = { send: function () {} };
  h.endpoints.status({}, res);
  body = JSON.parse(res.body);
  assert.equal(body.src, "temp");
  assert.equal(body.kw, 0);
});

test("never more than 3 RPC calls in flight (Shelly limit is 5)", function () {
  const h = fresh("11:00");
  sunny(h);
  h.defer(true);
  for (let i = 0; i < 600; i++) {
    h.step();
    if (i % 3 === 0) h.flush(); // slow devices: replies arrive late
  }
  h.flush();
  assert.ok(h.maxInFlight() <= 3, "max in flight " + h.maxInFlight());
});

test("start() sets exactly one repeating timer and registers the endpoint", function () {
  const h = fresh();
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].repeat, true);
  assert.equal(typeof h.endpoints.status, "function");
});

test("steady state settles exactly at the setpoint (55 °C day, 50 °C morning)", function () {
  for (const c of [["12:00", 55], ["06:00", 50]]) {
    const h = fresh(c[0]);
    h.setPipe(null); // model only
    h.state.tEst = 45;
    h.setGrid(300); // no surplus: temperature controller alone
    h.run(3 * 1800); // 3 h
    near(h.state.tEst, c[1], 0.05, "settled at " + h.state.tEst);
  }
});

test("hard maximum stops all heating, even with surplus, and resumes below max - 2", function () {
  const h = fresh("12:00");
  h.state.g1Kwh = 5;
  h.setPipe(30);
  h.state.tEst = 64;
  h.setGrid(-3000);
  h.run(20);
  assert.equal(h.state.src, "divert");
  h.state.tEst = 65;
  h.run(2);
  assert.equal(h.state.hot, true);
  assert.equal(h.state.u, 0);
  assert.equal(h.state.src, "hot");
  assert.equal(h.lastCall("Light.Set").on, false);
  h.state.tEst = 63.5; // inside the hysteresis
  h.run(2);
  assert.equal(h.state.hot, true);
  h.state.tEst = 62.9;
  h.run(3);
  assert.equal(h.state.hot, false);
  assert.ok(h.state.u > 0);
});

test("hard maximum overrides the G1 guarantee, G2 catch-up and pasteurisation", function () {
  const h = fresh("16:00");
  h.CONFIG.g2.enabled = true;
  h.setPipe(30);
  h.state.tEst = 66;
  h.state.g1Kwh = 0;      // guarantee would fire
  h.state.pastTs = 1;     // pasteurisation overdue
  h.setGrid(500);
  h.run(3);
  assert.equal(h.state.u, 0);
  assert.equal(h.state.src, "hot");
  assert.equal(h.decideG2(), false);
});

test("an estimate well above the maximum raises an overtemp fault", function () {
  const h = fresh("12:00");
  h.setPipe(69); // e.g. pipe reading during a draw drags the estimate up
  h.run(35);
  assert.ok(h.state.faultText.indexOf("overtemp") !== -1, h.state.faultText);
});

test("pasteurisation heats to 60 °C when none in 7 days, in the afternoon window only", function () {
  let h = fresh("14:00");
  h.setPipe(30);
  h.state.tEst = 58;
  h.state.g1Kwh = 5;
  h.state.pastTs = T0 - 8 * 86400;
  h.setGrid(300);
  h.run(2);
  assert.equal(h.state.src, "past");
  assert.equal(h.state.u, 100);
  h.state.tEst = 60.1;
  h.run(2);
  assert.equal(h.state.pastActive, false);
  assert.equal(h.state.pastTs, T0);
  assert.notEqual(h.state.src, "past");

  h = fresh("10:00");
  h.setPipe(30);
  h.state.tEst = 58;
  h.state.pastTs = T0 - 8 * 86400;
  h.run(2);
  assert.equal(h.state.pastActive, false, "not before 13:00");
});

test("pasteurisation history: unknown starts now; reaching 60 °C resets it; persisted", function () {
  const h = fresh("14:00");
  h.setPipe(30);
  h.state.tEst = 58;
  h.run(1);
  assert.equal(h.state.pastTs, T0, "unknown history -> clock starts now");
  assert.equal(h.state.pastActive, false);
  assert.ok(JSON.parse(h.kvsValue()).p === T0);
  const h2 = load({ kvs: { hdiv: h.kvsValue() } });
  assert.equal(h2.state.pastTs, T0);
});

test("G1 guarantee stands down when the pipe itself reads hot", function () {
  const h = fresh("16:00");
  h.state.tEst = 60;
  h.setPipe(58); // measured >= the setpoint
  h.setGrid(500);
  h.run(2);
  assert.equal(h.state.g1Guar, false);
  h.setPipe(40); // pipe cool: the energy backstop applies
  h.run(2);
  assert.equal(h.state.g1Guar, true);
});

test("after a power cut, no heat burst while waiting up to 60 s for the clock", function () {
  const h = load({ kvs: { hdiv: JSON.stringify({ d: 5, t: 64, ts: T0 - 1800, e: 3, g: 0 }) } });
  h.CONFIG.debug = false;
  h.setPipe(61);
  h.run(3); // no clock yet; stored estimate pending re-age
  assert.equal(h.state.uTemp, 0, "temperature demand waits for the clock");
  h.setSys("20:41", T0, 0);
  h.run(1);
  assert.ok(h.state.tEst > 63, "re-aged");
  assert.equal(h.state.u, 0);
});

test("if the clock never comes, the conservative boot heating starts after 60 s", function () {
  const h = load({ kvs: { hdiv: JSON.stringify({ d: 5, t: 64, ts: T0 - 1800, e: 3, g: 0 }) } });
  h.CONFIG.debug = false;
  h.setPipe(40);
  h.run(31); // 62 s, still no clock
  assert.equal(h.state.uTemp, 100);
});

test("minimum temperature is kept until 21:59 and released at 22:00", function () {
  let h = fresh("21:59");
  h.setPipe(30);
  h.state.tEst = 45; // below the 50 °C evening setpoint
  h.setGrid(300);
  h.run(1);
  assert.equal(h.state.uTemp, 100);
  h = fresh("22:00");
  h.setPipe(30);
  h.state.tEst = 45;
  h.run(1);
  assert.equal(h.state.uTemp, 0);
});

test("a command the light silently ignores is detected, resent, and faulted", function () {
  const h = fresh("12:00", { ignoreFraction: true });
  h.CONFIG.out.wholeSteps = false; // reproduce the 2026-11-15 failure
  h.state.tEst = 54.8; // uTemp ~14 % -> fractional brightness
  h.setPipe(30);
  h.setGrid(300);
  h.CONFIG.tank.litres = 1e9; // hold the estimate still
  h.CONFIG.tank.uaWK = 0;
  h.setStatus("light:0", { output: true, brightness: 80 }); // stuck at full
  h.run(40);
  assert.equal(h.state.lightBad, true);
  assert.ok(h.state.faultText.indexOf("light") !== -1, h.state.faultText);
});

test("with wholeSteps the light follows the command (no mismatch)", function () {
  const h = fresh("12:00", { ignoreFraction: true });
  h.state.tEst = 54.8;
  h.setPipe(30);
  h.setGrid(300);
  h.CONFIG.tank.litres = 1e9;
  h.CONFIG.tank.uaWK = 0;
  h.setStatus("light:0", { output: true, brightness: 80 });
  h.run(40);
  assert.equal(h.state.lightBad, false);
  assert.equal(h.state.faultText, "OK");
  const b = h.lastCall("Light.Set").brightness;
  assert.equal(b, Math.round(b));
});

test("div endpoint: parses kw, ignores junk, reports applied and max", function () {
  const h = fresh("12:00");
  hot(h);
  let r = h.sendDiv(1.5);
  assert.equal(h.state.divKw, 1.5);
  assert.equal(h.state.divFresh, true);
  assert.equal(r.max, 1.88);
  h.sendDiv(-2);
  assert.equal(h.state.divKw, 0, "negative clamps to 0");
  const res = { send: function () {} };
  h.onDiv({ query: "kw=abc" }, res);
  assert.equal(h.state.divKw, 0, "junk ignored");
  h.onDiv({}, res);
  assert.equal(res.code, 200);
});

test("a silent EM: diversion goes to 0 after 10 s and raises the em fault after 60 s", function () {
  const h = fresh("12:00");
  hot(h);
  h.state.g1Kwh = 5;
  h.setDiv(1.0);
  h.run(5);
  assert.ok(h.state.u > 0);
  h.setDiv(null);
  h.run(6); // 12 s
  assert.equal(h.state.divFresh, false);
  assert.equal(h.state.u, 0);
  h.run(30);
  assert.ok(h.state.faultText.indexOf("em") !== -1, h.state.faultText);
});
