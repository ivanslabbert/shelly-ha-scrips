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
  h.setHttp(h.CONFIG.g2.url, 200, JSON.stringify({ output: false, force: false }));
  h.CONFIG.tank.uaWK = 2; // the numbers below use a nominal 2 W/K
  h.CONFIG.tank.sensorIsTank = false; // most tests drive the model estimate
  h.CONFIG.g1Kw = 1.88; // the numbers below were written for the old 2 kW elements
  h.CONFIG.g2Kw = 1.88;
  h.setStatus("temperature:101", { id: 101, tC: 30 }); // geyser 2 sensor present
  h.state.g2Ms = 0; // geyser 2 relay "just read" (off): no boot current cap
  return h;
}

// Hot tank, no sensor-driven corrections in the way.
function hot(h) {
  h.state.tEst = 60;
  h.setPipe(30);
}

// Plenty of surplus, hot tank, no guarantees in the way.
function sunny(h) {
  hot(h);
  h.state.g1Kwh = 5;
  h.setDiv(5);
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

test("g1_min schedule: 10 °C 22:00-04:00, 50 °C 04:00-12:00 and 20:00-22:00, 55 °C 12:00-20:00", function () {
  const h = fresh();
  const at = function (t) { h.setSys(t, T0, 0); h.readClock(); return h.setpoint(); };
  assert.equal(at("00:00"), 10);
  assert.equal(at("03:59"), 10);
  assert.equal(at("04:00"), 50);
  assert.equal(at("10:00"), 50);
  assert.equal(at("11:59"), 50);
  assert.equal(at("12:00"), 55);
  assert.equal(at("19:59"), 55);
  assert.equal(at("20:00"), 50);
  assert.equal(at("21:59"), 50);
  assert.equal(at("22:00"), 10);
  assert.equal(at("23:59"), 10);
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

test("a diversion command is applied on arrival, not on the next tick", function () {
  const h = fresh("12:00");
  hot(h);
  h.setDiv(0.2);
  h.run(3);
  const n = h.callsOf("Light.Set").length;
  const before = h.lastCall("Light.Set").brightness;
  const r = h.sendDiv(1.0); // between ticks
  assert.equal(h.callsOf("Light.Set").length, n + 1, "Light.Set sent from the div handler");
  assert.ok(h.lastCall("Light.Set").brightness > before);
  near(r.applied, 1.0, 0.001, "the reply describes the command just applied");
  assert.ok(h.lastCall("Light.Set").transition_duration >= 0.5, "firmware rejects transitions < 0.5 s");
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

test("night (22:00-04:00): only the 10 °C minimum; the highest setpoint when the clock is unknown", function () {
  let h = fresh("22:00");
  h.state.tEst = 50;
  h.setPipe(30);
  h.setGrid(500);
  h.run(1);
  assert.equal(h.state.uTemp, 0);
  assert.equal(h.state.need, false);

  h = fresh("03:59");
  h.state.tEst = 50;
  h.setPipe(30);
  h.run(1);
  assert.equal(h.state.uTemp, 0);

  h = fresh("02:00");
  h.state.tEst = 7; // below the 10 °C night minimum
  h.setPipe(7);
  h.run(1);
  assert.equal(h.state.uTemp, 100);
  assert.equal(h.state.need, true);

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
  near(h.state.tEst, 57.4 - h.lossCph(57.4) / 6, 0.02, "re-aged");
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
  h.CONFIG.guar.g1MinKwh = 3.0; // off by default since 2026-12-25
  hot(h);
  h.setGrid(1000);
  h.run(1);
  assert.equal(h.state.g1Guar, true);
  assert.equal(h.state.u, 100);
  assert.equal(h.state.src, "g1guar");
});

test("G1 guarantee ends once the energy is met, and is off at 22:00 / without clock", function () {
  let h = fresh("15:00");
  h.CONFIG.guar.g1MinKwh = 3.0;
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

test("switching geyser 2 changes connected kW: the same kW command halves u", function () {
  const h = fresh("11:00");
  hot(h);
  h.state.g1Kwh = 5;
  h.setDiv(1.0);
  h.run(2);
  near(h.state.uDiv, 1.0 / 1.88 * 100, 0.01);
  h.CONFIG.g2.enabled = true;
  h.setHttp(h.CONFIG.g2.url, 200, JSON.stringify({ id: 0, output: true }));
  h.run(3); // the relay poll sees geyser 2 connected
  near(h.state.uDiv, 1.0 / 3.76 * 100, 0.01);
  near(h.appliedKw(), 1.0, 0.01, "same kW applied either way");
});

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

test("light on at 1 % (brightness 25, the cut-off), off only when nothing is wanted", function () {
  const h = fresh();
  h.state.u = 0.9;
  h.writeOutput();
  assert.equal(h.state.outOn, false);
  h.state.u = 1;
  h.writeOutput();
  assert.equal(h.state.outOn, true);
  assert.equal(h.lastCall("Light.Set").brightness, 25);
  h.state.u = 0.2;
  h.writeOutput();
  assert.equal(h.state.outOn, true, "still on, below the cut-off (brightness 24: no power)");
  assert.equal(h.lastCall("Light.Set").brightness, 24);
  h.state.u = 0;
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
  h.CONFIG.g2.enabled = true;
  h.setDiv(null);
  h.setHttpErr(h.CONFIG.g2.url);
  h.setHttpErr(h.CONFIG.flat.url);
  h.run(2000);
  assert.equal(h.state.divFresh, false);
  assert.equal(h.state.g2On, false);
  h.setDiv(3.0);
  h.setHttp(h.CONFIG.g2.url, 200, JSON.stringify({ id: 0, output: true }));
  h.setHttp(h.CONFIG.flat.url, 200, JSON.stringify({ running: true }));
  h.run(200);
  assert.equal(h.state.divFresh, true);
  assert.equal(h.state.g2On, true);
  // both connected (never done by .24): the 18 A cap limits the output
  near(h.state.u, h.state.cap, 0.01, "capped while both are connected");
  assert.ok(h.state.cap < 45 && h.state.cap > 35, "cap " + h.state.cap);
  assert.equal(h.state.faultText, "OK");
});
test("cold boot with no clock, grid, or sensor still heats geyser 1", function () {
  const h = load();
  h.CONFIG.debug = false;
  h.run(20);
  assert.ok(h.state.u > 35 && h.state.u < 45, "geyser 2 unknown: capped for 18 A, " + h.state.u);
  h.run(60); // > 150 s: geyser 2's relay has certainly dropped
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

test("hard maximum overrides the G1 guarantee and pasteurisation", function () {
  const h = fresh("16:00");
  h.setPipe(30);
  h.state.tEst = 66;
  h.state.g1Kwh = 0;      // guarantee would fire
  h.state.pastTs = 1;     // pasteurisation overdue
  h.setGrid(500);
  h.run(3);
  assert.equal(h.state.u, 0);
  assert.equal(h.state.src, "hot");
  assert.equal(h.statusObj().src, "hot", "geyser 2's controller sees it and disconnects");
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
  h.CONFIG.guar.g1MinKwh = 3.0; // off by default since 2026-12-25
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
  h.CONFIG.tank.sensorIsTank = false;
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

test("50 °C minimum is kept until 21:59 and drops to 10 °C at 22:00", function () {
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

test("geyser 2 relay poll: follows the relay, stale -> off, fault when unreachable", function () {
  const h = fresh("11:00");
  hot(h);
  h.CONFIG.g2.enabled = true;
  h.setHttp(h.CONFIG.g2.url, 200, JSON.stringify({ id: 0, output: true }));
  h.run(3);
  assert.equal(h.state.g2On, true);
  assert.equal(h.connectedKw(), 3.76);
  h.setHttpErr(h.CONFIG.g2.url);
  h.run(10); // > 15 s without a good reading
  assert.equal(h.state.g2On, false, "unknown -> assume off");
  h.run(30);
  assert.ok(h.state.faultText.indexOf("g2") !== -1, h.state.faultText);
});

test("geyser 2 disabled: no relay polls, connected kW is geyser 1 only", function () {
  const h = fresh("11:00");
  h.CONFIG.g2.enabled = false;
  hot(h);
  h.run(10);
  assert.equal(h.callsOf("HTTP.GET").filter((c) => c.params.url.indexOf(h.CONFIG.g2.url) === 0).length, 0);
  assert.equal(h.connectedKw(), 1.88);
});

test("status endpoint carries what geyser 2's controller needs", function () {
  const h = fresh("12:00");
  hot(h);
  h.setDiv(1.0);
  h.run(3);
  const b = h.statusObj();
  assert.equal(b.sp, 55);
  assert.equal(b.em, true);
  assert.equal(b.src, "divert");
  assert.equal(typeof b.tEst, "number");
});

// ===========================================================================
//  Geyser 1 contactor (.25) and staging hooks
// ===========================================================================

function g2Status(h, output, force) {
  h.setHttp(h.CONFIG.g2.url, 200, JSON.stringify({ output: output, force: force }));
}
function g1Status(h, output) {
  h.setHttp(h.CONFIG.g1.url, 200, JSON.stringify({ id: 0, output: output }));
}

test("both contactors are polled, one per tick", function () {
  const h = fresh("12:00");
  h.run(4);
  const urls = h.callsOf("HTTP.GET").map((c) => c.params.url);
  assert.equal(urls.filter((u) => u === h.CONFIG.g1.url).length, 2);
  assert.equal(urls.filter((u) => u === h.CONFIG.g2.url).length, 2);
});

test("geyser 1 disconnected: no heat in the estimate, temp modes and max don't drive", function () {
  const h = fresh("12:00");
  h.state.tEst = 45; // well below SP: temp would lead
  h.setPipe(30);
  g1Status(h, false);
  g2Status(h, true, false);
  h.setDiv(0);
  h.run(3);
  assert.equal(h.state.g1On, false);
  assert.equal(h.connectedKw(), 1.88);
  assert.equal(h.state.u, 0, "temperature demand cannot go to geyser 2");
  assert.equal(h.statusObj().need, true, "the brain is told geyser 1 wants heat");
  const t = h.state.tEst;
  h.state.u = 100;
  h.updateTank(2);
  assert.ok(h.state.tEst <= t, "no heat counted for a disconnected geyser 1");

  h.state.tEst = 66; // above the max, geyser 2 alone may still take solar
  h.setDiv(1.0);
  h.run(2);
  assert.equal(h.state.src, "divert");
  near(h.state.u, 1.0 / 1.88 * 100, 0.1);
});

test("forced geyser 2 pasteurisation: 100 % only while geyser 1 is off", function () {
  const h = fresh("14:00");
  hot(h);
  h.setDiv(0);
  g1Status(h, false);
  g2Status(h, true, true);
  h.run(3);
  assert.equal(h.state.src, "g2past");
  assert.equal(h.state.u, 100);
  g1Status(h, true);
  h.run(3);
  assert.notEqual(h.state.src, "g2past", "geyser 1 back: no forcing");
});

test("nothing connected: diversion 0, no NaN", function () {
  const h = fresh("12:00");
  hot(h);
  g1Status(h, false);
  g2Status(h, false, false);
  h.setDiv(1.5);
  h.run(3);
  assert.equal(h.connectedKw(), 0);
  assert.equal(h.state.uDiv, 0);
  assert.equal(h.state.u, 0);
  assert.equal(h.sendDiv(1.5).max, 0);
});

test("geyser 1 relay unreadable: assumed connected, g1 fault raised", function () {
  const h = fresh("12:00");
  hot(h);
  g1Status(h, false);
  h.run(3);
  assert.equal(h.state.g1On, false);
  h.setHttpErr(h.CONFIG.g1.url);
  h.run(10); // 20 s > staleMs
  assert.equal(h.state.g1On, true);
  h.run(35);
  assert.ok(h.state.faultText.indexOf("g1") !== -1, h.state.faultText);
});

// Simulate a long draw whose pipe peak is `peak`, then return the instance.
function longDraw(h, peak) {
  h.state.tPipe = 25;
  h.state.pipeRef = 25;
  h.state.pipeRefMs = h.state.nowMs;
  const seq = [30, 40, peak - 2, peak];
  for (let i = 0; i < 25; i++) seq.push(peak);
  seq.push(peak - 0.5);
  for (const p of seq) {
    h.state.nowMs += 2000;
    h.state.tPipe = p;
    h.updateTank(2);
  }
}

test("UA is learnt from long-draw corrections and persisted", function () {
  const h = fresh("12:00");
  h.state.u = 0;
  h.state.tEst = 60;
  longDraw(h, 60); // first correction: reference only
  assert.equal(h.state.ua, null);
  // 4 h of standby on the model (UA 2), real tank lost 3 °C more
  h.state.tPipe = 25; // pipe cooled between draws
  for (let i = 0; i < 7200; i++) { h.state.nowMs += 2000; h.updateTank(2); }
  const model = h.state.tEst;
  longDraw(h, model - 3);
  assert.ok(h.state.ua > 2.5 && h.state.ua < 6, "UA up: " + h.state.ua);
  assert.equal(JSON.parse(h.kvsValue()).a, Math.round(h.state.ua * 10) / 10);
  const h2 = load({ kvs: { hdiv: h.kvsValue() } });
  assert.equal(h2.state.ua, JSON.parse(h.kvsValue()).a);
});

test("UA learning ignores corrections less than 2 h apart and is clamped", function () {
  const h = fresh("12:00");
  h.state.u = 0;
  h.state.tEst = 60;
  longDraw(h, 60);
  longDraw(h, 50); // 10 °C off but only a minute later
  assert.equal(h.state.ua, null);
  h.state.nowMs += 3 * 3600000;
  h.state.lossInt = 1e5;
  h.adaptUa(60, 20); // absurd drift
  assert.equal(h.state.ua, h.CONFIG.tank.adapt.maxUa);
  h.state.nowMs += 3 * 3600000;
  h.state.lossInt = 1e5;
  h.adaptUa(20, 60);
  assert.equal(h.state.ua, h.CONFIG.tank.adapt.minUa);
});

// ===========================================================================
//  Sensor on the tank outlet fitting = tank temperature (default)
// ===========================================================================

test("default: the estimate is the sensor reading, whatever the model thinks", function () {
  const h = load();
  h.CONFIG.debug = false;
  h.setSys("19:15", T0, 0);
  h.setGrid(0);
  h.setHttp(h.CONFIG.g2.url, 200, JSON.stringify({ output: false, force: false }));
  h.state.g2Ms = 0;
  h.state.tEst = 60; // stale model value
  h.setPipe(28.1);
  h.run(2);
  assert.equal(h.state.tEst, 28.1);
  assert.equal(h.state.uTemp, 100, "cold tank at 19:15 -> full heat");
  assert.equal(h.state.u, 100);
});

test("sensor offset is applied", function () {
  const h = load();
  h.CONFIG.debug = false;
  h.CONFIG.tank.sensorOffsetC = 1.5;
  h.setPipe(50);
  h.run(1);
  assert.equal(h.state.tEst, 51.5);
});

test("sensor missing: the model carries on from the last reading, and resyncs", function () {
  const h = load();
  h.CONFIG.debug = false;
  h.setSys("12:00", T0, 0);
  h.setGrid(0);
  h.setPipe(50);
  h.run(2);
  h.setPipe(null);
  h.run(30); // 60 s heating at 100 % on the model
  assert.ok(h.state.tEst > 50 && h.state.tEst < 52, "model bridge: " + h.state.tEst);
  h.setPipe(45);
  h.run(1);
  assert.equal(h.state.tEst, 45);
});

test("geyser 1 at 60 °C on solar: pasteurisation date written to KVS at once, then hourly", function () {
  const h = load({ kvs: { hdiv: JSON.stringify({ d: 0, t: 55, ts: T0 - 60, e: 0, p: T0 - 3 * 86400 }) } });
  h.CONFIG.debug = false;
  h.setSys("13:00", T0, 0);
  h.setDiv(1);
  h.setPipe(60.5);
  h.run(3);
  assert.equal(h.state.pastTs, T0);
  assert.equal(JSON.parse(h.kvs.hdiv).p, T0, "persisted without waiting for the 15 min save");
  const n = h.calls.filter((c) => c.method === "KVS.Set").length;
  h.setSys("13:30", T0 + 1800, 0);
  h.run(5);
  assert.equal(h.calls.filter((c) => c.method === "KVS.Set").length, n, "not again within the hour");
  h.setSys("14:01", T0 + 3700, 0);
  h.run(2);
  assert.equal(JSON.parse(h.kvs.hdiv).p, T0 + 3700);
  const h2 = load({ kvs: { hdiv: h.kvs.hdiv } });
  assert.equal(h2.state.pastTs, T0 + 3700, "survives a restart");
});

test("max limit and pasteurisation act on the sensor", function () {
  const h = load();
  h.CONFIG.debug = false;
  h.setSys("14:00", T0, 0);
  h.setDiv(5);
  h.setPipe(65.2);
  h.run(2);
  assert.equal(h.state.src, "hot");
  assert.equal(h.state.pastTs, T0, "a real 60 °C+ reading resets the pasteurisation timer");
});

// ===========================================================================
//  18 A circuit limit, geyser 2 sensor (2026-12-25: 3 kW elements)
// ===========================================================================

function amps(h, u) {
  const a = h.CONFIG.amps;
  const v = h.state.volts === null ? a.vDefault : h.state.volts;
  const g = (h.state.g1On ? 1 / a.g1Ohm : 0) + (h.state.g2On ? 1 / a.g2Ohm : 0);
  return Math.sqrt(u / 100) * v * g;
}

function fresh3kw(time) {
  const h = fresh(time || "12:00");
  h.CONFIG.g1Kw = 3.2;
  h.CONFIG.g2Kw = 3.2;
  return h;
}

test("one 3 kW element at full is under 18 A: no cap, even at 253 V", function () {
  const h = fresh3kw();
  h.state.tEst = 40; // cold: temp leads at 100 %
  h.setPipe(40);
  h.run(6);
  assert.equal(h.state.cap, 100);
  assert.equal(h.state.u, 100);
  assert.ok(amps(h, 100) < 18, amps(h, 100) + " A");
});

test("both connected: output capped so the current stays <= 18 A", function () {
  const h = fresh3kw();
  hot(h);
  h.setHttp(h.CONFIG.g2.url, 200, JSON.stringify({ output: true, force: false }));
  h.setDiv(6);
  h.run(6);
  assert.equal(h.state.g1On, true);
  assert.equal(h.state.g2On, true);
  assert.ok(h.state.u <= h.state.cap + 1e-9);
  assert.ok(amps(h, h.state.u) <= 18.0001, amps(h, h.state.u) + " A");
  assert.ok(h.state.cap > 35 && h.state.cap < 45, "cap " + h.state.cap);
});

test("cap follows the measured supply voltage (+2 % margin)", function () {
  const h = fresh3kw();
  h.state.g2On = true;
  h.state.g2Ms = h.state.nowMs;
  h.state.volts = 230;
  const c230 = h.capPct();
  h.state.volts = 250;
  const c250 = h.capPct();
  assert.ok(c250 < c230);
  near(c230, 100 * Math.pow(18 / (230 * 1.02 * 2 / 18), 2), 1e-6);
});

test("geyser 2 relay lost: counted as connected for 150 s, then off", function () {
  const h = fresh3kw();
  hot(h);
  h.setDiv(4);
  h.run(4);
  assert.equal(h.state.cap, 100);
  h.setHttpErr(h.CONFIG.g2.url);
  h.run(10); // 20 s: stale
  assert.ok(h.state.cap < 45, "unknown -> capped: " + h.state.cap);
  h.run(70); // > 150 s since the last reading
  assert.equal(h.state.cap, 100);
});

test("geyser 2 sensor: in the status, sensor2 fault when missing", function () {
  const h = fresh3kw();
  h.setStatus("temperature:101", { id: 101, tC: 47.5 });
  h.run(2);
  assert.equal(h.statusObj().tG2, 47.5);
  h.setStatus("temperature:101", null);
  h.run(35);
  assert.equal(h.statusObj().tG2, null);
  assert.ok(h.state.faultText.indexOf("sensor2") !== -1, h.state.faultText);
});

test("backstop: no heat into geyser 2 alone at its maximum (g2_max 68 °C)", function () {
  const h = fresh3kw("14:00");
  hot(h);
  h.setHttp(h.CONFIG.g1.url, 200, JSON.stringify({ id: 0, output: false }));
  h.setHttp(h.CONFIG.g2.url, 200, JSON.stringify({ output: true, force: true }));
  h.setStatus("temperature:101", { id: 101, tC: 67.9 });
  h.setDiv(0);
  h.run(4);
  assert.equal(h.state.src, "g2past");
  assert.equal(h.state.u, 100);
  h.setStatus("temperature:101", { id: 101, tC: 68 });
  h.run(1);
  assert.equal(h.state.u, 0);
  assert.equal(h.state.src, "hot");
});
