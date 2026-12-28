// Local WS realtime connected-time budget ledger, idempotent close/timer
// billing, hard cutoff timer and requireKeySpendLimit: false safety. Uses
// injected clock, fake timers and mkdtempSync ledgers; no real network.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { defaultConfig } from "../config.mjs";
import {
  checkRealtimeSpendingGate,
  createRealtimeLocalBudget,
  realtimeCostMicros,
} from "../realtime-spend-gate.mjs";
import { createVoiceDriver } from "../voice.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "voice-rt-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeClock(startMs = Date.UTC(2026, 11, 28, 12, 0, 0)) {
  let nowMs = startMs;
  const timers = [];
  return {
    now: () => nowMs,
    setTimer(fn, ms) {
      const entry = { fn, ms, at: nowMs + ms, cleared: false };
      timers.push(entry);
      return entry;
    },
    clearTimer(entry) {
      if (entry) entry.cleared = true;
    },
    advance(ms) {
      const target = nowMs + ms;
      while (true) {
        const due = timers
          .filter((t) => !t.cleared && t.at <= target)
          .sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        nowMs = due.at;
        due.cleared = true;
        due.fn();
      }
      nowMs = target;
    },
    fireEntry(entry) {
      if (entry && !entry.cleared) {
        entry.cleared = true;
        entry.fn();
      }
    },
    timers,
  };
}

test("realtimeCostMicros bills $1.20/h in integer micro-USD (30s = 10000 micros)", () => {
  assert.equal(realtimeCostMicros(30), 10_000);
  assert.equal(realtimeCostMicros(3600), 1_200_000);
  assert.equal(realtimeCostMicros(0), 0);
  assert.equal(realtimeCostMicros(0.2), 334);
});

