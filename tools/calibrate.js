#!/usr/bin/env node
// calibrate.js — measure the 0-10V dimmer + phase-angle regulator power curve.
//
//   node tools/calibrate.js [dimmerIp] [emIp] [flatIp]    (defaults .23 .21 .22)
//
// Best run with most household load off (and geyser 1 able to heat, i.e. its
// thermostat closed). The tool:
//   1. PAUSES the controllers: disables the Script.Start watchdog schedules on
//      the dimmer and the flat Mini, stops both scripts, switches the flat off.
//   2. For each brightness: OFF reading, ON reading, OFF reading. The step's
//      power is ON minus the mean of the two OFFs. If the two OFFs differ by more
//      than BASELINE_TOL_W, another load changed mid-step: the pair is discarded
//      and repeated. The median of REPEATS good pairs is kept.
//   3. RESTORES everything (schedules on, scripts started) even if it aborts.
// Every ON uses toggle_after, so the regulator turns itself off if this dies.
// Safety: geyser 2's relay (.24) must stay OFF (its element has an earth fault,
// 2026-11-15) and geyser 1's contactor (.25) must be ON; checked before every step.
// Prints the table and an `out.curve` to paste into house-diverter.js CONFIG.

const DIMMER = process.argv[2] || "192.168.1.23";
const EM = process.argv[3] || "192.168.1.21";
const FLAT = process.argv[4] || "192.168.1.22";
const G1 = "192.168.1.25"; // geyser 1 contactor: must be on
const G2 = "192.168.1.24"; // geyser 2 contactor: must be OFF
const STEPS = [10, 20, 21, 22, 23, 24, 25, 26, 27, 28, 30, 32, 36, 40, 44, 48, 52, 56, 60, 70, 80, 90, 100];
const SETTLE_ON_MS = 8000;
const SETTLE_OFF_MS = 6000;
const SAMPLES = 3;
const REPEATS = 2;
const MAX_TRIES = 5;
const BASELINE_TOL_W = 150;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(ip, path) {
  const r = await fetch("http://" + ip + "/rpc/" + path);
  return r.json();
}

async function post(ip, method, params) {
  const r = await fetch("http://" + ip + "/rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: 1, method: method, params: params }),
  });
  return r.json();
}

async function light(on, b) {
  const q = on ? "on=true&brightness=" + b + "&transition_duration=0.5&toggle_after=60"
    : "on=false&transition_duration=0.5";
  return get(DIMMER, "Light.Set?id=0&" + q);
}

async function gridAvg() {
  let sum = 0;
  for (let i = 0; i < SAMPLES; i++) {
    sum += (await get(EM, "EM1.GetStatus?id=0")).act_power;
    if (i < SAMPLES - 1) await sleep(1000);
  }
  return sum / SAMPLES;
}

// ---- pause / restore the controllers ---------------------------------------

async function watchdogJobs(ip) {
  const l = await get(ip, "Schedule.List");
  return (l.jobs || []).filter((j) => (j.calls || []).some((c) => c.method === "Script.Start"));
}

async function pause() {
  const saved = [];
  for (const ip of [DIMMER, FLAT]) {
    for (const j of await watchdogJobs(ip)) {
      if (j.enable) {
        await post(ip, "Schedule.Update", { id: j.id, enable: false });
        saved.push({ ip: ip, id: j.id });
      }
    }
    await get(ip, "Script.Stop?id=1");
  }
  await get(FLAT, "Switch.Set?id=0&on=false");
  await light(false);
  return saved;
}

// Only geyser 1 may be on the regulator.
async function checkContactors() {
  const g2 = await get(G2, "Switch.GetStatus?id=0");
  if (g2.output !== false) {
    await light(false).catch(() => {});
    throw new Error("geyser 2 relay is ON — aborted (its element must not be energised)");
  }
  const g1 = await get(G1, "Switch.GetStatus?id=0");
  if (g1.output !== true) throw new Error("geyser 1 contactor (.25) is off — aborted");
}

