import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { defaultConfig } from "../config.mjs";
import { ocrBinaryPath } from "../perception/perception.mjs";
import {
  STATUS_FILE,
  buildControllerStatus,
  providerHost,
  writeControllerStatusFile,
} from "../status.mjs";

const CONTROLLER_DIR = fileURLToPath(new URL("../", import.meta.url));
const CLI = join(CONTROLLER_DIR, "cli.mjs");

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "jev-controller-status-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function baseEnv(root) {
  return { HOME: root, BRAID_HOME: root, PATH: "" };
}

function jsonl(entries) {
  return (
    entries
      .map((entry) =>
        typeof entry === "string" ? entry : JSON.stringify(entry),
      )
      .join("\n") + "\n"
  );
}

function writeRun(dir, name, lines) {
  const file = join(dir, name);
  writeFileSync(file, jsonl(lines));
  return file;
}

function writeFixtureRuns(dir) {
  const runA = writeRun(dir, "run-a.jsonl", [
    {
      at: 10,
      type: "decision",
      outcome: "act",
      provider: "agent-zero",
      model: "jev-latest",
    },
    { at: 20, type: "execute", status: "executed" },
    { at: 30, type: "refused", reason: "safety_floor_forbidden_label" },
    { at: 40, type: "refused", reason: "outcome_not_act" },
    { at: 45, type: "refused", reason: "outcome_not_act" },
    { at: 50, type: "verify", verified: true },
    { at: 60, type: "verify", verified: false },
    { at: 70, type: "execute", status: "failed" },
    "{not valid json",
  ]);
  const runB = writeRun(dir, "run-b.jsonl", [
    {
      at: 200,
      type: "decision",
      outcome: "act",
      provider: "venice",
      model: "jev-legacy",
    },
    {
      at: 150,
      type: "decision",
      outcome: "stop",
      provider: "agent-zero",
      model: "jev-latest",
    },
  ]);
  writeFileSync(
    join(dir, "notes.jsonl.bak"),
    jsonl([{ at: 1, type: "decision" }]),
  );
  writeFileSync(join(dir, "plain.txt"), "not a run\n");
  mkdirSync(join(dir, "sub.jsonl"));
  symlinkSync(runA, join(dir, "symlink.jsonl"));
  utimesSync(runA, new Date(1000 * 1000), new Date(1000 * 1000));
  utimesSync(runB, new Date(2000 * 1000), new Date(2000 * 1000));
  return { runA, runB };
}

test("snapshot shape and counts over fixture runs", () => {
  withTempDir((root) => {
    const runsDir = join(root, "runs");
    mkdirSync(runsDir);
    const { runA, runB } = writeFixtureRuns(runsDir);
    const env = baseEnv(root);
    const snapshot = buildControllerStatus({
      env,
      runsDir,
      now: 12345,
      zshenvText: "",
      swiftcPathEnv: "",
      ocrCacheRoot: join(root, "no-ocr-cache"),
    });

    assert.equal(snapshot.generatedAt, 12345);
    const controller = snapshot.controller;
    assert.equal(
      controller.configPath,
      resolve(root, "controller", "config.json"),
    );
    assert.equal(controller.exists, false);
    assert.equal(controller.liveEnabled, false);
    assert.deepEqual(controller.ocr, { mode: "accurate", persistent: false });
    assert.deepEqual(controller.loop, {
      maxSteps: 40,
      maxConsecutiveRefusals: 4,
    });
    assert.deepEqual(controller.thresholds, {
      stopAt: 0.8,
      rePerceiveAt: 0.4,
      confirmBelow: 0.35,
      escalateSafeBelow: 0.55,
      minActionProb: 0.25,
      disagreementLimit: 3,
    });
    assert.equal(controller.providers.length, 2);
    for (const provider of controller.providers) {
      assert.deepEqual(Object.keys(provider).sort(), [
        "host",
        "id",
        "keyPresent",
        "model",
      ]);
      assert.equal(typeof provider.keyPresent, "boolean");
      assert.equal(provider.keyPresent, false);
    }
    assert.equal(controller.providers[0].id, "agent-zero");
    assert.equal(controller.providers[0].host, "llm.agent-zero.ai");
    assert.equal(controller.providers[1].host, "api.venice.ai");
    assert.equal(
      controller.safety.forbiddenLabelWords,
      defaultConfig().safety.forbiddenLabelWords.length,
    );
    assert.equal(
      controller.safety.forbiddenTextPatterns,
      defaultConfig().safety.forbiddenTextPatterns.length,
    );

    const runs = snapshot.runs;
    assert.equal(runs.dir, resolve(runsDir));
    assert.equal(runs.exists, true);
    assert.equal(runs.count, 2);
    assert.equal(runs.bytes, statSync(runA).size + statSync(runB).size);
    assert.equal(runs.entries, 10);
    assert.equal(runs.decisions, 3);
    assert.equal(runs.executed, 1);
    assert.equal(runs.refused, 1);
    assert.equal(runs.witnesses, 2);
    assert.equal(runs.failed, 1);
    assert.equal(runs.verified, 1);
    assert.equal(runs.unverified, 1);
    assert.equal(runs.malformed, 1);
    assert.equal(runs.readErrors, 0);
    assert.deepEqual(runs.providers, ["agent-zero", "venice"]);
    assert.deepEqual(runs.models, ["jev-latest", "jev-legacy"]);
    assert.equal(runs.latestAt, 200);
    assert.equal(runs.latestRunId, "run-b");

    assert.equal(typeof snapshot.helpers.swiftc, "boolean");
    assert.equal(snapshot.helpers.swiftc, false);
    assert.equal(typeof snapshot.helpers.ocrBinaryCached, "boolean");
    assert.equal(snapshot.helpers.ocrBinaryCached, false);
  });
});

