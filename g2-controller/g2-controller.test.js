const { test } = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./harness");

const T0 = 1794600000;
const DAY = 86400;

// Dimmer status with defaults: diversion saturated, geyser 1 between its
// setpoint and the store threshold, EM link up.
function status(over) {
  return Object.assign({ kw: 1.88, u: 100, uDiv: 100, uTemp: 0, src: "divert", g1: true, g2: false,
    need: false, sp: 55, em: true, tEst: 56, tPipe: 50, faults: "OK" }, over || {});
}

function fresh(over, opts) {
  const h = load(opts);
  h.CONFIG.debug = false;
  h.CONFIG.enabled = true;
  h.setSys("12:00", T0);
  h.setStatus(status(over));
  h.setGrid(-500);
  return h;
}

// Grid seen by the EM: base W, minus geyser 2's draw while its relay is on.
function drawing(base) {
  return function (g2On) { return base + (g2On ? 1880 : 0); };
}

function lastG1(h) {
  const c = h.g1Calls().pop();
  return c ? c.params.url : "";
}

// ---- norm: geyser 2 alongside geyser 1 ----------------------------------------

test("connects geyser 2 after 60 s of saturated diversion with geyser 1 at/above setpoint", function () {
  const h = fresh();
  h.run(15);
  assert.equal(h.relay(), false);
  h.run(2);
  assert.equal(h.relay(), true);
  assert.equal(h.g1(), true);
  const on = h.switchCalls().filter((c) => c.params.on === true).pop();
  assert.equal(on.params.toggle_after, 300);
});

test("does not connect geyser 2 when geyser 1 is below its setpoint", function () {
  const h = fresh({ tEst: 54.5 });
  h.run(30);
  assert.equal(h.relay(), false);
});

test("re-asserts geyser 2 ON (with toggle_after) and geyser 1 ON every 60 s", function () {
  const h = fresh();
  h.run(17);
  const n = h.switchCalls().length;
  const m = h.g1Calls().length;
  h.run(16);
  assert.ok(h.switchCalls().length > n);
  assert.equal(h.switchCalls().pop().params.toggle_after, 300);
  assert.ok(h.g1Calls().length > m);
  assert.ok(lastG1(h).indexOf("on=true") !== -1);
});

test("disconnects geyser 2 after 60 s of low demand", function () {
  const h = fresh();
  h.run(17);
  h.setStatus(status({ u: 25 }));
  h.run(14);
  assert.equal(h.relay(), true, "still within 60 s");
  h.run(3);
  assert.equal(h.relay(), false);
});

test("disconnects geyser 2 immediately when another mode leads", function () {
  for (const src of ["temp", "g1guar", "past", "idle"]) {
    const h = fresh();
    h.run(17);
    assert.equal(h.relay(), true);
    h.setStatus(status({ src: src, uDiv: 0 }));
    h.run(2);
    assert.equal(h.relay(), false, src);
  }
});

test("disconnects geyser 2 when geyser 1 drops more than 2 °C below setpoint or the EM is down", function () {
  for (const over of [{ tEst: 52.9 }, { em: false }]) {
    const h = fresh();
    h.run(17);
    h.setStatus(status(over));
    h.run(2);
    assert.equal(h.relay(), false, JSON.stringify(over));
  }
});

test("a silent dimmer: geyser 2 off, geyser 1 on, house fault, recovers", function () {
  const h = fresh({ tEst: 60, u: 40 });
  h.run(20); // store mode: geyser 1 off
  assert.equal(h.g1(), false);
  h.setStatus(null);
  h.run(5);
  assert.equal(h.relay(), false);
  assert.equal(h.g1(), true);
  h.run(16);
  assert.equal(h.state.faultText, "house");
  h.setStatus(status());
  h.run(2);
  assert.equal(h.state.faultText, "OK");
});

test("geyser 2 stays off at least 5 min before re-closing", function () {
  const h = fresh();
  h.run(17);
  h.setStatus(status({ src: "temp" }));
  h.run(2);
  h.setStatus(status());
  h.run(30);
  assert.equal(h.relay(), false);
  h.run(50);
  assert.equal(h.relay(), true);
});

test("disabled: geyser 2 off, geyser 1 kept on", function () {
  const h = fresh({ tEst: 60 });
  h.CONFIG.enabled = false;
  h.setRelay(true);
  h.run(30);
  assert.equal(h.relay(), false);
  assert.equal(h.g1(), true);
  assert.ok(h.g1Calls().every((c) => c.params.url.indexOf("on=true") !== -1));
});

test("start() sets one repeating timer and the status endpoint", function () {
  const h = fresh();
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].repeat, true);
  assert.ok(h.endpoints.status);
});

// ---- store: geyser 2 alone on solar --------------------------------------------

test("geyser 1 at the store threshold: solar goes to geyser 2 alone", function () {
  const h = fresh({ tEst: 58.2, u: 40 });
  h.run(14);
  assert.equal(h.state.mode, "norm");
  h.run(3);
  assert.equal(h.state.mode, "store");
  assert.equal(h.relay(), true);
  assert.equal(h.g1(), false);
  assert.ok(lastG1(h).indexOf("on=false&toggle_after=300") !== -1, lastG1(h));
  assert.equal(h.httpStatus().force, false);
});

test("store ends when geyser 1 cools below the threshold, needs heat, or the sun goes", function () {
  const cases = [
    [{ tEst: 55.9 }, 2],
    [{ need: true }, 2],
    [{ src: "idle", u: 0, uDiv: 0 }, 80],
  ];
  for (const c of cases) {
    const h = fresh({ tEst: 59, u: 40 });
    h.run(17);
    assert.equal(h.state.mode, "store");
    h.setStatus(status(Object.assign({ tEst: 59, u: 40 }, c[0])));
    h.run(c[1]);
    assert.equal(h.state.mode, "norm", JSON.stringify(c[0]));
    assert.equal(h.g1(), true);
  }
});

