const { test } = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./harness");

const T0 = 1794600000;
const DAY = 86400;

// Dimmer status: EM link up and wanting 1.5 kW (surplus), geyser 1 between
// g1_min (55) and g1_min + 5 (scenario 2), geyser 2 cool.
function status(over) {
  return Object.assign({ kw: 1.5, u: 40, uDiv: 40, uTemp: 0, src: "divert", g1: true, g2: false,
    need: false, sp: 55, em: true, want: 1.5, tEst: 57, tPipe: 57, tG2: 40, cap: 100,
    faults: "OK" }, over || {});
}

function fresh(over, opts) {
  const h = load(opts);
  h.CONFIG.debug = false;
  h.CONFIG.enabled = true;
  h.setSys("12:00", T0);
  h.setStatus(status(over));
  // break-before-make watch: when a contactor closes, the other must have been
  // open for >= 2 s
  h.offMs = { g1: -1e9, g2: -1e9 };
  h.gap = Infinity;
  h.tickW = function (n) {
    for (let i = 0; i < n; i++) {
      const was1 = h.g1();
      const was2 = h.relay();
      h.run(1);
      const ms = h.state.nowMs;
      if (was1 && !h.g1()) h.offMs.g1 = ms;
      if (was2 && !h.relay()) h.offMs.g2 = ms;
      if (!was2 && h.relay()) h.gap = Math.min(h.gap, ms - h.offMs.g1);
      if (!was1 && h.g1()) h.gap = Math.min(h.gap, ms - h.offMs.g2);
    }
  };
  return h;
}

function safe(h) {
  assert.equal(h.overlap(), false, "both contactors were never on together");
  assert.ok(h.gap >= 2000, "changeover gap " + h.gap + " ms");
}

// Staggered, geyser 2 (cooler) heating.
function inStagG2(over) {
  const h = fresh(Object.assign({ tEst: 61, tG2: 40 }, over || {}));
  h.tickW(6);
  assert.equal(h.state.mode, "stag");
  assert.equal(h.state.sel, "g2");
  assert.equal(h.relay(), true, "geyser 2 closed");
  assert.equal(h.g1(), false, "geyser 1 open");
  return h;
}

// ---- boot / fallback ---------------------------------------------------------------

test("boot: geyser 1 stays connected until surplus is known", function () {
  const h = fresh({ want: 0 });
  h.tickW(3);
  assert.equal(h.state.mode, "norm");
  assert.equal(h.g1(), true);
  h.tickW(1);
  assert.equal(h.state.mode, "idle");
  assert.equal(h.g1(), false);
});

test("boot with surplus in scenario 2: geyser 1 is never cycled", function () {
  const h = fresh();
  h.tickW(40);
  assert.equal(h.state.mode, "div");
  assert.ok(h.g1Sets().every((c) => c.params.url.indexOf("on=true") !== -1));
  assert.equal(h.relay(), false);
});

test("silent dimmer: geyser 2 off, geyser 1 on, house fault, recovers", function () {
  const h = inStagG2();
  h.setStatus(null);
  h.tickW(6);
  assert.equal(h.state.mode, "norm");
  assert.equal(h.relay(), false);
  assert.equal(h.g1(), true);
  h.tickW(16);
  assert.ok(h.state.faultText.indexOf("house") !== -1);
  h.setStatus(status());
  h.tickW(2);
  assert.equal(h.state.faultText, "OK");
  safe(h);
});

