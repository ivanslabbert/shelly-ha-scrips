const { test } = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./harness");
const house = require("../house-diverter/harness");

function fresh() {
  const h = load();
  h.CONFIG.debug = false;
  return h;
}

function near(a, b, tol, msg) {
  assert.ok(Math.abs(a - b) <= tol, (msg || "") + " expected " + b + " ± " + tol + ", got " + a);
}

// ===========================================================================
//  PI against a scripted dimmer
// ===========================================================================

test("exporting raises the diversion request", function () {
  const h = fresh();
  h.setGrid(-1000);
  h.run(5);
  assert.ok(h.state.out > 0);
  assert.ok(h.lastSentKw() > 0);
});

test("importing with nothing diverted requests 0", function () {
  const h = fresh();
  h.setGrid(800);
  h.run(5);
  assert.equal(h.state.out, 0);
  assert.equal(h.lastSentKw(), 0);
});

test("output and integral are clamped at the connected kW the dimmer reports", function () {
  const h = fresh();
  h.setDimmer(function (kw) {
    return { code: 200, body: JSON.stringify({ applied: Math.min(kw, 3.76), max: 3.76 }) };
  });
  h.setGrid(-6000); // far more surplus than both geysers
  h.run(60);
  assert.equal(h.state.maxKw, 3.76);
  near(h.state.out, 3.76, 1e-9);
  assert.ok(h.state.i <= 3.76);
});

test("anti-windup: when the dimmer applies nothing (65 °C limit), the integral comes down", function () {
  const h = fresh();
  h.setGrid(-1500);
  h.run(40);
  assert.ok(h.state.i > 1);
  h.setDimmer(function () { return { code: 200, body: JSON.stringify({ applied: 0, max: 1.88 }) }; });
  h.run(40); // still exporting, but the dimmer refuses
  assert.ok(h.state.i < 0.6, "integral tracked down to " + h.state.i);
});

test("bumpless: when the dimmer applies more (temperature leads), the integral follows up", function () {
  const h = fresh();
  h.setGrid(0); // grid at setpoint
  h.setDimmer(function () { return { code: 200, body: JSON.stringify({ applied: 1.0, max: 1.88 }) }; });
  h.run(30);
  near(h.state.out, 1.0, 0.05, "ready to take over at the applied level");
});

test("a silent dimmer: output 0, integral reset, link fault after 60 s, keeps probing", function () {
  const h = fresh();
  h.setGrid(-1500);
  h.run(20);
  assert.ok(h.state.i > 0);
  h.setDimmer(function () { return null; }); // timeouts
  h.run(4);
  assert.equal(h.state.i, 0);
  assert.equal(h.state.out, 0);
  h.run(30);
  assert.equal(h.state.faultText, "link");
  const n = h.calls.filter((c) => c.method === "HTTP.GET").length;
  h.run(3);
  assert.equal(h.calls.filter((c) => c.method === "HTTP.GET").length, n + 3, "still probing");
  h.setDimmer(function (kw) { return { code: 200, body: JSON.stringify({ applied: kw, max: 1.88 }) }; });
  h.run(35);
  assert.equal(h.state.faultText, "OK", "recovers");
  assert.ok(h.state.out > 0);
});

test("a missing meter: output 0 and a meter fault", function () {
  const h = fresh();
  h.clearMeter();
  h.run(35);
  assert.equal(h.state.out, 0);
  assert.equal(h.state.faultText, "meter");
});

test("faults and the wanted kW are published to virtual components", function () {
  const h = fresh();
  h.setGrid(-1000);
  h.run(10);
  assert.ok(h.calls.some((c) => c.method === "Number.Set" && c.params.id === 200));
  h.clearMeter();
  h.run(40);
  assert.ok(h.calls.some((c) => c.method === "Boolean.Set" && c.params.value === true));
  assert.ok(h.calls.some((c) => c.method === "Text.Set" && c.params.value === "meter"));
});

test("never more than 2 RPC calls in flight", function () {
  const h = fresh();
  h.setGrid(-1000);
  h.defer(true);
  for (let i = 0; i < 300; i++) {
    h.step();
    if (i % 3 === 0) h.flush();
  }
  h.flush();
  assert.ok(h.maxInFlight() <= 2, "max in flight " + h.maxInFlight());
});

test("start() sets exactly one repeating timer", function () {
  const h = fresh();
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].repeat, true);
});

// ===========================================================================
//  Closed loop: EM harness <-> real house-diverter harness, simple grid model
// ===========================================================================

// grid = base load - solar + power the house geysers actually draw.
function closedLoop(houseOpts) {
  const em = fresh();
  const hd = house.load(houseOpts);
  hd.CONFIG.debug = false;
  hd.CONFIG.tank.sensorIsTank = false; // model-driven estimate (tEst set below)
  hd.setSys("12:00", 1794600000, 0);
  hd.setPipe(30);
  hd.state.tEst = 60; // hot: temperature controller idle, diversion only
  hd.state.g1Kwh = 5;
  const plant = { base: 0.4, solar: 1.6 };
  const step = function (n) {
    for (let i = 0; i < n; i++) {
      const drawn = hd.state.outOn ? hd.state.u / 100 * hd.connectedKw() : 0;
      em.setGrid((plant.base - plant.solar + drawn) * 1000);
      em.step();   // sends the request to the dimmer (wired below)
      hd.step();
    }
  };
  em.setDimmer(function (kw) {
    const r = hd.sendDiv(kw);
    return { code: 200, body: JSON.stringify(r) };
  });
  return { em: em, hd: hd, plant: plant, step: step };
}

test("closed loop: 1.2 kW surplus is soaked up and grid settles near 0", function () {
  const L = closedLoop();
  L.step(90); // 3 min
  const grid = L.em.state.gridKw;
  near(grid, 0, 0.08, "grid kW");
  near(L.hd.state.u / 100 * 1.88, 1.2, 0.1, "geyser 1 takes the surplus");
});

test("closed loop: 65 °C limit stops heating without EM windup; release resumes fast", function () {
  const L = closedLoop();
  L.step(90);
  L.hd.state.tEst = 65.5; // limit hits
  L.step(60);
  assert.equal(L.hd.state.src, "hot");
  assert.ok(L.em.state.i < 0.5, "EM integral did not wind up: " + L.em.state.i);
  L.hd.state.tEst = 62; // released
  L.step(60);
  near(L.em.state.gridKw, 0, 0.1, "back to soaking the surplus");
});

test("closed loop: sun gone -> diversion falls to 0 within 45 s", function () {
  const L = closedLoop();
  L.step(90);
  L.plant.solar = 0;
  L.step(5);
  assert.ok(L.hd.state.uDiv < 40, "most of it gone within 10 s: " + L.hd.state.uDiv);
  L.step(18);
  assert.equal(L.hd.state.uDiv, 0);
});
