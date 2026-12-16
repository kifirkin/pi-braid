/**
 * ring-health-harness.mjs
 *
 * Shared fixtures and process-wide state for ring-health.test.mjs: the check
 * ledger, the real-module compiler, the scratch case helpers, the state-file
 * writer, the hash and wall-clock duplicates, and the child-process readers.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const repoRoot = resolve(pkgRoot, "..", "..");
const tscBin = join(pkgRoot, "node_modules", "typescript", "bin", "tsc");
export const buildDir = join(repoRoot, ".ring-health-build");

let failures = 0;
let total = 0;
export function check(name, cond, extra) {
  total++;
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}${extra ? " (" + extra + ")" : ""}`);
  }
}

export function loadModules() {
  rmSync(buildDir, { recursive: true, force: true });
  mkdirSync(buildDir, { recursive: true });
  const args = [
    tscBin,
    "--ignoreConfig",
    join(pkgRoot, "ring-health.ts"),
    join(pkgRoot, "route-state.ts"),
    join(pkgRoot, "key-ring.ts"),
    join(pkgRoot, "virtual-router.ts"),
    join(pkgRoot, "log.ts"),
    "--outDir",
    buildDir,
    "--module",
    "commonjs",
    "--target",
    "ES2022",
    "--lib",
    "ES2022",
    "--strict",
    "--esModuleInterop",
    "--skipLibCheck",
    "--forceConsistentCasingInFileNames",
    "--types",
    "node",
  ];
  const tsc = spawnSync("node", args, { cwd: pkgRoot, encoding: "utf-8" });
  if (tsc.status !== 0) {
    console.error(
      "tsc emit failed:\n" + (tsc.stdout || "") + (tsc.stderr || ""),
    );
    process.exit(1);
  }
  if (!process.env.PI_BRAID_PROVIDER_QUIET && tsc.stdout)
    console.log(tsc.stdout.trim());
  const require = createRequire(import.meta.url);
  return {
    ringHealth: require(join(buildDir, "ring-health.js")),
    log: require(join(buildDir, "log.js")),
    keyRing: require(join(buildDir, "key-ring.js")),
    // The renderer consumes this module's death gate; the currency cases below
    // compare the marker against that gate rather than restating its rule.
    virtualRouter: require(join(buildDir, "virtual-router.js")),
  };
}

/** Duplicate of key-ring.ts hashKey (stable persisted identity). */
export function hashKey(key) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < key.length; i++) {
    const ch = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * Duplicate of ring-health.ts formatLocalTime (local wall clock, deterministic
 * across hosts). The rendering cases compare a timestamp the reader wrote with
 * the same wall clock read back through Date.
 */
export function localTime(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    ` ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

/**
 * Child that binds the notify sink, reads ONE provider's ring from RH_DIR and
 * prints { out, lines }. A fresh process means a fresh diagnostic throttle, so
 * the "exactly one" claim is per-file rather than per-run.
 */
const READ_CHILD = `
const path = require("node:path");
const rh = require(path.join(process.env.RH_BUILD_DIR, "ring-health.js"));
const log = require(path.join(process.env.RH_BUILD_DIR, "log.js"));
const lines = [];
log.setProvidersLogSink((m) => lines.push(String(m)));
let out;
try {
  out = rh.ringHealth(process.env.RH_PROVIDER, { stateDir: process.env.RH_DIR });
} catch (e) {
  out = { threw: String((e && e.message) || e) };
}
process.stdout.write(JSON.stringify({ out, lines }));
`;

/** Same child, reading twice: pins that a hot loop stays at ONE diagnostic. */
export const REREAD_CHILD = `
const path = require("node:path");
const rh = require(path.join(process.env.RH_BUILD_DIR, "ring-health.js"));
const log = require(path.join(process.env.RH_BUILD_DIR, "log.js"));
const lines = [];
log.setProvidersLogSink((m) => lines.push(String(m)));
for (let i = 0; i < 3; i++) rh.ringHealth(process.env.RH_PROVIDER, { stateDir: process.env.RH_DIR });
process.stdout.write(JSON.stringify({ lines }));
`;

function childEnv(extra = {}) {
  return { ...process.env, RH_BUILD_DIR: buildDir, ...extra };
}

export function readViaChild(provider, dir, script = READ_CHILD) {
  const res = spawnSync("node", ["-e", script], {
    env: childEnv({ RH_PROVIDER: provider, RH_DIR: dir }),
    encoding: "utf-8",
  });
  if (res.status !== 0)
    throw new Error(`ring-health child failed: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

export function getCheckCounts() {
  return { total, failures };
}

export function createCaseHelpers(scratch) {
  const caseDir = (name) => {
    const dir = join(scratch, name);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const writeRing = (dir, provider, doc) => {
    const file = join(dir, `.key-ring-state-${provider}.json`);
    writeFileSync(
      file,
      typeof doc === "string" ? doc : JSON.stringify(doc, null, 2),
    );
    return file;
  };
  return { caseDir, writeRing };
}

// The death window as index.ts resolves it (no `braid.providers.probeFreshnessMs`
// in settings ⇒ the default) plus a fixed clock, so the currency cases
// below are exact instead of wall-clock dependent.
export const FRESHNESS_MS = 900_000;

// The window the rendering and order cases pass keeps every fixture death in
// force, so the pre-marker text is pinned byte for byte; the currency cases
// build their own window.
export const inForce = { freshnessMs: FRESHNESS_MS, now: 5 };