test("witness and refused stay separate counts", () => {
  withTempDir((root) => {
    const runsDir = join(root, "runs");
    mkdirSync(runsDir);
    writeRun(runsDir, "only.jsonl", [
      { at: 1, type: "refused", reason: "outcome_not_act" },
      { at: 2, type: "refused", reason: "outcome_not_act" },
      { at: 3, type: "refused", reason: "safety_floor_forbidden_label" },
    ]);
    const snapshot = buildControllerStatus({
      env: baseEnv(root),
      runsDir,
      zshenvText: "",
      swiftcPathEnv: "",
      ocrCacheRoot: join(root, "cache"),
    });
    assert.equal(snapshot.runs.witnesses, 2);
    assert.equal(snapshot.runs.refused, 1);
    assert.equal(snapshot.runs.refused + snapshot.runs.witnesses, 3);
  });
});

test("runs dir authored in the loop's decision shape populates providers and models", () => {
  withTempDir((root) => {
    const runsDir = join(root, "runs");
    mkdirSync(runsDir);
    writeRun(runsDir, "run-routed.jsonl", [
      {
        at: 10,
        type: "decision",
        frameSeq: 0,
        outcome: "act",
        action: "click_element",
        target: "e1",
        reason: "model_choice",
        provider: "venice",
        model: "jev-1-16-0",
        probabilities: { click_element: 0.94, stop: 0.06 },
      },
      { at: 20, type: "execute", status: "executed", kind: "click_element" },
      {
        at: 30,
        type: "confirm",
        id: "confirm-0123456789abcdef",
        accepted: true,
        intentId: "confirm-0123456789abcdef",
        provider: "venice",
        model: "jev-1-16-0",
        probabilities: { click_element: 0.94, stop: 0.06 },
      },
      {
        at: 40,
        type: "decision",
        frameSeq: 2,
        outcome: "stop",
        action: "stop",
        target: null,
        reason: "goal_reached",
        provider: "agent-zero",
        model: "jev-latest",
        probabilities: { click_element: 0.01, stop: 0.99 },
      },
      { at: 50, type: "decision", outcome: "stop", action: "stop" },
      { at: 60, type: "refused", reason: "outcome_not_act" },
    ]);
    const snapshot = buildControllerStatus({
      env: baseEnv(root),
      runsDir,
      zshenvText: "",
      swiftcPathEnv: "",
      ocrCacheRoot: join(root, "cache"),
    });
    const runs = snapshot.runs;
    assert.equal(runs.count, 1);
    assert.equal(runs.malformed, 0);
    assert.equal(runs.decisions, 3);
    assert.equal(runs.executed, 1);
    assert.equal(runs.witnesses, 1);
    assert.deepEqual(runs.providers, ["agent-zero", "venice"]);
    assert.deepEqual(runs.models, ["jev-1-16-0", "jev-latest"]);
    assert.equal(runs.latestAt, 60);
  });
});

