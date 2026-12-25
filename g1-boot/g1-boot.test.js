const { test } = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./harness");

const G2_SCRIPT = { output: false, force: false, mode: "idle", g1: false, faults: "OK" };

test("start(): one repeating timer; geyser 1 left off at boot", function () {
  const h = load();
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].repeat, true);
  assert.equal(h.relay.output, false);
});

test(".24's script answering: stand down without touching the relay", function () {
  const h = load();
  h.setG2Status(G2_SCRIPT);
  h.run(1);
  assert.equal(h.stopped(), true);
  assert.equal(h.relay.output, false);
  assert.equal(h.calls.filter((c) => c.method === "Switch.Set").length, 0);
});

test("relay commanded since boot (OFF from .24): stand down", function () {
  const h = load();
  h.command(false);
  h.run(1);
  assert.equal(h.stopped(), true);
  assert.equal(h.relay.output, false);
});

test(".24 silent: nothing before 150 s; then geyser 2 relay off -> geyser 1 ON, stop", function () {
  const h = load();
  h.setG2Relay({ id: 0, output: false });
  h.run(29); // 145 s
  assert.equal(h.relay.output, false);
  assert.equal(h.stopped(), false);
  h.run(1); // 150 s
  assert.equal(h.relay.output, true);
  assert.equal(h.stopped(), true);
});

test(".24 completely unreachable for 150 s -> geyser 1 ON (geyser 2's ON has expired)", function () {
  const h = load();
  h.run(30);
  assert.equal(h.relay.output, true);
  assert.equal(h.stopped(), true);
});

test("geyser 2 relay ON without its script: geyser 1 stays off, keeps checking", function () {
  const h = load();
  h.setG2Relay({ id: 0, output: true });
  h.run(60);
  assert.equal(h.relay.output, false);
  assert.equal(h.stopped(), false);
  h.setG2Relay({ id: 0, output: false }); // e.g. its toggle_after lapsed
  h.run(1);
  assert.equal(h.relay.output, true);
});

test(".24's script coming back late still wins: stand down", function () {
  const h = load();
  h.setG2Relay({ id: 0, output: true });
  h.run(40);
  h.setG2Status(G2_SCRIPT);
  h.run(1);
  assert.equal(h.stopped(), true);
  assert.equal(h.relay.output, false);
});

test("a command arriving while waiting wins over the script", function () {
  const h = load();
  h.run(10);
  h.command(true);
  h.run(1);
  assert.equal(h.stopped(), true);
  assert.equal(h.calls.filter((c) => c.method === "Switch.Set").length, 0);
});
