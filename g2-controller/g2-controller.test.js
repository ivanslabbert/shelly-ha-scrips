const { test } = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./harness");

const T0 = 1794600000;
const DAY = 86400;

// Dimmer status: diversion leading at part load, geyser 1 between its setpoint
// and the store threshold, geyser 2 cool, EM link up.
function status(over) {
  return Object.assign({ kw: 1.5, u: 40, uDiv: 40, uTemp: 0, src: "divert", g1: true, g2: false,
    need: false, sp: 55, em: true, tEst: 56, tPipe: 56, tG2: 40, cap: 100, faults: "OK" }, over || {});
}

function fresh(over, opts) {
  const h = load(opts);
  h.CONFIG.debug = false;
  h.CONFIG.enabled = true;
  h.setSys("12:00", T0);
  h.setStatus(status(over));
  return h;
}

// Geyser 1 hot enough for the store; 17 ticks = 68 s of diversion.
function inStore(over) {
  const h = fresh(Object.assign({ tEst: 59 }, over || {}));
  h.run(18);
  assert.equal(h.state.mode, "store");
  assert.equal(h.relay(), true, "geyser 2 closed");
  assert.equal(h.g1(), false, "geyser 1 open");
  return h;
}

function noOverlap(h) {
  assert.equal(h.overlap(), false, "both contactors were never on together");
}

// ---- norm -------------------------------------------------------------------

test("norm: geyser 1 on (asserted every 60 s), geyser 2 off", function () {
  const h = fresh();
  h.run(40);
  assert.equal(h.state.mode, "norm");
  assert.equal(h.relay(), false);
  assert.equal(h.g1(), true);
  assert.ok(h.g1Sets().length >= 2);
  assert.ok(h.g1Sets().every((c) => c.params.url.indexOf("on=true") !== -1));
  noOverlap(h);
});

test("saturated diversion with geyser 1 below the store threshold: still geyser 1 only", function () {
  const h = fresh({ u: 100, uDiv: 100 });
  h.run(60);
  assert.equal(h.relay(), false, "never both: one 3 kW element takes more than both within 18 A");
  noOverlap(h);
});

// ---- store, break-before-make --------------------------------------------------

test("store: geyser 1 opened and READ BACK open before geyser 2 closes", function () {
  const h = fresh({ tEst: 59 });
  h.run(15);
  assert.equal(h.state.mode, "norm");
  h.run(1); // 64 s: decision
  assert.equal(h.state.mode, "store");
  assert.equal(h.g1(), false);
  assert.equal(h.relay(), false, "not yet: geyser 1 not confirmed open");
  const off = h.g1Sets().pop().params.url;
  assert.ok(off.indexOf("on=false&toggle_after=300") !== -1, off);
  h.run(1);
  assert.equal(h.relay(), false, "the read in the OFF tick doesn't count");
  h.run(1);
  assert.equal(h.relay(), true, "closed after a later read-back");
  const on = h.switchCalls().filter((c) => c.params.on === true).pop();
  assert.equal(on.params.toggle_after, 120);
  noOverlap(h);
});

test("leaving store: geyser 2 opens first, geyser 1 only on the next tick", function () {
  const h = inStore();
  h.setStatus(status({ tEst: 59, need: true }));
  h.run(2); // seen on the next poll
  assert.equal(h.relay(), false);
  assert.equal(h.g1(), false, "geyser 1 not yet");
  h.run(1);
  assert.equal(h.g1(), true);
  noOverlap(h);
});

test("store ends when geyser 1 cools, needs heat, the EM drops, or the sun goes", function () {
  const cases = [[{ tEst: 55.9 }, 3], [{ need: true }, 3], [{ em: false }, 3],
    [{ src: "idle", u: 0, uDiv: 0 }, 80]];
  for (const c of cases) {
    const h = inStore();
    h.setStatus(status(Object.assign({ tEst: 59 }, c[0])));
    h.run(c[1]);
    assert.equal(h.state.mode, "norm", JSON.stringify(c[0]));
    assert.equal(h.relay(), false);
    assert.equal(h.g1(), true);
    noOverlap(h);
  }
});

test("geyser 2 at 65 °C ends the store; no re-entry until it drops below 62 °C", function () {
  const h = inStore();
  h.setStatus(status({ tEst: 59, tG2: 65 }));
  h.run(2);
  assert.equal(h.state.mode, "norm");
  h.setStatus(status({ tEst: 59, tG2: 63 }));
  h.run(150);
  assert.equal(h.state.mode, "norm");
  h.setStatus(status({ tEst: 59, tG2: 61.5 }));
  h.run(20);
  assert.equal(h.state.mode, "store");
  noOverlap(h);
});

test("geyser 1 at its max limit with surplus: straight to geyser 2; at night: no", function () {
  const h = fresh({ tEst: 65, src: "hot", u: 0, uDiv: 30 });
  h.run(5);
  assert.equal(h.relay(), true);
  const n = fresh({ tEst: 65, src: "hot", u: 0, uDiv: 0 });
  n.run(30);
  assert.equal(n.relay(), false);
});

test("geyser 1 is not re-opened within 5 min of reconnecting", function () {
  const h = inStore();
  h.setStatus(status({ tEst: 59, need: true }));
  h.run(2);
  h.setStatus(status({ tEst: 59 }));
  h.run(30);
  assert.equal(h.state.mode, "norm");
  h.run(60);
  assert.equal(h.state.mode, "store");
  noOverlap(h);
});

// ---- interlock ------------------------------------------------------------------