test("connected seconds ledger persists 0600 atomically and bills timer + close once", (t) => {
  const dir = tempDir(t);
  const ledgerPath = join(dir, "nested", "rt-ledger.json");
  const clock = fakeClock();
  const cutoffs = [];
  const budget = createRealtimeLocalBudget({
    dailyMaxSpendUsd: 2,
    maxSessionMinutes: 20,
    ledgerPath,
    now: clock.now,
    onCutoff: (info) => cutoffs.push(info),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  const start = budget.beginSession({ sessionId: "sess-1" });
  assert.equal(start.ok, true);
  clock.advance(30_000);
  const closed = budget.endSession("close");
  assert.equal(closed.seconds, 30);
  assert.equal(closed.micros, 10_000);
  assert.equal(closed.usd, 0.01);
  // A second close or a late cutoff callback for the same session never bills twice.
  assert.equal(budget.endSession("second_close"), null);
  assert.equal(budget.spentTodayMicros(), 10_000);
  assert.equal(cutoffs.length, 0);

  const raw = JSON.parse(readFileSync(ledgerPath, "utf8"));
  assert.equal(raw.spentMicros, 10_000);
  assert.equal(raw.sessions["sess-1"], 10_000);
  const mode = statSync(ledgerPath).mode & 0o777;
  assert.equal(mode, 0o600, `ledger mode ${mode.toString(8)}`);
});

test("mid-session cutoff timer fires at min(remaining budget, maxSessionMinutes) and calls onCutoff", () => {
  const clock = fakeClock();
  const cutoffs = [];
  // $0.02 budget at $1.20/h ($0.000333/s) covers 60 seconds.
  const budget = createRealtimeLocalBudget({
    dailyMaxSpendUsd: 0.02,
    maxSessionMinutes: 10,
    minSessionReserveUsd: 0,
    now: clock.now,
    onCutoff: (info) => cutoffs.push(info),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const s = budget.beginSession({ sessionId: "cap-sess" });
  assert.equal(s.ok, true);
  assert.equal(s.budgetSeconds, 60);
  assert.equal(s.cutoffMs, 60_000);
  clock.advance(59_000);
  assert.equal(cutoffs.length, 0);
  clock.advance(1_000);
  assert.equal(cutoffs.length, 1);
  assert.equal(cutoffs[0].reason, "realtime_budget_cutoff");
  assert.equal(budget.isActive(), false);
  assert.equal(budget.spentTodayMicros(), 20_000);
  assert.equal(budget.endSession("after_cutoff"), null);

  // maxSessionMinutes wins when smaller than budget cap.
  const clock2 = fakeClock();
  const b2 = createRealtimeLocalBudget({
    dailyMaxSpendUsd: 5,
    maxSessionMinutes: 1,
    now: clock2.now,
    setTimer: clock2.setTimer,
    clearTimer: clock2.clearTimer,
  });
  assert.equal(b2.beginSession().cutoffMs, 60_000);
  b2.dispose();
});

test("budget exceeded before start refuses and non-positive daily budget fails closed", () => {
  const clock = fakeClock();
  const budget = createRealtimeLocalBudget({
    dailyMaxSpendUsd: 0.02,
    minSessionReserveUsd: 0.01,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  budget.beginSession();
  clock.advance(20_000); // ~$0.00667 spent; + $0.01 reserve < $0.02 -> still ok
  budget.endSession();
  budget.beginSession();
  clock.advance(15_000); // adds ~$0.005 -> spent ~$0.0117, + $0.01 reserve >= $0.02
  budget.endSession();
  const check = budget.canStartSession();
  assert.equal(check.ok, false);
  assert.equal(check.reason, "realtime_daily_budget_exceeded");
  assert.equal(budget.beginSession().ok, false);

  const zero = createRealtimeLocalBudget({ dailyMaxSpendUsd: 0 });
  assert.equal(zero.canStartSession().ok, false);
  assert.equal(zero.canStartSession().reason, "realtime_daily_budget_exceeded");
});

test("checkRealtimeSpendingGate with requireKeySpendLimit false enforces local budget without key fetch", async (t) => {
  const dir = tempDir(t);
  const ledgerPath = join(dir, "rt-ledger.json");
  let fetches = 0;
  const fetchImpl = async () => {
    fetches += 1;
    throw new Error("network forbidden");
  };
  const ok = await checkRealtimeSpendingGate({
    config: {
      voice: {
        mode: "realtime",
        realtime: {
          enabled: true,
          requireKeySpendLimit: false,
          dailyMaxSpendUsd: 2,
        },
      },
    },
    fishKey: "",
    fetchImpl,
    ledgerPath,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.reason, "key_cap_check_disabled");
  assert.equal(
    fetches,
    0,
    "requireKeySpendLimit false never fetches Fish key endpoint",
  );

  const zeroBudget = await checkRealtimeSpendingGate({
    config: {
      voice: {
        mode: "realtime",
        realtime: {
          enabled: true,
          requireKeySpendLimit: false,
          dailyMaxSpendUsd: 0,
        },
      },
    },
    fishKey: "key",
    fetchImpl,
    ledgerPath,
  });
  assert.equal(zeroBudget.ok, false);
  assert.equal(zeroBudget.reason, "realtime_daily_budget_exceeded");
  assert.equal(fetches, 0);

  // Even with requireKeySpendLimit true, local daily budget refuses first.
  writeFileSync(
    ledgerPath,
    JSON.stringify({
      day: new Date().toISOString().slice(0, 10),
      spentMicros: 2_000_000,
      sessions: { x: 2_000_000 },
    }),
  );
  const localBlock = await checkRealtimeSpendingGate({
    config: {
      voice: {
        mode: "realtime",
        realtime: {
          enabled: true,
          requireKeySpendLimit: true,
          dailyMaxSpendUsd: 2,
        },
      },
    },
    fishKey: "key",
    fetchImpl,
    ledgerPath,
  });
  assert.equal(localBlock.ok, false);
  assert.equal(localBlock.reason, "realtime_daily_budget_exceeded");
  assert.equal(fetches, 0);
});

function fakeRtChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.stdin.on("data", (d) => {
    if (String(d).includes('"stop"')) child.kill();
  });
  child.kill = () => {
    if (child.exitCode != null) return;
    child.exitCode = 0;
    process.nextTick(() => child.emit("exit", 0, null));
    return true;
  };
  child.emitLine = (obj) => child.stdout.write(JSON.stringify(obj) + "\n");
  return child;
}

test("createVoiceDriver enforces pre-start local WS budget and tracks open/close WS billing", async (t) => {
  const dir = tempDir(t);
  const fishClient = fileURLToPath(
    new URL("../../voice/fish-realtime-voice.mjs", import.meta.url),
  );
  const cfg = defaultConfig();
  cfg.voice.mode = "realtime";
  cfg.voice.realtime.enabled = true;
  cfg.voice.realtime.requireKeySpendLimit = false;
  cfg.voice.realtime.dailyMaxSpendUsd = 2;

  // 1) Pre-start refusal from pre-existing ledger exceeding budget.
  const blockedState = join(dir, "blocked-state");
  const ledgerFile = join(blockedState, "realtime-spend-ledger.json");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(blockedState, { recursive: true });
  writeFileSync(
    ledgerFile,
    JSON.stringify({
      day: new Date().toISOString().slice(0, 10),
      spentMicros: 2_000_000,
      sessions: {},
    }),
  );
  let spawnedBlocked = 0;
  await assert.rejects(
    createVoiceDriver({
      voiceDir: join(dir, "voice"),
      stateDir: blockedState,
      runsDir: join(dir, "runs"),
      voiceClientPath: fishClient,
      config: cfg,
      env: { HOME: dir, PATH: "/usr/bin:/bin", FISH_API_KEY: "test-key" },
      fishKey: "test-key",
      enforceRealtimeGate: true,
      childFactory: () => {
        spawnedBlocked += 1;
        return fakeRtChild();
      },
      pollMs: 0,
      logFile: join(dir, "blocked.log"),
      installSignals: false,
      watchParentStdin: false,
    }),
    (err) =>
      err.code === "realtime_spend_gate_refused" &&
      err.gateReason === "realtime_daily_budget_exceeded",
  );
  assert.equal(spawnedBlocked, 0);

  // 2) Allowed realtime child: connected open -> closed bills once and persists ledger.
  const child = fakeRtChild();
  const stateDir = join(dir, "ok-state");
  const driver = await createVoiceDriver({
    voiceDir: join(dir, "voice"),
    stateDir,
    runsDir: join(dir, "runs"),
    voiceClientPath: fishClient,
    config: cfg,
    env: { HOME: dir, PATH: "/usr/bin:/bin", FISH_API_KEY: "test-key" },
    fishKey: "test-key",
    enforceRealtimeGate: true,
    childFactory: () => child,
    pollMs: 0,
    logFile: join(dir, "ok.log"),
    installSignals: false,
    watchParentStdin: false,
    childStopTimeoutMs: 100,
    childKillTimeoutMs: 50,
  });
  try {
    child.emitLine({ type: "listening", listening: true, connection: "open" });
    await new Promise((r) => setTimeout(r, 20));
    child.emitLine({
      type: "listening",
      listening: false,
      connection: "closed",
    });
    await new Promise((r) => setTimeout(r, 20));
    const raw = JSON.parse(
      readFileSync(join(stateDir, "realtime-spend-ledger.json"), "utf8"),
    );
    assert.ok(
      raw.spentMicros > 0,
      "connected WS seconds billed to local ledger",
    );
    assert.equal(Object.keys(raw.sessions).length, 1);
    const spent = raw.spentMicros;
    await driver.shutdown("test_done");
    const after = JSON.parse(
      readFileSync(join(stateDir, "realtime-spend-ledger.json"), "utf8"),
    );
    assert.equal(
      after.spentMicros,
      spent,
      "shutdown after close does not re-bill",
    );
  } finally {
    await driver.shutdown("test_done");
  }
});