// Make sure nothing restarted the flat controller mid-sweep.
async function ensurePaused() {
  const st = await get(FLAT, "Script.GetStatus?id=1").catch(() => ({}));
  if (st.running) {
    console.log("  (flat controller restarted — stopping it again)");
    await get(FLAT, "Script.Stop?id=1");
    await get(FLAT, "Switch.Set?id=0&on=false");
    return false;
  }
  return true;
}

async function restore(saved) {
  await light(false).catch(() => {});
  for (const s of saved) await post(s.ip, "Schedule.Update", { id: s.id, enable: true }).catch(() => {});
  for (const ip of [DIMMER, FLAT]) await get(ip, "Script.Start?id=1").catch(() => {});
  console.log("controllers restored");
}

// ---- measurement -------------------------------------------------------------

function median(a) {
  const s = a.slice().sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

async function measureStep(b, offBefore) {
  const good = [];
  let off0 = offBefore;
  for (let t = 0; t < MAX_TRIES && good.length < REPEATS; t++) {
    const clean = await ensurePaused();
    await checkContactors();
    await light(true, b);
    await sleep(SETTLE_ON_MS);
    const pOn = await gridAvg();
    await light(false);
    await sleep(SETTLE_OFF_MS);
    const off1 = await gridAvg();
    const drift = Math.abs(off1 - off0);
    const dP = pOn - (off0 + off1) / 2;
    if (clean && drift <= BASELINE_TOL_W) {
      good.push(dP);
    } else {
      console.log("  b=" + b + "% discarded (baseline moved " + Math.round(drift) + " W)");
    }
    off0 = off1;
  }
  return { dP: good.length ? median(good) : null, lastOff: off0, n: good.length };
}

// Pure: raw [{b, dP}] -> curve [[demand %, brightness %], ...].
function buildCurve(rows) {
  const ok = rows.filter((r) => typeof r.dP === "number");
  const pmax = Math.max.apply(null, ok.map((r) => r.dP));
  const pts = ok.map((r) => ({ b: r.b, f: Math.max(0, r.dP / pmax) }));
  const firstOn = pts.find((p) => p.f >= 0.02);
  const full = pts.find((p) => p.f >= 0.98);
  // Cut-off: the last step that still produced (almost) nothing.
  const below = pts.filter((p) => p.b < firstOn.b);
  const cut = below.length ? below[below.length - 1].b : firstOn.b;
  const curve = [[0, cut]];
  let last = 0;
  for (const p of pts) {
    if (p.b <= cut || p.b >= full.b) continue;
    const d = Math.round(p.f * 1000) / 10;
    if (d > last + 0.5) {
      curve.push([d, p.b]);
      last = d;
    }
  }
  curve.push([100, full.b]);
  return { pmax: pmax, cut: cut, full: full.b, curve: curve };
}

async function main() {
  await checkContactors();
  const saved = await pause();
  console.log("controllers paused; sweeping " + STEPS.length + " steps");
  const rows = [];
  try {
    await sleep(SETTLE_OFF_MS);
    let off = await gridAvg();
    for (const b of STEPS) {
      const m = await measureStep(b, off);
      off = m.lastOff;
      rows.push({ b: b, dP: m.dP === null ? null : Math.round(m.dP), n: m.n });
      console.log("b=" + b + "%  dP=" + (m.dP === null ? "n/a" : Math.round(m.dP) + " W") + "  (" + m.n + " good)");
      const best = Math.max.apply(null, rows.filter((r) => r.dP !== null).map((r) => r.dP));
      if (b >= 70 && best > 500 && m.dP !== null && m.dP < 0.3 * best) {
        throw new Error("power collapsed at " + b + "% — geyser 1 thermostat probably cut out; retry when it is cooler");
      }
    }
  } finally {
    await restore(saved);
  }
  const res = buildCurve(rows);
  console.log(JSON.stringify({ rows: rows, result: res }));
  console.log("\nPaste into house-diverter.js CONFIG.out.curve:\n  curve: " + JSON.stringify(res.curve) + ",");
}

module.exports = { buildCurve, median };

if (require.main === module) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