test("INTERLOCK: geyser 1 seen on while geyser 2 is on -> geyser 2 opens, g1 fault", function () {
  const h = inStore();
  h.setG1(true); // e.g. switched on in the app
  h.run(2);
  assert.equal(h.relay(), false);
  assert.ok(h.state.faultText.indexOf("g1") !== -1, h.state.faultText);
  h.run(10);
  assert.ok(h.state.faultText.indexOf("g1") !== -1, "stays visible");
});

test("geyser 1 read-back lost while geyser 2 is on -> geyser 2 opens", function () {
  const h = inStore();
  h.setG1GetOk(false);
  h.run(3); // readOkMs 10 s
  assert.equal(h.relay(), false);
  noOverlap(h);
});

test("geyser 1 OFF re-asserts failing -> geyser 2 opens before geyser 1's OFF can expire", function () {
  const h = inStore();
  h.setG1SetOk(false);
  let n = 0;
  while (h.relay() && n < 100) { h.run(1); n++; }
  assert.equal(h.relay(), false);
  assert.ok(n * 4 <= 124, "opened after " + n * 4 + " s");
});

test("geyser 1 can't be opened: no lockout, back to geyser 1 after 30 s, retry later", function () {
  const h = fresh({ tEst: 59 });
  h.setG1SetOk(false);
  h.run(30);
  assert.equal(h.relay(), false);
  assert.equal(h.state.wantG1, true);
  assert.equal(h.state.mode, "norm");
  h.setG1SetOk(true);
  h.run(10);
  assert.equal(h.relay(), false, "paused");
  h.run(150);
  assert.equal(h.relay(), true, "retried after the pause");
  noOverlap(h);
});

test("self-expiry order: geyser 2's ON always lapses before geyser 1's OFF", function () {
  const h = inStore();
  for (let i = 0; i < 100; i++) {
    h.run(1);
    if (h.relay()) {
      const g2End = h.state.sentMs + h.CONFIG.g2.toggleS * 1000;
      const g1End = h.state.g1SentMs + h.CONFIG.g1.offToggleS * 1000;
      assert.ok(g2End + 60000 <= g1End, "margin at tick " + i);
    }
  }
});

// ---- fallbacks --------------------------------------------------------------------

test("silent dimmer: geyser 2 off, geyser 1 on, house fault, recovers", function () {
  const h = inStore();
  h.setStatus(null);
  h.run(6);
  assert.equal(h.relay(), false);
  assert.equal(h.g1(), true);
  h.run(16);
  assert.ok(h.state.faultText.indexOf("house") !== -1);
  h.setStatus(status());
  h.run(2);
  assert.equal(h.state.faultText, "OK");
  noOverlap(h);
});

test("no geyser 2 sensor: geyser 2 is never used", function () {
  const h = fresh({ tEst: 59, tG2: null });
  h.run(60);
  assert.equal(h.relay(), false);
  assert.equal(h.g1(), true);
});

test("disabled: geyser 1 on, a geyser 2 relay left on is opened first", function () {
  const h = fresh({ tEst: 59 });
  h.CONFIG.enabled = false;
  h.setG1(false);
  h.setRelay(true);
  h.run(3);
  assert.equal(h.relay(), false);
  assert.equal(h.g1(), true);
});

test("start(): one repeating timer and the status endpoint", function () {
  const h = fresh();
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].repeat, true);
  assert.ok(h.endpoints.status);
});

// ---- pasteurisation (geyser 2 sensor) -----------------------------------------------

function pastDueFresh(over) {
  const h = fresh(Object.assign({ src: "idle", u: 0, uDiv: 0, tEst: 55.5, tG2: 40 }, over || {}),
    { kvs: { g2c: JSON.stringify({ p: T0 - 8 * DAY, f: false }) } });
  h.setSys("14:00", T0);
  return h;
}

test("pasteurisation: geyser 2 alone, forced, until its sensor reads 60 °C", function () {
  const h = pastDueFresh();
  h.run(5);
  assert.equal(h.state.mode, "past");
  assert.equal(h.relay(), true);
  assert.equal(h.g1(), false);
  assert.equal(h.httpStatus().force, true);
  h.setStatus(status({ src: "g2past", u: 100, tEst: 55.5, tG2: 60.2 }));
  h.run(2);
  assert.equal(h.state.mode, "norm");
  assert.equal(h.relay(), false);
  h.run(1);
  assert.equal(h.g1(), true);
  assert.equal(h.state.pastTs, T0);
  assert.equal(JSON.parse(h.kvs.g2c).p, T0);
  noOverlap(h);
});

test("pasteurisation yields to geyser 1 when it needs heat", function () {
  const h = pastDueFresh({ need: true });
  h.run(5);
  assert.equal(h.relay(), false);
  assert.equal(h.g1(), true);
});

test("pasteurisation without reaching 60 °C in 5 h: g2past fault, retried tomorrow", function () {
  const h = pastDueFresh();
  h.run(4600);
  assert.ok(h.state.faultText.indexOf("g2past") !== -1, h.state.faultText);
  assert.equal(h.state.mode, "norm");
  assert.equal(h.g1(), true);
  assert.equal(h.state.pastTs, T0 - 6 * DAY);
  noOverlap(h);
});

test("geyser 2 at 60 °C on solar restarts the week (persisted at most hourly)", function () {
  const h = fresh({ tG2: 61 }, { kvs: { g2c: JSON.stringify({ p: T0 - 3 * DAY, f: false }) } });
  h.run(3);
  assert.equal(h.state.pastTs, T0);
  assert.equal(JSON.parse(h.kvs.g2c).p, T0);
  const sets = h.calls.filter((c) => c.method === "KVS.Set").length;
  h.setSys("12:30", T0 + 1800);
  h.run(5);
  assert.equal(h.calls.filter((c) => c.method === "KVS.Set").length, sets, "no rewrite within the hour");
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
