/**
 * route-walk-classes-harness.mjs
 *
 * Shared fixtures and process-wide state for route-walk-classes.test.mjs:
 * constants, the check ledger, the real-module compiler, the pi-core boundary
 * fakes, the event builders, the walk clock and the providers log sink.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const tscBin = join(pkgRoot, "node_modules", "typescript", "bin", "tsc");

export const SHARED_MODEL = "shared/walk-model";
export const NOW = 1_700_000_000_000;
export const FRESHNESS_MS = 900_000;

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

export function getCheckCounts() {
  return { total, failures };
}

let nowMs = NOW;
export const getNowMs = () => nowMs;
export const setNowMs = (value) => {
  nowMs = value;
};

/** Compile the real handler modules to CJS in buildDir and load them. */
export function loadModules(buildDir) {
  mkdirSync(buildDir, { recursive: true });
  const args = [
    tscBin,
    "--ignoreConfig",
    join(pkgRoot, "ring-lifecycle.ts"),
    join(pkgRoot, "key-ring.ts"),
    join(pkgRoot, "log.ts"),
    join(pkgRoot, "route-state.ts"),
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
  const require = createRequire(import.meta.url);
  return {
    rl: require(join(buildDir, "ring-lifecycle.js")),
    keyRing: require(join(buildDir, "key-ring.js")),
    log: require(join(buildDir, "log.js")),
    rs: require(join(buildDir, "route-state.js")),
  };
}

/** Engage deps recording every setModel/probe/notify; setModel always OK. */
export function engageDeps() {
  const calls = { setModel: [], probe: [], notify: [] };
  return {
    calls,
    deps: {
      setModel: (provider, model) => {
        calls.setModel.push({ provider, model });
        return true;
      },
      notify: (text) => calls.notify.push(text),
    },
    probeDeps: {
      probe: (source, modelId) => {
        calls.probe.push({ source, modelId });
        return true;
      },
      setModel: (provider, model) => {
        calls.setModel.push({ provider, model });
        return true;
      },
      notify: (text) => calls.notify.push(text),
    },
  };
}

export const readIfExists = (path) =>
  existsSync(path) ? readFileSync(path, "utf8") : null;

const logLines = [];
export function installLogSink(log) {
  log.setProvidersLogSink((message, type) => logLines.push({ message, type }));
}
export const getLogLines = () => logLines;
export const shapeSkipLines = () =>
  logLines.filter(
    (l) =>
      l.message.includes("rejected this request") &&
      l.message.includes("passed over"),
  );

export const deathEvent = (provider, model, errorMessage) => ({
  message: { provider, model, stopReason: "error", errorMessage },
});
export const shapeEvent = (provider, model, status) =>
  deathEvent(provider, model, `${status} request rejected by the provider`);
export const keyEvent = (provider, model) =>
  deathEvent(provider, model, "403 no quota left");
