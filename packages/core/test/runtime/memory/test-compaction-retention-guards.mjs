/**
 * Regression pins for high-load self-reflection follow-ups (compaction track):
 * 1. Summarizer thinking-off/restore toggles live level without writing
 *    `thinking_level_change` entries or branch nodes into the session log, and
 *    restores `sessionManager.appendThinkingLevelChange` on exit/throw.
 * 2. Threshold compaction cooldown defers rapid non-critical `threshold` cycles
 *    (<5 min, usage <85%) while never deferring manual, overflow, critical,
 *    retry-active or disabled-cooldown cycles.
 * 3. Offload TTL sweep removes only expired unreferenced `.txt` files inside
 *    session subdirectories, protects live/recently-referenced files, ignores
 *    symlinks and non-`.txt` files, and rate-limits via its stamp file.
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..", "..", "..");
const HANDLERS = join(ROOT, "dist", "extensions", "memory", "context-manager", "handlers");

const {
  armSummarizerThinkingOff,
  restoreSummarizerThinkingLevel,
} = await import(join(HANDLERS, "compaction-state.js"));
const {
  skipThresholdCompactionInCooldown,
  resolveThresholdCompactMinIntervalMs,
  DEFAULT_THRESHOLD_COMPACT_MIN_INTERVAL_MS,
} = await import(join(HANDLERS, "compaction-before-stages.js"));
const {
  sweepOffloadStore,
  runScheduledOffloadSweep,
  resolveOffloadTtlMs,
  OFFLOAD_SWEEP_INTERVAL_MS,
} = await import(join(HANDLERS, "offload-retention.js"));

function makeThinkingFixture() {
  const entries = [{ id: "root", type: "message" }];
  class FakeSM {
    constructor() {
      this.appendCalls = [];
    }
    getBranch() {
      return entries;
    }
    appendThinkingLevelChange(level) {
      this.appendCalls.push(level);
      entries.push({ id: `tl-${entries.length}`, type: "thinking_level_change", thinkingLevel: level });
    }
  }
  const sm = new FakeSM();
  let thinking = "max";
  const protoAppend = Object.getPrototypeOf(sm).appendThinkingLevelChange;
  const pi = {
    getThinkingLevel: () => thinking,
    setThinkingLevel(level) {
      const prev = thinking;
      thinking = level;
      if (prev !== level) sm.appendThinkingLevelChange(level);
    },
  };
  const ctx = { model: { reasoning: true }, sessionManager: sm };
  return {
    pi,
    ctx,
    sm,
    protoAppend,
    getThinking: () => thinking,
    entryCount: () => entries.length,
    resetProtoAppendCheck: () => sm.appendThinkingLevelChange === protoAppend && !Object.prototype.hasOwnProperty.call(sm, "appendThinkingLevelChange"),
  };
}

test("summarizer thinking-off switches live level without transcript entries and restores cleanly", () => {
  const f = makeThinkingFixture();
  const beforeLen = f.entryCount();
  armSummarizerThinkingOff(f.pi, f.ctx);
  assert.equal(f.getThinking(), "off");
  assert.equal(f.entryCount(), beforeLen, "no thinking_level_change entries during off");
  assert.equal(f.sm.appendCalls.length, 0);

  restoreSummarizerThinkingLevel(f.pi, f.ctx);
  assert.equal(f.getThinking(), "max");
  assert.equal(f.entryCount(), beforeLen, "no thinking_level_change entries after restore");
  assert.ok(f.resetProtoAppendCheck(), "prototype method restored and no own shadow left");

  // Proves restored method works again outside the switch window.
  f.sm.appendThinkingLevelChange("low");
  assert.equal(f.entryCount(), beforeLen + 1);
});

test("transient thinking switch restores sessionManager method even when setThinkingLevel throws", async () => {
  const { switchThinkingLevelForSummarizer } = await import(join(HANDLERS, "compaction-state.js"));
  const f = makeThinkingFixture();
  assert.throws(
    () =>
      switchThinkingLevelForSummarizer(
        {
          setThinkingLevel() {
            throw new Error("boom");
          },
        },
        f.ctx,
        "off",
      ),
    /boom/,
  );
  assert.ok(f.resetProtoAppendCheck());
});

function makeCooldownCtx({ percent = 50, lastCompactionMs = null }) {
  const branch = [];
  if (lastCompactionMs !== null) {
    branch.push({ id: "c1", type: "compaction", timestamp: new Date(lastCompactionMs).toISOString() });
  }
  return {
    getContextUsage: () => ({ percent, tokens: Math.round(percent * 2000), contextWindow: 200000 }),
    sessionManager: {
      getBranch: () => branch,
      getSessionId: () => "cooldown-sess",
      getLeafId: () => "leaf-cool",
    },
  };
}

test("threshold compaction cooldown defers rapid non-critical cycles only", () => {
  const nowMs = Date.now();
  const recent = nowMs - 69_000;
  const cdCtx = makeCooldownCtx({ percent: 50, lastCompactionMs: recent, nowMs });

  const skip = skipThresholdCompactionInCooldown(cdCtx, { reason: "threshold" }, {}, { nowMs, minIntervalMs: 300000 });
  assert.deepEqual(skip, { cancel: true, reason: "threshold compaction cooldown" });

  assert.equal(skipThresholdCompactionInCooldown(cdCtx, { reason: "manual" }, {}, { nowMs, minIntervalMs: 300000 }), undefined);
  assert.equal(skipThresholdCompactionInCooldown(cdCtx, { reason: "overflow" }, {}, { nowMs, minIntervalMs: 300000 }), undefined);

  const critical = makeCooldownCtx({ percent: 90, lastCompactionMs: recent, nowMs });
  assert.equal(skipThresholdCompactionInCooldown(critical, { reason: "threshold" }, {}, { nowMs, minIntervalMs: 300000 }), undefined);

  const oldCompact = makeCooldownCtx({ percent: 50, lastCompactionMs: nowMs - 400_000, nowMs });
  assert.equal(skipThresholdCompactionInCooldown(oldCompact, { reason: "threshold" }, {}, { nowMs, minIntervalMs: 300000 }), undefined);

  const noneCompact = makeCooldownCtx({ percent: 50, lastCompactionMs: null, nowMs });
  assert.equal(skipThresholdCompactionInCooldown(noneCompact, { reason: "threshold" }, {}, { nowMs, minIntervalMs: 300000 }), undefined);

  assert.equal(skipThresholdCompactionInCooldown(cdCtx, { reason: "threshold" }, {}, { nowMs, minIntervalMs: 0 }), undefined);
  assert.equal(resolveThresholdCompactMinIntervalMs({}), DEFAULT_THRESHOLD_COMPACT_MIN_INTERVAL_MS);
  assert.equal(resolveThresholdCompactMinIntervalMs({ BRAID_AUTO_COMPACT_MIN_INTERVAL_MS: "60000" }), 60000);
  assert.equal(resolveThresholdCompactMinIntervalMs({ BRAID_AUTO_COMPACT_MIN_INTERVAL_MS: "0" }), 0);
});

test("offload TTL sweep deletes only old unreferenced .txt files and protects live/recent references", () => {
  const tmp = mkdtempSync(join(tmpdir(), "offload-ret-test-"));
  try {
    const rootDir = join(tmp, "offload");
    const sessDir = join(rootDir, "sess-a");
    const sessionsDir = join(tmp, "sessions");
    mkdirSync(sessDir, { recursive: true });
    mkdirSync(sessionsDir, { recursive: true });
    const nowMs = Date.now();
    const oldTime = new Date(nowMs - 20 * 24 * 3600 * 1000);

    const writeOld = (name) => {
      const p = join(sessDir, name);
      writeFileSync(p, "payload-" + name);
      utimesSync(p, oldTime, oldTime);
      return p;
    };

    const deleteMe = writeOld("bash-orphan-1.txt");
    const refBranch = writeOld("read-live-branch.txt");
    const refRecentSession = writeOld("read-recent-session.txt");
    const freshFile = join(sessDir, "bash-fresh.txt");
    writeFileSync(freshFile, "fresh");
    const nonTxt = writeOld("keep-me.log");
    const targetOutside = join(tmp, "outside.txt");
    writeFileSync(targetOutside, "outside");
    const linkPath = join(sessDir, "link-attack.txt");
    symlinkSync(targetOutside, linkPath);
    const outsideDir = join(tmp, "outside-dir");
    mkdirSync(outsideDir);
    const outsideProtected = join(outsideDir, "inside.txt");
    writeFileSync(outsideProtected, "keep");
    utimesSync(outsideProtected, oldTime, oldTime);
    symlinkSync(outsideDir, join(rootDir, "linked-dir"));

    writeFileSync(
      join(sessionsDir, "recent.jsonl"),
      JSON.stringify({ type: "message", content: `stub says [offloaded ... /read-recent-session.txt] full text` }) + "\n",
    );
    const liveBranchText = JSON.stringify([{ content: `see ${refBranch}` }]);

    const res = sweepOffloadStore({
      rootDir,
      sessionFilesDir: sessionsDir,
      nowMs,
      ttlMs: 14 * 24 * 3600 * 1000,
      liveBranchText,
    });

    assert.equal(existsSync(deleteMe), false, "old unreferenced .txt deleted");
    assert.equal(existsSync(refBranch), true, "file referenced in live branch kept");
    assert.equal(existsSync(refRecentSession), true, "file referenced in recent session log kept");
    assert.equal(existsSync(freshFile), true, "fresh file kept");
    assert.equal(existsSync(nonTxt), true, "non-.txt file kept");
    assert.equal(existsSync(linkPath), true, "symlink untouched");
    assert.equal(existsSync(targetOutside), true, "symlink target outside store untouched");
    assert.equal(existsSync(outsideProtected), true, "dir symlink target not scanned");
    assert.equal(existsSync(sessDir), true, "non-empty session dir kept");
    assert.ok(res.deleted >= 1);
    assert.ok(res.protectedSkipped >= 2);

    // Disabled TTL removes nothing.
    const res0 = sweepOffloadStore({ rootDir, sessionFilesDir: sessionsDir, nowMs, ttlMs: 0 });
    assert.equal(res0.deleted, 0);
    assert.equal(resolveOffloadTtlMs({ BRAID_OFFLOAD_TTL_DAYS: "0" }), 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("scheduled offload sweep honors six-hour stamp rate limit inside BRAID_HOME", () => {
  const tmp = mkdtempSync(join(tmpdir(), "offload-stamp-test-"));
  const prevHome = process.env.BRAID_HOME;
  try {
    process.env.BRAID_HOME = tmp;
    const storeDir = join(tmp, "offload", "sess-b");
    mkdirSync(storeDir, { recursive: true });
    const oldFile = join(storeDir, "bash-very-old-1.txt");
    writeFileSync(oldFile, "old-data");
    const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    utimesSync(oldFile, old, old);

    const isolatedSessions = join(tmp, "sessions");
    mkdirSync(isolatedSessions, { recursive: true });
    const r1 = runScheduledOffloadSweep(
      { sessionManager: { getBranch: () => [] } },
      { sessionFilesDir: isolatedSessions },
    );
    assert.equal(r1.deleted, 1, "first scheduled sweep removes old file");
    assert.equal(existsSync(join(tmp, "offload", "retention-sweep.json")), true);

    mkdirSync(storeDir, { recursive: true });
    const file2 = join(storeDir, "bash-very-old-2.txt");
    writeFileSync(file2, "old-data-2");
    utimesSync(file2, old, old);
    const r2 = runScheduledOffloadSweep(
      { sessionManager: { getBranch: () => [] } },
      { sessionFilesDir: isolatedSessions },
    );
    assert.equal(r2.deleted, 0, "second immediate sweep skipped by stamp");
    assert.equal(existsSync(file2), true);
    assert.ok(OFFLOAD_SWEEP_INTERVAL_MS >= 3600 * 1000);
  } finally {
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
    rmSync(tmp, { recursive: true, force: true });
  }
});
