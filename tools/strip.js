#!/usr/bin/env node
// strip.js — prepare a Shelly mJS script for upload, and lint it for mJS limits.
//
//   node tools/strip.js house-diverter/house-diverter.js [more.js ...]
//     -> dist/house-diverter.min.js (comments, indentation and blank lines removed)
//
// The repo keeps the commented source; the stripped build is what goes on the
// device (smaller upload, less script memory). Lines are kept (no joining), so
// the result is still readable in the device's script editor.
//
// topLevelProblems(src) checks the rules the Node test harness cannot catch:
//   - NO HOISTING on Shelly: top level may only hold `let` declarations (with no
//     calls in their initialisers), `function` declarations, and one final
//     `start();` call, so every function exists before anything runs.
//   - No ES6+ syntax mJS lacks: =>, const, var, class, async/await, template
//     literals, ?., ??, spread.

const fs = require("fs");
const path = require("path");

// Walk the source once, classifying each char as code / string / comment.
// Returns { code, blanked }: `code` drops comments; `blanked` additionally
// replaces string contents with spaces (for token checks).
function scan(src) {
  let code = "";
  let blanked = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === "/" && d === "/") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && d === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== c) {
        if (src[j] === "\\") j++;
        if (src[j] === "\n") throw new Error("unterminated string at offset " + i);
        j++;
      }
      const lit = src.slice(i, j + 1);
      code += lit;
      blanked += c + " ".repeat(Math.max(0, lit.length - 2)) + c;
      i = j + 1;
      continue;
    }
    code += c;
    blanked += c;
    i++;
  }
  return { code: code, blanked: blanked };
}

function tidy(text) {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .join("\n");
}

function strip(src) {
  return tidy(scan(src).code) + "\n";
}

const FORBIDDEN = [
  [/=>/, "arrow function"],
  [/(^|[^\w.$])const\s/, "const"],
  [/(^|[^\w.$])var\s/, "var"],
  [/(^|[^\w.$])class\s/, "class"],
  [/(^|[^\w.$])(async|await)\s/, "async/await"],
  [/`/, "template literal"],
  [/\?\./, "optional chaining"],
  [/\?\?/, "nullish coalescing"],
  [/\.\.\./, "spread/rest"],
];

function topLevelProblems(src) {
  const problems = [];
  const s = scan(src);
  const lines = tidy(s.blanked).split("\n");

  for (const [re, name] of FORBIDDEN) {
    lines.forEach((l, k) => {
      if (re.test(l)) problems.push("line " + (k + 1) + ": " + name + " not supported by mJS");
    });
  }

  let depth = 0;
  let inLet = false;
  let starts = 0;
  lines.forEach((l, k) => {
    const atTop = depth === 0;
    if (atTop) {
      inLet = false;
      if (l === "start();") {
        starts++;
        if (k !== lines.length - 1) problems.push("line " + (k + 1) + ": start(); must be the last line");
      } else if (/^let\s/.test(l)) {
        inLet = true;
      } else if (!/^function\s+\w+\s*\(/.test(l)) {
        problems.push("line " + (k + 1) + ": top-level statement runs before all functions exist (no hoisting): " + l);
      }
    }
    if (inLet && /\w\s*\(/.test(l)) {
      problems.push("line " + (k + 1) + ": call inside a top-level let initialiser (no hoisting): " + l);
    }
    for (const ch of l) {
      if (ch === "{" || ch === "(" || ch === "[") depth++;
      else if (ch === "}" || ch === ")" || ch === "]") depth--;
    }
  });
  if (starts !== 1) problems.push("expected exactly one top-level start(); as the last line");
  if (depth !== 0) problems.push("unbalanced brackets");
  return problems;
}

function build(file, outDir) {
  const src = fs.readFileSync(file, "utf8");
  const problems = topLevelProblems(src);
  if (problems.length) {
    throw new Error(file + ":\n  " + problems.join("\n  "));
  }
  const out = strip(src);
  fs.mkdirSync(outDir, { recursive: true });
  const dest = path.join(outDir, path.basename(file, ".js") + ".min.js");
  fs.writeFileSync(dest, out);
  return { dest: dest, before: src.length, after: out.length };
}

module.exports = { scan, strip, topLevelProblems, build };

if (require.main === module) {
  const files = process.argv.slice(2);
  if (!files.length) {
    console.error("usage: node tools/strip.js <script.js> [...]");
    process.exit(2);
  }
  const outDir = path.join(__dirname, "..", "dist");
  let failed = false;
  for (const f of files) {
    try {
      const r = build(f, outDir);
      console.log(r.dest + "  " + r.before + " -> " + r.after + " bytes");
    } catch (e) {
      console.error(e.message);
      failed = true;
    }
  }
  process.exit(failed ? 1 : 0);
}