test("missing runs directory and missing config path yield zeros without throwing", () => {
  withTempDir((root) => {
    const missingConfig = join(root, "missing-config.json");
    const missingRuns = join(root, "missing-runs");
    const snapshot = buildControllerStatus({
      env: baseEnv(root),
      configPath: missingConfig,
      runsDir: missingRuns,
      now: 99,
      zshenvText: "",
      swiftcPathEnv: "",
      ocrCacheRoot: join(root, "cache"),
    });
    assert.equal(snapshot.controller.exists, false);
    assert.equal(snapshot.controller.configPath, resolve(missingConfig));
    assert.equal(snapshot.controller.thresholds.stopAt, 0.8);
    const runs = snapshot.runs;
    assert.equal(runs.dir, resolve(missingRuns));
    assert.equal(runs.exists, false);
    assert.equal(runs.count, 0);
    assert.equal(runs.bytes, 0);
    assert.equal(runs.entries, 0);
    assert.equal(runs.decisions, 0);
    assert.equal(runs.executed, 0);
    assert.equal(runs.refused, 0);
    assert.equal(runs.witnesses, 0);
    assert.equal(runs.failed, 0);
    assert.equal(runs.verified, 0);
    assert.equal(runs.unverified, 0);
    assert.deepEqual(runs.providers, []);
    assert.deepEqual(runs.models, []);
    assert.equal(runs.latestAt, null);
    assert.equal(runs.latestRunId, null);
    assert.equal(runs.malformed, 0);
    assert.equal(runs.readErrors, 0);
  });
});

test("entry counting keeps the last 200 entries and the last 1 MiB tail", () => {
  withTempDir((root) => {
    const runsDir = join(root, "runs");
    mkdirSync(runsDir);
    const many = [];
    for (let i = 0; i < 250; i++) {
      many.push({
        at: i,
        type: "decision",
        provider: "agent-zero",
        model: "jev-latest",
      });
    }
    writeRun(runsDir, "many.jsonl", many);

    const big = [];
    big.push({ at: 1, type: "refused", reason: "outcome_not_act" });
    const pad = "x".repeat(6000);
    for (let i = 0; i < 250; i++) {
      big.push({
        at: 1000 + i,
        type: "decision",
        provider: "agent-zero",
        model: "jev-latest",
        pad,
      });
    }
    writeRun(runsDir, "big.jsonl", big);

    const snapshot = buildControllerStatus({
      env: baseEnv(root),
      runsDir,
      zshenvText: "",
      swiftcPathEnv: "",
      ocrCacheRoot: join(root, "cache"),
    });
    const runs = snapshot.runs;
    assert.equal(runs.count, 2);
    assert.ok(runs.bytes > 1024 * 1024);
    // many.jsonl: 250 entries sliced to the last 200. big.jsonl: the early
    // witness line falls outside the 1 MiB tail, entries stay within the
    // per-file 200 cap and the partial head line is dropped, not malformed.
    assert.equal(runs.entries > 200 && runs.entries <= 400, true);
    assert.equal(runs.witnesses, 0);
    assert.equal(runs.malformed, 0);
    assert.equal(runs.decisions >= 200, true);
    assert.ok(runs.latestAt >= 1000 + 250 - 2);

    const manyOnly = join(root, "many-only");
    mkdirSync(manyOnly);
    writeRun(manyOnly, "many.jsonl", many);
    const single = buildControllerStatus({
      env: baseEnv(root),
      runsDir: manyOnly,
      zshenvText: "",
      swiftcPathEnv: "",
      ocrCacheRoot: join(root, "cache"),
    });
    assert.equal(single.runs.entries, 200);
    assert.equal(single.runs.decisions, 200);
  });
});

test("custom config file supplies thresholds, loop, ocr and provider host", () => {
  withTempDir((root) => {
    const configPath = join(root, "custom-config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        thresholds: { stopAt: 0.95 },
        loop: { maxSteps: 7 },
        ocr: { mode: "fast", persistent: true },
        live: { enabled: true },
        providers: [
          {
            id: "alpha",
            baseUrl: "https://alpha.example:8443/v1",
            model: "m-alpha",
            keyEnv: "JEV_TEST_ALPHA_KEY",
          },
          {
            id: "beta",
            baseUrl: "https://beta.example/v1",
            model: "m-beta",
            keyEnv: "JEV_TEST_BETA_KEY",
          },
        ],
      }),
    );
    const snapshot = buildControllerStatus({
      env: baseEnv(root),
      configPath,
      runsDir: join(root, "runs"),
      now: 7,
      zshenvText: "",
      swiftcPathEnv: "",
      ocrCacheRoot: join(root, "cache"),
    });
    const controller = snapshot.controller;
    assert.equal(controller.configPath, resolve(configPath));
    assert.equal(controller.exists, true);
    assert.equal(controller.liveEnabled, true);
    assert.equal(controller.thresholds.stopAt, 0.95);
    assert.equal(controller.thresholds.rePerceiveAt, 0.4);
    assert.equal(controller.loop.maxSteps, 7);
    assert.equal(controller.loop.maxConsecutiveRefusals, 4);
    assert.deepEqual(controller.ocr, { mode: "fast", persistent: true });
    assert.deepEqual(
      controller.providers.map((p) => [p.id, p.model, p.host]),
      [
        ["alpha", "m-alpha", "alpha.example:8443"],
        ["beta", "m-beta", "beta.example"],
      ],
    );
  });
});

