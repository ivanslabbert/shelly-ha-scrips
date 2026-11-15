const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { strip, topLevelProblems } = require("./strip");

const ROOT = path.join(__dirname, "..");
const SCRIPTS = [
  "pid-controller/pid-controller.js",
  "solar-diverter/solar-diverter.js",
  "geyser-controller/geyser-controller.js",
  "house-diverter/house-diverter.js",
  "em-diverter/em-diverter.js",
  "g2-controller/g2-controller.js",
];

for (const rel of SCRIPTS) {
  const src = fs.readFileSync(path.join(ROOT, rel), "utf8");

  test(rel + " follows mJS top-level/hoisting and syntax rules", function () {
    assert.deepEqual(topLevelProblems(src), []);
  });

  test(rel + " stripped build is still valid and passes the same checks", function () {
    const out = strip(src);
    assert.ok(out.length < src.length);
    assert.deepEqual(topLevelProblems(out), []);
    // Parses as a function body (syntax check) without running it.
    assert.doesNotThrow(function () {
      new Function("Shelly", "Timer", "print", "HTTPServer", out);
    });
  });
}

test("strip keeps // inside strings and removes real comments", function () {
  const out = strip('let a = "http://x/y"; // comment\n/* block */\nlet b = \'//\';\n');
  assert.equal(out, 'let a = "http://x/y";\nlet b = \'//\';\n');
});

test("top-level code before start() is rejected (no hoisting on Shelly)", function () {
  const bad = "function a() {}\na();\nfunction start() {}\nstart();\n";
  assert.ok(topLevelProblems(bad).some((p) => p.indexOf("no hoisting") !== -1));
});

test("calls inside top-level let initialisers are rejected", function () {
  const bad = "let x = {\n  y: f(1),\n};\nfunction f(v) { return v; }\nfunction start() {}\nstart();\n";
  assert.ok(topLevelProblems(bad).some((p) => p.indexOf("let initialiser") !== -1));
});

test("ES6 syntax mJS lacks is rejected", function () {
  const bad = "let f = (x) => x;\nfunction start() {}\nstart();\n";
  assert.ok(topLevelProblems(bad).some((p) => p.indexOf("arrow") !== -1));
});

test("house-diverter stripped build behaves like the source", function () {
  const { load, SRC_PATH } = require("../house-diverter/harness");
  const a = load();
  const b = load({ src: strip(fs.readFileSync(SRC_PATH, "utf8")) });
  assert.deepEqual(b.CONFIG, a.CONFIG);
  for (const h of [a, b]) {
    h.CONFIG.debug = false;
    h.setSys("12:00", 1794600000, 0);
    h.setPipe(40);
    h.setGrid(-1000);
    h.run(50);
  }
  assert.equal(b.state.u, a.state.u);
  assert.equal(b.state.tEst, a.state.tEst);
});

test("calibrate.buildCurve finds cut-off, full-on, and a monotonic curve", function () {
  const { buildCurve } = require("./calibrate");
  const rows = [
    { b: 10, dP: 5 }, { b: 20, dP: 8 }, { b: 30, dP: 200 }, { b: 40, dP: 700 },
    { b: 50, dP: 1300 }, { b: 60, dP: 1800 }, { b: 70, dP: 1990 }, { b: 80, dP: 2000 },
  ];
  const r = buildCurve(rows);
  assert.equal(r.cut, 20);
  assert.equal(r.full, 70);
  assert.deepEqual(r.curve, [[0, 20], [10, 30], [35, 40], [65, 50], [90, 60], [100, 70]]);
});

test("calibrate.buildCurve skips steps with no good measurement; median works", function () {
  const { buildCurve, median } = require("./calibrate");
  const r = buildCurve([
    { b: 20, dP: 3 }, { b: 30, dP: null }, { b: 40, dP: 900 }, { b: 60, dP: 1990 }, { b: 80, dP: 2000 },
  ]);
  assert.deepEqual(r.curve, [[0, 20], [45, 40], [100, 60]]);
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([4, 1, 3, 2]), 2.5);
});