test("disabled: geyser 1 on, a geyser 2 relay left on is opened first", function () {
  const h = fresh({ tEst: 61 });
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

// ---- 1: minimum temperature ------------------------------------------------------------

test("1 min: geyser 1 below g1_min is connected, with or without sun", function () {
  for (const want of [0, 1.5]) {
    const h = fresh({ tEst: 50, need: true, want: want });
    h.tickW(10);
    assert.equal(h.state.mode, "min");
    assert.equal(h.g1(), true);
    assert.equal(h.relay(), false);
  }
});

test("1 min: held at g1_min without chatter, released 1 °C above or when g1_min drops", function () {
  const h = fresh({ tEst: 54.5, need: true, want: 0 });
  h.tickW(5);
  for (const t of [55, 55.04, 55.5, 55.2, 55.9]) {
    h.setStatus(status({ tEst: t, need: t < 55.04, want: 0 }));
    h.tickW(30);
    assert.equal(h.g1(), true, "still connected at " + t);
  }
  h.setStatus(status({ tEst: 56, want: 0 }));
  h.tickW(3);
  assert.equal(h.state.mode, "idle");
  assert.equal(h.g1(), false);
  const n = fresh({ tEst: 50, need: true, want: 0 });
  n.setSys("21:59", T0);
  n.tickW(5);
  assert.equal(n.g1(), true);
  n.setSys("22:00", T0 + 60);
  n.setStatus(status({ tEst: 50, sp: 10, want: 0 }));
  n.tickW(3);
  assert.equal(n.state.mode, "idle", "22:00: g1_min 10 °C");
  assert.equal(n.g1(), false);
});

test("1 min overrides the stagger: geyser 2 opens, then geyser 1", function () {
  const h = inStagG2();
  h.setStatus(status({ tEst: 54, tG2: 50, need: true }));
  h.tickW(2);
  assert.equal(h.state.mode, "min");
  assert.equal(h.relay(), false);
  h.tickW(1);
  assert.equal(h.g1(), true);
  safe(h);
});

test("night (g1_min 10 °C): nothing connected; below 10 °C geyser 1 heats", function () {
  const h = fresh({ sp: 10, tEst: 40, tG2: 40, want: 0 });
  h.setSys("23:00", T0);
  h.tickW(10);
  assert.equal(h.state.mode, "idle");
  assert.equal(h.g1(), false);
  assert.equal(h.relay(), false);
  h.setStatus(status({ sp: 10, tEst: 9.5, tG2: 40, want: 0, need: true }));
  h.tickW(3);
  assert.equal(h.state.mode, "min");
  assert.equal(h.g1(), true);
});

// ---- 2: geyser 1 solar diverter, surplus delays, contactor saver ------------------------

test("2 div: g1_min < geyser 1 < g1_min + 5 with surplus: geyser 1 only", function () {
  const h = fresh({ tEst: 59.9, tG2: 30, u: 100, uDiv: 100 });
  h.tickW(60);
  assert.equal(h.state.mode, "div");
  assert.equal(h.g1(), true);
  assert.equal(h.relay(), false);
});

test("surplus: connected after 10 s of wanted diversion, released after 2 min without", function () {
  const h = fresh({ want: 0 });
  h.tickW(5);
  assert.equal(h.g1(), false);
  h.setStatus(status({ want: 0.3 }));
  h.tickW(3);
  assert.equal(h.g1(), false, "not within 12 s of the poll");
  h.tickW(2);
  assert.equal(h.g1(), true);
  h.setStatus(status({ want: 0 }));
  h.tickW(29);
  assert.equal(h.g1(), true, "clouds: held for 2 min");
  h.setStatus(status({ want: 0.2 }));
  h.tickW(2);
  h.setStatus(status({ want: 0 }));
  h.tickW(29);
  assert.equal(h.g1(), true, "the 2 min restart on every return of the sun");
  h.tickW(4);
  assert.equal(h.state.mode, "idle");
  assert.equal(h.g1(), false);
});

test("a trickle of diversion (0.01-0.04 kW) keeps the contactor in; exactly 0 releases it", function () {
  const h = fresh();
  h.tickW(10);
  assert.equal(h.g1(), true);
  for (let i = 0; i < 40; i++) {
    h.setStatus(status({ want: [0.01, 0.02, 0.04, 0.03][i % 4] }));
    h.tickW(1);
  }
  assert.equal(h.g1(), true, "160 s of trickle diversion: still connected");
  h.setStatus(status({ want: 0 }));
  h.tickW(32);
  assert.equal(h.g1(), false);
});

test("surplus needs the EM link: em false counts as no surplus", function () {
  const h = fresh({ em: false });
  h.tickW(10);
  assert.equal(h.state.surplus, false);
  assert.equal(h.g1(), false);
});

test("4 saver: geyser 1 OFF carries toggle_after 300 s and is re-asserted every 60 s", function () {
  const h = fresh({ want: 0 });
  h.tickW(40);
  const offs = h.g1Sets().filter((c) => c.params.url.indexOf("on=false") !== -1);
  assert.ok(offs.length >= 2, offs.length);
  assert.ok(offs.every((c) => c.params.url.indexOf("toggle_after=300") !== -1));
  assert.equal(h.g1(), false);
  assert.equal(h.relay(), false);
});

// ---- 3: staggered ----------------------------------------------------------------------------

test("3 stagger on at g1_min + 5: the cooler geyser 2, break-before-make with read-back", function () {
  const h = fresh({ tEst: 60, tG2: 40 });
  h.tickW(4); // surplus known: decision
  assert.equal(h.state.stag, true);
  assert.equal(h.state.sel, "g2");
  assert.equal(h.g1(), false);
  assert.equal(h.relay(), false, "not yet: geyser 1 not confirmed open");
  const off = h.g1Sets().pop().params.url;
  assert.ok(off.indexOf("on=false&toggle_after=300") !== -1, off);
  h.tickW(1);
  assert.equal(h.relay(), false, "the read in the OFF tick doesn't count");
  h.tickW(1);
  assert.equal(h.relay(), true, "closed after a later read-back");
  const on = h.switchCalls().filter((c) => c.params.on === true).pop();
  assert.equal(on.params.toggle_after, 120);
  safe(h);
});

test("3 stagger starts with the cooler geyser: geyser 1 when it is cooler", function () {
  const h = fresh({ tEst: 61, tG2: 63 });
  h.tickW(20);
  assert.equal(h.state.mode, "stag");
  assert.equal(h.state.sel, "g1");
  assert.equal(h.g1(), true);
  assert.equal(h.relay(), false);
});

test("3 stagger: lead of 5 °C or max -> changeover; both at max -> both off; hysteresis", function () {
  const h = inStagG2();
  h.setStatus(status({ tEst: 61, tG2: 66 }));
  h.tickW(10);
  assert.equal(h.state.sel, "g2", "66 is not more than 5 above 61");
  h.setStatus(status({ tEst: 61, tG2: 66.1 }));
  h.tickW(2);
  assert.equal(h.state.sel, "g1");
  assert.equal(h.relay(), false);
  h.tickW(1);
  assert.equal(h.g1(), true, "geyser 1 a tick after geyser 2 opened");
  h.setStatus(status({ tEst: 65, tG2: 66.1, src: "hot", u: 0 }));
  h.tickW(2);
  assert.equal(h.state.sel, "g2", "geyser 1 at g1_max");
  assert.equal(h.g1(), false);
  h.tickW(16);
  assert.equal(h.relay(), true, "geyser 2 after its 60 s minimum off time");
  h.setStatus(status({ tEst: 64, tG2: 68 }));
  h.tickW(2);
  assert.equal(h.state.mode, "stag");
  assert.equal(h.relay(), false, "geyser 2 at g2_max");
  assert.equal(h.g1(), false, "geyser 1 still within 2 °C of its max: both off");
  h.setStatus(status({ tEst: 63.5, tG2: 67 }));
  h.tickW(30);
  assert.equal(h.g1(), false);
  assert.equal(h.relay(), false);
  h.setStatus(status({ tEst: 62.9, tG2: 67 }));
  h.tickW(3);
  assert.equal(h.state.sel, "g1");
  assert.equal(h.g1(), true);
  safe(h);
});

test("3 stagger off below g1_min + 3 (geyser 1 back on solar)", function () {
  const h = inStagG2();
  h.setStatus(status({ tEst: 58.5, tG2: 45 }));
  h.tickW(10);
  assert.equal(h.state.stag, true, "between +3 and +5: still staggered");
  assert.equal(h.relay(), true);
  h.setStatus(status({ tEst: 57.9, tG2: 45 }));
  h.tickW(2);
  assert.equal(h.state.mode, "div");
  assert.equal(h.relay(), false);
  h.tickW(1);
  assert.equal(h.g1(), true);
  safe(h);
});

test("3 stagger without sun: both off; geyser 2 resumes when it returns", function () {
  const h = inStagG2();
  h.setStatus(status({ tEst: 61, want: 0 }));
  h.tickW(32);
  assert.equal(h.state.mode, "idle");
  assert.equal(h.relay(), false);
  assert.equal(h.g1(), false);
  h.setStatus(status({ tEst: 61 }));
  h.tickW(8);
  assert.equal(h.relay(), false, "geyser 2's 60 s minimum off time");
  h.tickW(10);
  assert.equal(h.relay(), true);
  safe(h);
});

test("no geyser 2 sensor: geyser 2 is never used; geyser 1 alone up to its max", function () {
  const h = fresh({ tEst: 61, tG2: null });
  h.tickW(40);
  assert.equal(h.relay(), false);
  assert.equal(h.g1(), true);
  h.setStatus(status({ tEst: 65, tG2: null }));
  h.tickW(3);
  assert.equal(h.g1(), false, "geyser 1 at max, geyser 2 unknown: none");
  assert.equal(h.relay(), false);
});

// ---- interlock ----------------------------------------------------------------------------

test("INTERLOCK: geyser 1 seen on while geyser 2 is on -> geyser 2 opens, g1 fault", function () {
  const h = inStagG2();
  h.setG1(true); // e.g. switched on in the app
  h.run(2);
  assert.equal(h.relay(), false);
  assert.ok(h.state.faultText.indexOf("g1") !== -1, h.state.faultText);
  h.run(10);
  assert.ok(h.state.faultText.indexOf("g1") !== -1, "stays visible");
});

test("geyser 1 read-back lost while geyser 2 is on -> geyser 2 opens", function () {
  const h = inStagG2();
  h.setG1GetOk(false);
  h.tickW(3); // readOkMs 10 s
  assert.equal(h.relay(), false);
  safe(h);
});

test("geyser 1 OFF re-asserts failing -> geyser 2 opens before geyser 1's OFF can expire", function () {
  const h = inStagG2();
  h.setG1SetOk(false);
  let n = 0;
  while (h.relay() && n < 100) { h.run(1); n++; }
  assert.equal(h.relay(), false);
  assert.ok(n * 4 <= 124, "opened after " + n * 4 + " s");
});

test("geyser 1 can't be opened: no lockout, geyser 1 takes the solar, geyser 2 retried later", function () {
  const h = fresh({ tEst: 61, tG2: 40 });
  h.setG1SetOk(false);
  h.tickW(30);
  assert.equal(h.relay(), false);
  assert.equal(h.state.wantG1, true);
  assert.equal(h.state.sel, "g1");
  h.setG1SetOk(true);
  h.tickW(10);
  assert.equal(h.relay(), false, "geyser 2 left out for a while");
  h.tickW(150);
  assert.equal(h.relay(), true, "retried after the pause");
  safe(h);
});

test(".25 reboots (powers up OFF) while geyser 1 is wanted: ON re-sent within two ticks", function () {
  const h = fresh();
  h.tickW(20);
  assert.equal(h.state.mode, "div");
  const n = h.g1Sets().length;
  h.setG1(false); // reboot: relay comes back off
  h.tickW(2);
  assert.equal(h.g1(), true);
  assert.equal(h.g1Sets().length, n + 1, "one re-send, not a stream");
});

test("geyser 1 switched on in the app while geyser 2 heats: geyser 2 opens, OFF re-sent, then resumes", function () {
  const h = inStagG2();
  h.setG1(true);
  h.tickW(2);
  assert.equal(h.relay(), false, "interlock");
  assert.equal(h.g1(), false, "OFF re-sent at once, not after 60 s");
  h.tickW(16);
  assert.equal(h.relay(), true, "geyser 2 back after a fresh OFF + read-back and its 60 s off time");
  assert.equal(h.overlap(), true, "the app switch itself overlapped (outside the script's control)");
});

test("self-expiry order: geyser 2's ON always lapses before geyser 1's OFF", function () {
  const h = inStagG2();
  for (let i = 0; i < 100; i++) {
    h.run(1);
    if (h.relay()) {
      const g2End = h.state.sentMs + h.CONFIG.g2.toggleS * 1000;
      const g1End = h.state.g1SentMs + h.CONFIG.g1.offToggleS * 1000;
      assert.ok(g2End + 60000 <= g1End, "margin at tick " + i);
    }
  }
});

// ---- weekly pasteurisation of geyser 2 (solar counts; date in KVS) ------------------------

function pastDueFresh(over) {
  const h = fresh(Object.assign({ src: "idle", u: 0, uDiv: 0, want: 0, tEst: 57, tG2: 40 }, over || {}),
    { kvs: { g2c: JSON.stringify({ p: T0 - 8 * DAY, f: false }) } });
  h.setSys("14:00", T0);
  return h;
}

test("pasteurisation: not reached for 7 days -> geyser 2 alone, forced, until 60 °C", function () {
  const h = pastDueFresh();
  h.tickW(5);
  assert.equal(h.state.mode, "past");
  assert.equal(h.relay(), true);
  assert.equal(h.g1(), false);
  assert.equal(h.httpStatus().force, true);
  h.setStatus(status({ src: "g2past", u: 100, want: 0, tEst: 57, tG2: 60.2 }));
  h.tickW(2);
  assert.equal(h.state.mode, "idle");
  assert.equal(h.relay(), false);
  assert.equal(h.state.pastTs, T0);
  assert.equal(JSON.parse(h.kvs.g2c).p, T0);
  safe(h);
});

test("pasteurisation yields to geyser 1's minimum", function () {
  const h = pastDueFresh({ need: true, tEst: 50 });
  h.tickW(5);
  assert.equal(h.relay(), false);
  assert.equal(h.g1(), true);
});

test("pasteurisation without reaching 60 °C in 5 h: g2past fault, retried tomorrow", function () {
  const h = pastDueFresh();
  h.run(4600);
  assert.ok(h.state.faultText.indexOf("g2past") !== -1, h.state.faultText);
  assert.equal(h.state.mode, "idle");
  assert.equal(h.relay(), false);
  assert.equal(h.state.pastTs, T0 - 6 * DAY);
  assert.equal(h.overlap(), false);
});

test("geyser 2 at 60 °C on solar restarts the week: no grid pasteurisation (persisted hourly)", function () {
  const h = fresh({ tG2: 61 }, { kvs: { g2c: JSON.stringify({ p: T0 - 3 * DAY, f: false }) } });
  h.run(3);
  assert.equal(h.state.pastTs, T0);
  assert.equal(JSON.parse(h.kvs.g2c).p, T0, "written at once");
  const sets = h.calls.filter((c) => c.method === "KVS.Set").length;
  h.setSys("12:30", T0 + 1800);
  h.run(5);
  assert.equal(h.calls.filter((c) => c.method === "KVS.Set").length, sets, "no rewrite within the hour");
  h.setSys("13:01", T0 + 3700);
  h.run(2);
  assert.equal(JSON.parse(h.kvs.g2c).p, T0 + 3700, "hourly while hot");
  // six days later (inside the week since the last solar 60 °C): not due
  h.setStatus(status({ tG2: 50, want: 0 }));
  h.setSys("14:00", T0 + 3700 + 6 * DAY);
  h.run(10);
  assert.notEqual(h.state.mode, "past");
});

test("the pasteurisation date survives a restart (KVS)", function () {
  const a = fresh({ tG2: 61 });
  a.run(3);
  const b = fresh({ tG2: 45 }, { kvs: a.kvs });
  b.setSys("12:00", T0 + 2 * DAY);
  b.run(3);
  assert.equal(b.state.pastTs, T0, "restored, not restarted");
});

test("unknown pasteurisation history starts the week now and is persisted", function () {
  const h = fresh();
  h.run(3);
  assert.equal(h.state.pastTs, T0);
  assert.equal(JSON.parse(h.kvs.g2c).p, T0);
});

test("KVS write failing: kvs fault published, retried once a minute", function () {
  const h = fresh({ tG2: 61 });
  h.setKvsSetOk(false);
  h.run(25);
  const sets = h.calls.filter((c) => c.method === "KVS.Set").length;
  assert.ok(sets >= 1 && sets <= 3, "KVS.Set " + sets);
  const texts = h.calls.filter((c) => c.method === "Text.Set").map((c) => c.params.value);
  assert.ok(texts.some((t) => t.indexOf("kvs") !== -1), JSON.stringify(texts));
  h.setKvsSetOk(true);
  h.run(20);
  assert.equal(JSON.parse(h.kvs.g2c).p, T0);
});

test("outside the afternoon window no pasteurisation runs", function () {
  const h = pastDueFresh();
  h.setSys("09:00", T0);
  h.run(5);
  assert.notEqual(h.state.mode, "past");
});