test("provider key presence is a boolean and the key value never enters the snapshot", () => {
  withTempDir((root) => {
    const configPath = join(root, "custom-config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        providers: [
          {
            id: "alpha",
            baseUrl: "https://alpha.example/v1",
            model: "m-alpha",
            keyEnv: "JEV_TEST_ALPHA_KEY",
          },
          {
            id: "beta",
            baseUrl: "https://beta.example/v1",
            model: "m-beta",
            keyEnv: "JEV_TEST_BETA_KEY",
          },
        ],
      }),
    );
    const secret = "test-alpha-key-value-123";
    const zshenvSecret = "zshenv-key-value-456";

    const fromEnv = buildControllerStatus({
      env: { ...baseEnv(root), JEV_TEST_ALPHA_KEY: secret },
      configPath,
      runsDir: join(root, "runs"),
      zshenvText: "",
      swiftcPathEnv: "",
      ocrCacheRoot: join(root, "cache"),
    });
    assert.deepEqual(
      fromEnv.controller.providers.map((p) => p.keyPresent),
      [true, false],
    );
    const envJson = JSON.stringify(fromEnv);
    assert.equal(envJson.includes(secret), false);
    assert.equal(envJson.includes("test-alpha-key-value"), false);

    const fromZshenv = buildControllerStatus({
      env: baseEnv(root),
      configPath,
      runsDir: join(root, "runs"),
      zshenvText: `export JEV_TEST_BETA_KEY="${zshenvSecret}"`,
      swiftcPathEnv: "",
      ocrCacheRoot: join(root, "cache"),
    });
    assert.deepEqual(
      fromZshenv.controller.providers.map((p) => p.keyPresent),
      [false, true],
    );
    assert.equal(JSON.stringify(fromZshenv).includes(zshenvSecret), false);

    const failing = buildControllerStatus({
      env: baseEnv(root),
      configPath,
      runsDir: join(root, "runs"),
      zshenvText: "",
      resolveKey: () => {
        throw new Error("key resolver unavailable");
      },
      swiftcPathEnv: "",
      ocrCacheRoot: join(root, "cache"),
    });
    assert.deepEqual(
      failing.controller.providers.map((p) => p.keyPresent),
      [false, false],
    );
  });
});

test("providerHost parses hostname plus non-default port only", () => {
  assert.equal(
    providerHost("https://llm.agent-zero.ai/v1"),
    "llm.agent-zero.ai",
  );
  assert.equal(
    providerHost("https://llm.agent-zero.ai:443/v1"),
    "llm.agent-zero.ai",
  );
  assert.equal(providerHost("http://127.0.0.1:8080/v1"), "127.0.0.1:8080");
  assert.equal(providerHost("not a url"), null);
  assert.equal(providerHost(null), null);
});

test("helper checks report swiftc on PATH and the sha-keyed OCR cache without compiling", () => {
  withTempDir((root) => {
    const binDir = join(root, "bin");
    mkdirSync(binDir);
    const swiftc = join(binDir, "swiftc");
    writeFileSync(swiftc, "#!/bin/sh\nexit 0\n");
    chmodSync(swiftc, 0o755);

    const cacheRoot = join(root, "ocr-cache");
    const before = buildControllerStatus({
      env: baseEnv(root),
      runsDir: join(root, "runs"),
      zshenvText: "",
      swiftcPathEnv: binDir,
      ocrCacheRoot: cacheRoot,
    });
    assert.equal(before.helpers.swiftc, true);
    assert.equal(before.helpers.ocrBinaryCached, false);

    const { binary } = ocrBinaryPath({ cacheRoot });
    mkdirSync(cacheRoot, { recursive: true });
    writeFileSync(binary, "");
    const after = buildControllerStatus({
      env: baseEnv(root),
      runsDir: join(root, "runs"),
      zshenvText: "",
      swiftcPathEnv: join(root, "empty-bin"),
      ocrCacheRoot: cacheRoot,
    });
    assert.equal(after.helpers.swiftc, false);
    assert.equal(after.helpers.ocrBinaryCached, true);
  });
});

