/**
 * rotation-engine-harness.mjs
 *
 * Shared fixtures and process-wide state for rotation-engine.test.mjs: the check
 * ledger, the model-id constants, the real-module compiler, the engage-deps
 * recorder and the walk clock.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const repoRoot = resolve(pkgRoot, "..", "..");
const tscBin = join(pkgRoot, "node_modules", "typescript", "bin", "tsc");
export const buildDir = join(repoRoot, ".rotation-build");

export const VENICE_MODEL = "deepseek-v4-pro-0813";
export const MAPPED_ID = "alpha/served";
export const GAMMA_ID = "gamma/served";
export const NOW = 1_000_000_000;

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

/** Compile the handler modules to CJS in buildDir and load them. */
export function loadModules() {
  rmSync(buildDir, { recursive: true, force: true });
  mkdirSync(buildDir, { recursive: true });

  const args = [
    tscBin,
    "--ignoreConfig",
    join(pkgRoot, "ring-lifecycle.ts"),
    join(pkgRoot, "key-ring.ts"),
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

  const require = createRequire(import.meta.url);
  return {
    rl: require(join(buildDir, "ring-lifecycle.js")),
    keyRing: require(join(buildDir, "key-ring.js")),
    log: require(join(buildDir, "log.js")),
  };
}

/** Engage deps recording every setModel + notify; setModel outcome by route. */
export function engageDeps(okByRoute = {}) {
  const calls = { setModel: [], notify: [] };
  return {
    calls,
    deps: {
      setModel: (provider, model) => {
        calls.setModel.push({ provider, model });
        return okByRoute[provider] ?? true;
      },
      notify: (text) => calls.notify.push(text),
    },
  };
}