test("store saturated with geyser 2 drawing: probe, then both connected", function () {
  const h = fresh({ tEst: 59, u: 40 });
  h.setGrid(drawing(-1000)); // 1 kW still exported while geyser 2 draws
  h.run(17);
  assert.equal(h.state.mode, "store");
  h.setStatus(status({ tEst: 59, u: 100 }));
  h.run(16);
  assert.equal(h.state.probe, true);
  assert.equal(h.relay(), false, "geyser 2 opened for the probe");
  h.run(3);
  assert.equal(h.state.probe, false);
  assert.equal(h.state.mode, "norm");
  assert.equal(h.relay(), true, "re-closed without the 5 min dwell");
  assert.equal(h.g1(), true);
  h.run(10);
  assert.equal(h.state.mode, "norm", "stays both while demand is high");
  assert.equal(h.relay(), true);
});

test("store saturated with no grid step: geyser 2 full, geyser 1 takes the solar", function () {
  const h = fresh({ tEst: 59, u: 40 });
  h.setGrid(-1500); // geyser 2 draws nothing: thermostat cut out
  h.run(17);
  h.setStatus(status({ tEst: 59, u: 100 }));
  h.run(19);
  assert.equal(h.state.probe, false);
  assert.equal(h.full(), true);
  assert.equal(h.relay(), false);
  assert.equal(h.g1(), true);
  assert.equal(h.state.pastTs, T0, "a cut-out counts as pasteurised");
  assert.equal(JSON.parse(h.kvs.g2c).p, T0);
  h.run(100);
  assert.equal(h.state.mode, "norm", "no store while full");
  assert.equal(h.relay(), false);
});

test("geyser 1 at its max limit with surplus: straight to store", function () {
  const h = fresh({ tEst: 65, src: "hot", u: 0, uDiv: 30 });
  h.run(2);
  assert.equal(h.state.mode, "store");
  const n = fresh({ tEst: 65, src: "hot", u: 0, uDiv: 0 });
  n.run(30);
  assert.equal(n.state.mode, "norm", "no surplus (night): stays norm");
});

test("geyser 1 is not re-opened within 5 min of reconnecting", function () {
  const h = fresh({ tEst: 59, u: 40 });
  h.run(17);
  h.setStatus(status({ tEst: 59, u: 40, need: true }));
  h.run(2);
  assert.equal(h.g1(), true);
  h.setStatus(status({ tEst: 59, u: 40 }));
  h.run(30);
  assert.equal(h.state.mode, "norm");
  h.run(50);
  assert.equal(h.state.mode, "store");
});

test("geyser 1 commands failing raise a g1 fault", function () {
  const h = fresh({ tEst: 59, u: 40 });
  h.setG1Ok(false);
  h.run(40);
  assert.ok(h.state.faultText.indexOf("g1") !== -1, h.state.faultText);
});

// ---- past: weekly grid pasteurisation of geyser 2 -------------------------------

function pastDueFresh(over, gridFn) {
  const h = fresh(Object.assign({ src: "g2past", u: 100, uDiv: 0, tEst: 55.5 }, over || {}),
    { kvs: { g2c: JSON.stringify({ p: T0 - 8 * DAY, f: false }) } });
  h.setSys("14:00", T0);
  h.setGrid(gridFn || drawing(500));
  return h;
}

test("pasteurisation due: geyser 1 off, geyser 2 forced until its thermostat cuts out", function () {
  let cut = false;
  const h = pastDueFresh({}, function (g2On) { return 500 + (g2On && !cut ? 1880 : 0); });
  h.run(2);
  assert.equal(h.state.mode, "past");
  assert.equal(h.relay(), true);
  assert.equal(h.g1(), false);
  assert.equal(h.httpStatus().force, true);
  h.run(20); // first probe after 60 s on: drawing -> continue
  assert.equal(h.state.mode, "past");
  assert.equal(h.relay(), true);
  cut = true;
  h.run(160); // next probe 10 min later: no step -> done
  assert.equal(h.state.mode, "norm");
  assert.equal(h.relay(), false);
  assert.equal(h.g1(), true);
  assert.equal(h.state.pastTs, T0);
  assert.equal(h.pastDue(), false);
});

test("pasteurisation yields to geyser 1 when it needs heat", function () {
  const h = pastDueFresh({ need: true });
  h.run(5);
  assert.equal(h.state.mode, "norm");
  assert.equal(h.relay(), false);
  assert.equal(h.g1(), true);
});

test("pasteurisation without a cut-out in 5 h: g2past fault, retried tomorrow", function () {
  const h = pastDueFresh();
  h.run(4600);
  assert.ok(h.state.faultText.indexOf("g2past") !== -1, h.state.faultText);
  assert.equal(h.state.mode, "norm");
  assert.equal(h.g1(), true);
  assert.equal(h.state.pastTs, T0 - 6 * DAY);
});

test("unknown pasteurisation history starts the week now and is persisted", function () {
  const h = fresh();
  h.run(3);
  assert.equal(h.state.pastTs, T0);
  assert.equal(JSON.parse(h.kvs.g2c).p, T0);
});

test("outside the afternoon window no pasteurisation runs", function () {
  const h = pastDueFresh();
  h.setSys("09:00", T0);
  h.run(5);
  assert.notEqual(h.state.mode, "past");
});