test("status keyPresent honours provider keyEnvs lists from env and zshenv", () => {
  withTempDir((root) => {
    const runsDir = join(root, "runs");
    mkdirSync(runsDir);
    const p0Secret = "venice-p0-temp-secret";
    const p1Secret = "venice-p1-temp-secret";
    const fromEnv = buildControllerStatus({
      env: { ...baseEnv(root), VENICE_API_KEY_P0: p0Secret },
      runsDir,
      now: 9,
      zshenvText: "",
      swiftcPathEnv: "",
      ocrCacheRoot: join(root, "cache"),
    });
    assert.deepEqual(
      fromEnv.controller.providers.map((p) => [p.id, p.keyPresent]),
      [
        ["agent-zero", false],
        ["venice", true],
      ],
    );
    assert.equal(JSON.stringify(fromEnv).includes(p0Secret), false);

    const fromZshenv = buildControllerStatus({
      env: baseEnv(root),
      runsDir,
      now: 9,
      zshenvText: `export VENICE_API_KEY_P1="${p1Secret}"\n`,
      swiftcPathEnv: "",
      ocrCacheRoot: join(root, "cache"),
    });
    assert.deepEqual(
      fromZshenv.controller.providers.map((p) => [p.id, p.keyPresent]),
      [
        ["agent-zero", false],
        ["venice", true],
      ],
    );
    assert.equal(JSON.stringify(fromZshenv).includes(p1Secret), false);
  });
});

test("cli status --json exits 0 and prints a parsable snapshot; human table exits 0", () => {
  withTempDir((root) => {
    const runsDir = join(root, "runs");
    mkdirSync(runsDir);
    writeRun(runsDir, "run-one.jsonl", [
      {
        at: 5,
        type: "decision",
        outcome: "act",
        provider: "agent-zero",
        model: "jev-latest",
      },
      { at: 6, type: "execute", status: "executed" },
      { at: 7, type: "verify", verified: true },
    ]);
    const env = baseEnv(root);
    const jsonRun = spawnSync(
      process.execPath,
      [CLI, "status", "--json", "--runs-dir", runsDir],
      { encoding: "utf8", env },
    );
    assert.equal(jsonRun.status, 0, jsonRun.stderr);
    const parsed = JSON.parse(jsonRun.stdout);
    assert.equal(typeof parsed.generatedAt, "number");
    assert.equal(parsed.runs.exists, true);
    assert.equal(parsed.runs.count, 1);
    assert.equal(parsed.runs.decisions, 1);
    assert.equal(parsed.runs.executed, 1);
    assert.equal(parsed.runs.verified, 1);
    assert.equal(parsed.runs.latestRunId, "run-one");
    assert.equal(
      parsed.controller.providers.every((p) => p.keyPresent === false),
      true,
    );

    const missingRun = spawnSync(
      process.execPath,
      [
        CLI,
        "status",
        "--json",
        "--config",
        join(root, "absent-config.json"),
        "--runs-dir",
        join(root, "absent-runs"),
      ],
      { encoding: "utf8", env },
    );
    assert.equal(missingRun.status, 0, missingRun.stderr);
    const missingParsed = JSON.parse(missingRun.stdout);
    assert.equal(missingParsed.controller.exists, false);
    assert.equal(missingParsed.runs.exists, false);
    assert.equal(missingParsed.runs.count, 0);

    const human = spawnSync(
      process.execPath,
      [CLI, "status", "--runs-dir", runsDir],
      { encoding: "utf8", env },
    );
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /controller/);
    assert.match(human.stdout, /witnesses/);
    assert.match(human.stdout, /helpers/);
    assert.equal(JSON.parse(jsonRun.stdout) !== null, true);
  });
});

test("status writer writes status.json atomically at 0600 and buildControllerStatus keeps its exact keys", () => {
  withTempDir((root) => {
    const snapshot = buildControllerStatus({
      env: baseEnv(root),
      runsDir: join(root, "runs"),
      zshenvText: "",
      swiftcPathEnv: "",
      ocrCacheRoot: join(root, "cache"),
    });
    assert.deepEqual(Object.keys(snapshot).sort(), [
      "confirm",
      "controller",
      "generatedAt",
      "helpers",
      "runs",
    ]);
    assert.equal("daemon" in snapshot, false);
    const stateDir = join(root, "state");
    const file = writeControllerStatusFile(stateDir, snapshot);
    assert.equal(file, join(stateDir, STATUS_FILE));
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(stateDir).mode & 0o777, 0o700);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), snapshot);

    const updated = { ...snapshot, generatedAt: 999 };
    writeControllerStatusFile(stateDir, updated);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), updated);
    assert.throws(() => writeControllerStatusFile("", snapshot), /stateDir/);
  });
});
