#!/usr/bin/env node
// deploy.js — upload a script to a Shelly Gen2+ device over the local RPC API.
//
//   node tools/deploy.js <device-ip> <script.js> <name> [--no-start]
//
// Lints + strips the script (tools/strip.js), finds the slot by name (or creates
// it), stops it, uploads in 1024-byte chunks, enables "Run on startup", starts
// it, and prints the script's memory use. Node >= 18 (global fetch).

const fs = require("fs");
const { strip, topLevelProblems } = require("./strip");

async function rpc(ip, method, params) {
  const res = await fetch("http://" + ip + "/rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: 1, method: method, params: params || {} }),
  });
  const j = await res.json();
  if (j.error) {
    const e = new Error(method + ": " + j.error.message + " (" + j.error.code + ")");
    e.code = j.error.code;
    throw e;
  }
  return j.result;
}

async function deploy(ip, file, name, start) {
  const src = fs.readFileSync(file, "utf8");
  const problems = topLevelProblems(src);
  if (problems.length) throw new Error("lint failed:\n  " + problems.join("\n  "));
  const code = strip(src);

  const list = await rpc(ip, "Script.List");
  let slot = list.scripts.find((s) => s.name === name);
  let id = slot ? slot.id : (await rpc(ip, "Script.Create", { name: name })).id;
  if (slot && slot.running) await rpc(ip, "Script.Stop", { id: id });

  const CHUNK = 1024;
  for (let i = 0; i < code.length; i += CHUNK) {
    await rpc(ip, "Script.PutCode", { id: id, code: code.slice(i, i + CHUNK), append: i > 0 });
  }
  await rpc(ip, "Script.SetConfig", { id: id, config: { enable: true } });
  if (start) await rpc(ip, "Script.Start", { id: id });
  const st = await rpc(ip, "Script.GetStatus", { id: id });
  return { id: id, bytes: code.length, status: st };
}

module.exports = { rpc, deploy };

if (require.main === module) {
  const [ip, file, name] = process.argv.slice(2);
  if (!ip || !file || !name) {
    console.error("usage: node tools/deploy.js <device-ip> <script.js> <name> [--no-start]");
    process.exit(2);
  }
  const start = process.argv.indexOf("--no-start") === -1;
  deploy(ip, file, name, start)
    .then((r) => console.log(JSON.stringify(r)))
    .catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
}
