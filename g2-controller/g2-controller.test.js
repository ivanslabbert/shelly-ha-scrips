const { test } = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./harness");

// Dimmer status with defaults: diversion saturated, geyser 1 hot, EM link up.
function status(over) {
  return Object.assign({ kw: 1.88, u: 100, src: "divert", g2: false, sp: 55, em: true,
    tEst: 60, tPipe: 50, faults: "OK" }, over || {});
}

function fresh(over) {
  const h = load();
  h.CONFIG.debug = false;
  h.CONFIG.enabled = true;
  h.setStatus(status(over));
  return h;
}

test("connects after 60 s of saturated diversion with geyser 1 at/above setpoint", function () {
  const h = fresh();
  h.run(15); // 56 s of high (first tick only fetches)
  assert.equal(h.relay(), false);
  h.run(2);
  assert.equal(h.relay(), true);
  const on = h.switchCalls().filter((c) => c.params.on === true).pop();
  assert.equal(on.params.toggle_after, 300);
});

test("does not connect when geyser 1 is below its setpoint", function () {
  const h = fresh({ tEst: 54.5, sp: 55 });
  h.run(30);
  assert.equal(h.relay(), false);
});

test("re-asserts the ON (with toggle_after) every 60 s", function () {
  const h = fresh();
  h.run(17);
  const n = h.switchCalls().length;
  h.run(16); // 64 s
  assert.ok(h.switchCalls().length > n);
  assert.equal(h.switchCalls().pop().params.toggle_after, 300);
});

test("disconnects after 60 s of low demand", function () {
  const h = fresh();
  h.run(17);
  assert.equal(h.relay(), true);
  h.setStatus(status({ u: 25 }));
  h.run(14);
  assert.equal(h.relay(), true, "still within 60 s");
  h.run(3);
  assert.equal(h.relay(), false);
});

test("disconnects immediately when another mode leads or the max limit hits", function () {
  for (const src of ["temp", "g1guar", "past", "hot", "idle"]) {
    const h = fresh();
    h.run(17);
    assert.equal(h.relay(), true);
    h.setStatus(status({ src: src }));
    h.run(2);
    assert.equal(h.relay(), false, src);
  }
});

test("disconnects when geyser 1 drops more than 2 °C below its setpoint", function () {
  const h = fresh();
  h.run(17);
  h.setStatus(status({ tEst: 52.9 }));
  h.run(2);
  assert.equal(h.relay(), false);
});

test("disconnects when the EM link is down", function () {
  const h = fresh();
  h.run(17);
  h.setStatus(status({ em: false }));
  h.run(2);
  assert.equal(h.relay(), false);
});

test("a silent dimmer: off after 15 s, house fault after 60 s, recovers", function () {
  const h = fresh();
  h.run(17);
  h.setStatus(null);
  h.run(5); // 20 s
  assert.equal(h.relay(), false);
  h.run(16); // stale after 15 s + 60 s fault delay
  assert.equal(h.state.faultText, "house");
  assert.ok(h.calls.some((c) => c.method === "Text.Set" && c.params.value === "house"));
  h.setStatus(status());
  h.run(2);
  assert.equal(h.state.faultText, "OK");
});

test("minimum 5 min off before re-closing", function () {
  const h = fresh();
  h.run(17);
  h.setStatus(status({ src: "temp" }));
  h.run(2);
  assert.equal(h.relay(), false);
  h.setStatus(status());
  h.run(30); // 2 min: saturated again but < 5 min off
  assert.equal(h.relay(), false);
  h.run(50);
  assert.equal(h.relay(), true);
});

test("disabled: never connects, and switches off a relay left on", function () {
  const h = fresh();
  h.CONFIG.enabled = false;
  h.setRelay(true);
  h.run(30);
  assert.equal(h.relay(), false);
  assert.ok(h.switchCalls().every((c) => c.params.on === false));
});

test("start() sets exactly one repeating timer", function () {
  const h = fresh();
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].repeat, true);
});
