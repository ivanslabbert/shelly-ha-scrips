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

test("anti-windup: when the dimmer applies nothing (65 °C limit), the output stays near the surplus, not the max", function () {
  const h = fresh();
  h.setDimmer(function () { return { code: 200, body: JSON.stringify({ applied: 0, max: 3.2 }) }; });
  h.setGrid(-1500); // exporting 1.5 kW, the dimmer refuses throughout
  h.run(120);
  assert.ok(h.state.out < 1.7, "bounded by the 1.5 kW surplus, not the 3.2 kW max: " + h.state.out.toFixed(2));
  assert.ok(h.state.out > 1.0, "ready to apply about the surplus when released: " + h.state.out.toFixed(2));
});

test("bumpless: when the dimmer applies more (temperature leads), the integral follows up", function () {
  const h = fresh();
  h.setGrid(h.CONFIG.spKw * 1000); // grid at setpoint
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
  h.run(7); // 6 missed replies (6 s)
  assert.equal(h.state.i, 0);
  assert.equal(h.state.out, 0);
  h.run(60);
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
  h.run(65);
  assert.equal(h.state.out, 0);
  assert.equal(h.state.faultText, "meter");
});

test("faults and the wanted kW are published to virtual components", function () {
  const h = fresh();
  h.setGrid(-1000);
  h.run(10);
  assert.ok(h.calls.some((c) => c.method === "Number.Set" && c.params.id === 200));
  h.clearMeter();
  h.run(70);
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
  hd.CONFIG.g2.enabled = false;        // geyser 1 only
  hd.setSys("12:00", 1794600000, 0);
  hd.setPipe(30);
  hd.state.tEst = 60; // hot: temperature controller idle, diversion only
  hd.state.g1Kwh = 5;
  const plant = { base: 0.4, solar: 1.6 };
  let clock = 0;
  const step = function (n) {
    for (let i = 0; i < n; i++) {
      const drawn = hd.state.outOn ? hd.state.u / 100 * hd.connectedKw() : 0;
      em.setGrid((plant.base - plant.solar + drawn) * 1000);
      em.step();   // 1 s: sends the request to the dimmer (wired below), applied at once
      if (++clock % 2 === 0) hd.step(); // the dimmer's own tick is 2 s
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
  L.step(180); // 3 min
  const grid = L.em.state.gridKw;
  near(grid, 0, 0.08, "grid kW");
  near(L.hd.state.u / 100 * L.hd.CONFIG.g1Kw, 1.2, 0.1, "geyser 1 takes the surplus");
});

test("closed loop: 65 °C limit stops heating without EM windup; release resumes at once", function () {
  const L = closedLoop();
  L.step(180);
  L.hd.state.tEst = 65.5; // limit hits
  L.step(120);
  assert.equal(L.hd.state.src, "hot");
  assert.ok(L.em.state.out < 1.2 + 0.25, "EM held near the 1.2 kW surplus, not the max: " + L.em.state.out.toFixed(2));
  L.hd.state.tEst = 62; // released: the held output goes in at once, the rest within ~13 s
  L.step(15);
  near(L.em.state.gridKw, L.em.CONFIG.spKw, 0.15, "soaking the surplus within 15 s (was ~60 s)");
});

test("closed loop: sun gone -> diversion falls to 0 within 45 s", function () {
  const L = closedLoop();
  L.step(180);
  L.plant.solar = 0;
  L.step(10);
  assert.ok(L.hd.state.uDiv < 40, "most of it gone within 10 s: " + L.hd.state.uDiv);
  L.step(35);
  assert.equal(L.hd.state.uDiv, 0);
});

// ---- 3.2 kW (one element) and 6.4 kW (both, throttled to 18 A) -------------
// Plant model from the light's actual WHOLE-STEP brightness (inverse curve), so
// the coarser kW per step with 6.4 kW connected is part of the test.

function inverseCurve(curve, b) {
  if (b <= curve[0][1]) return 0;
  for (let i = 1; i < curve.length; i++) {
    if (b <= curve[i][1]) {
      const a = curve[i - 1], c = curve[i];
      return a[0] + (c[0] - a[0]) * (b - a[1]) / (c[1] - a[1]);
    }
  }
  return 100;
}

function loadLoop(both, solarKw) {
  const em = fresh();
  const hd = house.load();
  hd.CONFIG.debug = false;
  hd.setSys("12:00", 1794600000, 0);
  hd.setPipe(58);                       // sensor = tank: above the 55 °C setpoint, below max
  hd.setStatus("temperature:101", { id: 101, tC: 40 });
  hd.setStatus("light:0", { output: false, brightness: 0, voltage: 240 });
  hd.setHttp(hd.CONFIG.g2.url, 200, JSON.stringify({ output: both, force: false }));
  hd.state.g1Kwh = 5;
  hd.state.g2Ms = 0;
  const plant = { base: 0.4, solar: solarKw, grid: [] };
  let clock = 0;
  const step = function (n) {
    for (let i = 0; i < n; i++) {
      const l = hd.callsOf("Light.Set").length ? hd.lastCall("Light.Set") : { on: false };
      const frac = l.on ? inverseCurve(hd.CONFIG.out.curve, l.brightness) / 100 : 0;
      const drawn = frac * hd.connectedKw();
      const g = plant.base - plant.solar + drawn;
      plant.grid.push(g);
      em.setGrid(g * 1000);
      em.step();
      if (++clock % 2 === 0) hd.step();
    }
  };
  em.setDimmer(function (kw) { return { code: 200, body: JSON.stringify(hd.sendDiv(kw)) }; });
  return { em: em, hd: hd, plant: plant, step: step };
}

function settled(L, n) {
  const g = L.plant.grid.slice(-n);
  const mean = g.reduce((a, b) => a + b, 0) / g.length;
  const dev = Math.max.apply(null, g.map((x) => Math.abs(x - mean)));
  return { mean: mean, dev: dev };
}

// Surplus below the regulator's floor (~3 % = 0.1 kW of a 3.2 kW element): the
// output must still reach the switch-on threshold and use the surplus on
// average (cycling between off and the floor), not leave it exported.
for (const kw of [0.06, 0.15, 0.25]) {
  test("small surplus " + kw + " kW (below the regulator floor): used on average, not exported", function () {
    const L = loadLoop(false, 0.4 + kw);
    L.em.CONFIG.spKw = 0; // the floor mechanism itself, without the export bias
    L.step(1200); // 20 min
    const g = L.plant.grid.slice(-600);
    const mean = g.reduce((a, b) => a + b, 0) / g.length;
    assert.ok(mean > -0.4 * kw, "mean grid " + mean.toFixed(3) + " kW with " + kw + " kW surplus");
    assert.ok(mean < 0.05, "no net import: " + mean.toFixed(3) + " kW");
  });
}

for (const both of [false, true]) {
  const label = both ? "6.4 kW (both, capped)" : "3.2 kW (one element)";

  test("tuning " + label + ": 2 kW surplus soaked, grid settles near 0 without hunting", function () {
    const L = loadLoop(both, 2.4);
    L.step(300); // 5 min
    const r = settled(L, 120);
    near(r.mean, 0, 0.08, "grid mean kW");
    assert.ok(r.dev < 0.2, "grid ripple " + r.dev.toFixed(3) + " kW");
    assert.equal(L.hd.connectedKw(), both ? L.hd.CONFIG.g1Kw + L.hd.CONFIG.g2Kw : L.hd.CONFIG.g1Kw);
  });

  test("tuning " + label + ": step changes in surplus settle within 2 min", function () {
    const L = loadLoop(both, 1.4);
    L.step(240);
    L.plant.solar = 2.6; // cloud clears
    L.step(120);
    near(settled(L, 30).mean, 0, 0.1, "after +1.2 kW");
    L.plant.solar = 1.0; // cloud
    L.step(120);
    near(settled(L, 30).mean, 0, 0.1, "after -1.6 kW");
  });

  test("tuning " + label + ": surplus above what can be delivered -> no windup, current <= 18 A", function () {
    const L = loadLoop(both, 5.0);
    L.step(300);
    const hd = L.hd;
    const a = hd.CONFIG.amps;
    const iFull = 240 * ((hd.state.g1On ? 1 / a.g1Ohm : 0) + (hd.state.g2On ? 1 / a.g2Ohm : 0));
    assert.ok(Math.sqrt(hd.state.u / 100) * iFull <= 18.0001, "current " + (Math.sqrt(hd.state.u / 100) * iFull).toFixed(2) + " A");
    const maxKw = hd.connectedKw() * hd.state.cap / 100;
    assert.ok(L.em.state.i <= maxKw + 1e-6, "EM integral " + L.em.state.i.toFixed(2) + " <= deliverable " + maxKw.toFixed(2));
    L.plant.solar = 0; // sun gone
    L.step(50);
    assert.ok(L.hd.state.uDiv < 5, "falls away fast: " + L.hd.state.uDiv);
  });
}

// Import costs more than export earns: the loop cuts back harder than it builds
// up (kpImport/kiImport). 1 kW steps from 1.5 kW diverting on one element.
function settleS(L, from) {
  const g = L.plant.grid.slice(from);
  let last = -1;
  for (let k = 0; k < g.length; k++) if (Math.abs(g[k]) > 0.1) last = k;
  return last + 1;
}

test("faster cut-back: a 1 kW cloud is cut back within 9 s, sooner than the same surplus is taken up", function () {
  const L = loadLoop(false, 1.9);
  L.step(240);
  let n = L.plant.grid.length;
  L.plant.solar = 0.9; // cloud: 1 kW import until cut back
  L.step(60);
  const cut = settleS(L, n);
  n = L.plant.grid.length;
  L.plant.solar = 1.9; // cloud clears: 1 kW export until taken up
  L.step(60);
  const take = settleS(L, n);
  assert.ok(cut <= 9, "import within 0.1 kW after " + cut + " s");
  assert.ok(cut < take, "cut back in " + cut + " s, taken up in " + take + " s");
});

test("faster cut-back gains apply only while importing", function () {
  const a = fresh(); a.CONFIG.spKw = 0; a.setGrid(-1000); a.run(1); // exporting 1 kW
  const b = fresh(); b.CONFIG.spKw = 0; b.state.i = 2.0; b.state.out = 2.0; b.state.out1 = 2.0; b.state.applied = 2.0;
  b.setGrid(1000); b.run(1);                    // importing 1 kW from 2 kW diverted
  near(a.state.out, a.CONFIG.kp * 1 + a.CONFIG.ki * 1, 1e-9, "export step");
  near(b.state.out, 2.0 - b.CONFIG.kpImport * 1 - b.CONFIG.kiImport * 1, 1e-9, "import step");
});

// The grid swings ~±150 W every ~2.5 s whatever the diverter does; export earns
// nothing and import costs, so the loop aims slightly on the export side.
test("export bias: a steady surplus settles 50 W on the export side", function () {
  const L = loadLoop(false, 2.4);
  assert.equal(L.em.CONFIG.spKw, -0.05);
  L.step(300);
  near(settled(L, 120).mean, -0.05, 0.03, "grid mean kW");
});
