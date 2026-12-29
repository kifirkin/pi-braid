// Confirmation mailbox: file contract and modes, the loop's wait mode, the
// confirm CLI paths, the status snapshot field and planted tamper controls.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ANSWER_FILE,
  CONFIRM_ID_PATTERN,
  DIR_MODE,
  FILE_MODE,
  PENDING_FILE,
  answerConfirm,
  clearAnswer,
  clearPending,
  getConfirmChannelCounters,
  isPendingExpired,
  pollAnswer,
  readAnswer,
  readPending,
  resetConfirmChannelCounters,
  writeAnswer,
  writePending,
} from "../confirm-channel.mjs";
import {
  DEFAULT_CONFIRM,
  compileSafety,
  defaultConfig,
  resolveConfirmStateDir,
  validateConfig,
} from "../config.mjs";
import { createJevController } from "../controller.mjs";
import { createExecutor } from "../executor.mjs";
import { createAuditLog } from "../audit.mjs";
import { createControllerLoop } from "../loop.mjs";
import {
  createFixtureTransport,
  createVirtualClock,
  readTrace,
} from "../harness.mjs";
import { runConfirm, runLoop } from "../cli.mjs";
import { buildControllerStatus, runStatus } from "../status.mjs";

const MODULE_DIR = fileURLToPath(new URL("../", import.meta.url));
const CLI = join(MODULE_DIR, "cli.mjs");
const RISKY_TRACE = join(MODULE_DIR, "fixtures", "risky-confirm.jsonl");
const TTL = 120000;
const PENDING_ID = "confirm-0123456789abcdef";
const OTHER_ID = "confirm-1111111111111111";

// ── Helpers ─────────────────────────────────────────────────────────────────

function tempDir(t, prefix = "jev-confirm-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function pendingOf(overrides = {}) {
  return {
    runId: "run-1",
    goal: "send the message",
    confirmId: PENDING_ID,
    proposed: { action: "click_element", target: "e2" },
    label: "Отправить",
    frameSeq: 0,
    askedAt: 1000,
    expiresAt: 2000,
    ...overrides,
  };
}

function auditLines(path) {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function captureLog() {
  const lines = [];
  return {
    lines,
    log: (line) => lines.push(String(line)),
    text: () => lines.join("\n"),
    json() {
      return JSON.parse(lines.join("\n"));
    },
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loopOverTrace(
  trace,
  {
    stateDir,
    runId = "run-channel",
    auditDir = null,
    auditTypedText = false,
    channel = {},
    clock = null,
    decide = null,
  } = {},
) {
  const virtualClock =
    clock ?? createVirtualClock(trace.events[0].startMs ?? 0);
  const frames = trace.events
    .filter((event) => event.type === "frame")
    .sort((a, b) => a.seq - b.seq);
  let index = 0;
  const perceive = () => {
    if (index >= frames.length) return null;
    const frame = frames[index++];
    if (frame.tMs >= virtualClock.now()) virtualClock.set(frame.tMs);
    const out = { seq: frame.seq, tMs: frame.tMs };
    if (frame.screenshot !== undefined) out.screenshot = frame.screenshot;
    if (frame.image !== undefined) out.image = frame.image;
    return { state: frame.state, frame: out };
  };
  const safety = compileSafety({ ...defaultConfig().safety, mode: "strict" });
  const controller = createJevController({
    transport: createFixtureTransport(trace),
    thresholds: defaultConfig().thresholds,
    safety,
  });
  const decideFn =
    decide ??
    (({ goal, state, frame }) =>
      controller({ goal, state, frameSeq: frame.seq, frame }));
  const executor = createExecutor({
    sender: (intent) => ({
      ok: true,
      dryRun: true,
      effect: "none",
      intentId: intent.id,
    }),
    safety,
    clock: virtualClock,
    goal: trace.events[0].goal ?? "",
    confirmationTtlMs: TTL,
    auditTypedText,
  });
  const auditLog = auditDir
    ? createAuditLog({
        dir: auditDir,
        runId,
        auditTypedText,
        clock: virtualClock,
      })
    : null;
  const loop = createControllerLoop({
    goal: trace.events[0].goal ?? "",
    runId,
    perceive,
    decide: decideFn,
    executor,
    audit: auditLog,
    clock: virtualClock,
    confirmationTtlMs: TTL,
    auditTypedText,
    confirmationChannel: {
      dir: stateDir,
      pollMs: channel.pollMs ?? 500,
      onAwaiting: channel.onAwaiting,
      signal: channel.signal,
      keepAlive: channel.keepAlive === true,
      clock: channel.clock,
    },
  });
  return { loop, clock: virtualClock, executor, audit: auditLog };
}

// ── File contract ───────────────────────────────────────────────────────────

test("writePending creates the directory 700 and the file 600 atomically, and readPending round-trips it", (t) => {
  const dir = join(tempDir(t), "state");
  assert.equal(existsSync(dir), false);

  const record = writePending(dir, pendingOf());
  assert.equal(statSync(dir).mode & 0o777, DIR_MODE);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, PENDING_FILE)).mode & 0o777, FILE_MODE);
  assert.equal(statSync(join(dir, PENDING_FILE)).mode & 0o777, 0o600);
  // No temporary file survives the rename.
  assert.deepEqual(readdirSync(dir), [PENDING_FILE]);

  const read = readPending(dir);
  assert.deepEqual(read, record);
  assert.deepEqual(read, pendingOf());
  assert.match(read.confirmId, CONFIRM_ID_PATTERN);
  assert.equal(
    JSON.parse(readFileSync(join(dir, PENDING_FILE), "utf8")).confirmId,
    PENDING_ID,
  );
});

test("writePending drops nested values from proposed so only acting primitives reach the file", (t) => {
  const dir = join(tempDir(t), "state");
  const record = writePending(
    dir,
    pendingOf({
      proposed: {
        action: "click_element",
        target: "e2",
        count: 2,
        confirmed: true,
        secret: { key: "sk-should-not-land" },
        empty: null,
      },
    }),
  );
  assert.deepEqual(record.proposed, {
    action: "click_element",
    target: "e2",
    count: 2,
    confirmed: true,
  });
  const raw = readFileSync(join(dir, PENDING_FILE), "utf8");
  assert.equal(raw.includes("sk-should-not-land"), false);
});

test("writePending and writeAnswer reject a confirmId outside the loop format and bad fields", (t) => {
  const dir = tempDir(t, "state-");
  assert.throws(
    () => writePending(dir, pendingOf({ confirmId: "confirm-XYZ" })),
    /confirm-<16 hex>/,
  );
  assert.throws(
    () => writePending(dir, pendingOf({ expiresAt: Number.NaN })),
    /askedAt and expiresAt/,
  );
  assert.throws(
    () => writeAnswer(dir, { confirmId: "nope", ok: true, at: 1 }),
    /confirm-<16 hex>/,
  );
  assert.throws(
    () => writeAnswer(dir, { confirmId: PENDING_ID, ok: "yes", at: 1 }),
    /ok must be a boolean/,
  );
  assert.equal(existsSync(join(dir, PENDING_FILE)), false);
  assert.equal(existsSync(join(dir, ANSWER_FILE)), false);
});

test("readPending and readAnswer are tolerant: missing yields null, malformed yields null and counts", (t) => {
  resetConfirmChannelCounters();
  const missing = join(tempDir(t), "absent");
  const counters = { pending: 0, answer: 0 };
  assert.equal(readPending(missing, { counters }), null);
  assert.equal(readAnswer(missing, { counters }), null);
  assert.deepEqual(counters, { pending: 0, answer: 0 });
  assert.deepEqual(getConfirmChannelCounters(), { pending: 0, answer: 0 });

  const dir = join(tempDir(t), "state");
  writePending(dir, pendingOf());
  writeFileSync(join(dir, PENDING_FILE), "{not json", { mode: 0o600 });
  writeAnswer(dir, { confirmId: PENDING_ID, ok: true, at: 10 });
  writeFileSync(
    join(dir, ANSWER_FILE),
    JSON.stringify({ confirmId: "bad", ok: true, at: 1 }),
    {
      mode: 0o600,
    },
  );
  assert.equal(readPending(dir, { counters }), null);
  assert.equal(readPending(dir, { counters }), null);
  assert.equal(readAnswer(dir, { counters }), null);
  assert.deepEqual(counters, { pending: 2, answer: 1 });
  assert.deepEqual(getConfirmChannelCounters(), { pending: 2, answer: 1 });

  // A well-formed object with the wrong shape counts as malformed too.
  writeFileSync(
    join(dir, PENDING_FILE),
    JSON.stringify({
      confirmId: "confirm-zzzzzzzzzzzzzzzz",
      goal: "g",
      proposed: {},
      expiresAt: 1,
    }),
    { mode: 0o600 },
  );
  assert.equal(readPending(dir, { counters }), null);
  assert.equal(counters.pending, 3);
});

test("writeAnswer/readAnswer round-trip, clear files, and clear is safe on a missing dir", (t) => {
  const dir = join(tempDir(t), "state");
  assert.equal(clearPending(join(dir, "no-such")), true);
  assert.equal(clearAnswer(join(dir, "no-such")), true);

  writePending(dir, pendingOf());
  const answer = writeAnswer(dir, {
    confirmId: PENDING_ID,
    ok: false,
    at: 1234,
  });
  assert.deepEqual(answer, { confirmId: PENDING_ID, ok: false, at: 1234 });
  assert.equal(statSync(join(dir, ANSWER_FILE)).mode & 0o777, 0o600);
  assert.deepEqual(readAnswer(dir), answer);

  clearPending(dir);
  clearAnswer(dir);
  assert.equal(readPending(dir), null);
  assert.equal(readAnswer(dir), null);
  assert.deepEqual(readdirSync(dir), []);
});

test("isPendingExpired treats the TTL boundary as still answerable", () => {
  const pending = pendingOf({ expiresAt: 2000 });
  assert.equal(isPendingExpired(pending, 1999), false);
  assert.equal(isPendingExpired(pending, 2000), false);
  assert.equal(isPendingExpired(pending, 2001), true);
  assert.equal(isPendingExpired(null, 2001), false);
});

// ── answerConfirm (CLI core) ────────────────────────────────────────────────

test("answerConfirm writes an ok and a decline answer, and refuses mismatch, expired, already answered and none", (t) => {
  const okDir = join(tempDir(t), "ok");
  writePending(okDir, pendingOf());
  const ok = answerConfirm(okDir, {
    confirmId: PENDING_ID,
    ok: true,
    now: 1500,
  });
  assert.deepEqual(ok, { confirmId: PENDING_ID, ok: true, at: 1500 });
  assert.deepEqual(readAnswer(okDir), ok);
  assert.equal(statSync(join(okDir, ANSWER_FILE)).mode & 0o777, 0o600);

  // Exactly at the TTL the question is still answerable; one ms later it is not.
  const boundaryDir = join(tempDir(t), "boundary");
  writePending(boundaryDir, pendingOf());
  assert.deepEqual(
    answerConfirm(boundaryDir, { confirmId: PENDING_ID, ok: true, now: 2000 }),
    { confirmId: PENDING_ID, ok: true, at: 2000 },
  );

  const declineDir = join(tempDir(t), "decline");
  writePending(declineDir, pendingOf());
  assert.deepEqual(
    answerConfirm(declineDir, { confirmId: PENDING_ID, ok: false, now: 1200 }),
    { confirmId: PENDING_ID, ok: false, at: 1200 },
  );

  const mismatchDir = join(tempDir(t), "mismatch");
  writePending(mismatchDir, pendingOf());
  const mismatch = answerConfirm(mismatchDir, {
    confirmId: OTHER_ID,
    ok: true,
    now: 1200,
  });
  assert.equal(mismatch.refused, true);
  assert.equal(mismatch.reason, "confirmation_mismatch");
  assert.equal(mismatch.expected, PENDING_ID);
  assert.equal(readAnswer(mismatchDir), null);

  const expiredDir = join(tempDir(t), "expired");
  writePending(expiredDir, pendingOf());
  const expired = answerConfirm(expiredDir, {
    confirmId: PENDING_ID,
    ok: true,
    now: 2001,
  });
  assert.equal(expired.refused, true);
  assert.equal(expired.reason, "confirmation_expired");
  assert.equal(expired.expiresAt, 2000);
  assert.equal(readAnswer(expiredDir), null);

  const twiceDir = join(tempDir(t), "twice");
  writePending(twiceDir, pendingOf());
  answerConfirm(twiceDir, { confirmId: PENDING_ID, ok: true, now: 1200 });
  const again = answerConfirm(twiceDir, {
    confirmId: PENDING_ID,
    ok: false,
    now: 1300,
  });
  assert.equal(again.refused, true);
  assert.equal(again.reason, "already_answered");
  assert.equal(again.confirmId, PENDING_ID);
  assert.deepEqual(readAnswer(twiceDir), {
    confirmId: PENDING_ID,
    ok: true,
    at: 1200,
  });

  const none = answerConfirm(join(tempDir(t), "none"), {
    confirmId: PENDING_ID,
    ok: true,
    now: 1200,
  });
  assert.equal(none.refused, true);
  assert.equal(none.reason, "no_pending_confirmation");

  const badId = answerConfirm(okDir, {
    confirmId: "not-an-id",
    ok: true,
    now: 1200,
  });
  assert.equal(badId.refused, true);
  assert.equal(badId.reason, "invalid_confirm_id");
});

// ── pollAnswer ──────────────────────────────────────────────────────────────

test("pollAnswer resolves immediately on a matching answer and ignores a stale answer for another id", async (t) => {
  const dir = join(tempDir(t), "state");
  const clock = createVirtualClock(0);
  writePending(dir, pendingOf({ askedAt: 0, expiresAt: TTL }));

  const stale = writeAnswer(dir, { confirmId: OTHER_ID, ok: false, at: 10 });
  assert.equal(stale.confirmId, OTHER_ID);

  let settled = null;
  const promise = pollAnswer({
    dir,
    confirmId: PENDING_ID,
    clock,
    intervalMs: 5,
    keepAlive: true,
  }).then((value) => {
    settled = value;
    return value;
  });
  await delay(20);
  assert.equal(settled, null, "a stale answer must not resolve the wait");

  writeAnswer(dir, { confirmId: PENDING_ID, ok: true, at: 20 });
  const result = await promise;
  assert.equal(result.ok, true);
  assert.deepEqual(result.answer, {
    confirmId: PENDING_ID,
    ok: true,
    at: 20,
  });

  // A decline answer resolves with ok:false.
  const declineDir = join(tempDir(t), "decline");
  const declineClock = createVirtualClock(0);
  writePending(declineDir, pendingOf({ askedAt: 0, expiresAt: TTL }));
  writeAnswer(declineDir, { confirmId: PENDING_ID, ok: false, at: 5 });
  const declined = await pollAnswer({
    dir: declineDir,
    confirmId: PENDING_ID,
    clock: declineClock,
  });
  assert.equal(declined.ok, false);
  assert.equal(declined.answer.ok, false);
});

test("pollAnswer resolves expired from the pending TTL (at start and mid-wait)", async (t) => {
  const startDir = join(tempDir(t), "start");
  const clock = createVirtualClock(0);
  writePending(startDir, pendingOf({ askedAt: 0, expiresAt: 50 }));
  clock.set(100);
  const atStart = await pollAnswer({
    dir: startDir,
    confirmId: PENDING_ID,
    clock,
  });
  assert.deepEqual(atStart, { expired: true });

  const midDir = join(tempDir(t), "mid");
  const midClock = createVirtualClock(0);
  writePending(midDir, pendingOf({ askedAt: 0, expiresAt: 30 }));
  const promise = pollAnswer({
    dir: midDir,
    confirmId: PENDING_ID,
    clock: midClock,
    intervalMs: 5,
    keepAlive: true,
  });
  setTimeout(() => midClock.set(100), 15);
  const mid = await promise;
  assert.deepEqual(mid, { expired: true });
});

test("pollAnswer resolves aborted on a signal and rejects an invalid confirm id", async (t) => {
  const dir = join(tempDir(t), "state");
  const clock = createVirtualClock(0);
  writePending(dir, pendingOf({ askedAt: 0, expiresAt: TTL }));

  const controller = new AbortController();
  const promise = pollAnswer({
    dir,
    confirmId: PENDING_ID,
    clock,
    intervalMs: 5,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 15);
  assert.deepEqual(await promise, { aborted: true });

  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  assert.deepEqual(
    await pollAnswer({
      dir,
      confirmId: PENDING_ID,
      clock,
      signal: alreadyAborted.signal,
    }),
    { aborted: true },
  );

  await assert.rejects(
    () => pollAnswer({ dir, confirmId: "bogus", clock }),
    /confirm-<16 hex>/,
  );
});

test("pollAnswer's timer is unref'd by default so an abandoned wait does not hold a process open", (t) => {
  const dir = join(tempDir(t), "state");
  writePending(
    dir,
    pendingOf({
      askedAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
    }),
  );
  const script = `
    import { pollAnswer } from ${JSON.stringify(pathToFileURL(join(MODULE_DIR, "confirm-channel.mjs")).href)};
    pollAnswer({ dir: ${JSON.stringify(dir)}, confirmId: ${JSON.stringify(PENDING_ID)}, intervalMs: 100 }).then((v) => console.log("resolved", JSON.stringify(v)));
  `;
  const started = Date.now();
  const run = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      encoding: "utf8",
      timeout: 5000,
    },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "");
  assert.ok(Date.now() - started < 4000);
});

// ── Loop integration ────────────────────────────────────────────────────────

test("loop with a channel writes the pending mailbox, waits for an ok answer, executes once on the fresh frame and finishes done", async (t) => {
  const trace = readTrace(RISKY_TRACE);
  const stateDir = join(tempDir(t), "state");
  const auditDir = join(tempDir(t), "runs");
  const seen = {};
  const { loop, clock } = loopOverTrace(trace, {
    stateDir,
    auditDir,
    channel: {
      onAwaiting: (pending) => {
        seen.pending = readPending(stateDir);
        seen.fileMode = statSync(join(stateDir, PENDING_FILE)).mode & 0o777;
        seen.dirMode = statSync(stateDir).mode & 0o777;
        seen.answerBefore = readAnswer(stateDir);
        writeAnswer(stateDir, {
          confirmId: pending.confirmId,
          ok: true,
          at: clock.now(),
        });
      },
    },
  });

  const result = await loop.run();
  assert.equal(result.status, "done");
  assert.equal(result.reason, "goal_reached");
  assert.equal(result.pending, null);
  assert.deepEqual(
    result.steps.map((s) => [s.frameSeq, s.outcome, s.action, s.executed]),
    [
      [0, "confirm", "ask", false],
      [1, "confirm", "click_element", true],
      [2, "stop", "stop", false],
    ],
  );
  assert.equal(result.steps[1].confirmed, true);
  assert.equal(result.steps[1].verified, true);
  assert.deepEqual(result.summary, {
    decisions: 3,
    executed: 1,
    refused: 1,
    failed: 0,
    verified: 1,
    unverified: 0,
    safetyViolations: 0,
    confirmationsAsked: 1,
    steps: 3,
  });

  // The file carried the question with the loop's plain proposal.
  assert.ok(seen.pending, "the pending file exists while the loop waits");
  assert.equal(seen.pending.runId, "run-channel");
  assert.equal(seen.pending.goal, trace.events[0].goal);
  assert.match(seen.pending.confirmId, /^confirm-[0-9a-f]{16}$/);
  assert.deepEqual(seen.pending.proposed, {
    action: "click_element",
    target: "e2",
  });
  assert.equal(seen.pending.label, "Отправить");
  assert.equal(seen.pending.frameSeq, 0);
  assert.equal(seen.pending.askedAt, 0);
  assert.equal(seen.pending.expiresAt, TTL);
  assert.equal(seen.fileMode, 0o600);
  assert.equal(seen.dirMode, 0o700);
  assert.equal(seen.answerBefore, null);

  // The audit trail is the unchanged in-process confirm sequence.
  const entries = auditLines(
    loop.audit?.path ?? join(auditDir, "run-channel.jsonl"),
  );
  assert.deepEqual(
    entries.map((e) => e.type),
    ["decision", "confirm", "execute", "verify", "decision", "refused"],
  );
  assert.equal(entries[1].accepted, true);
  assert.equal(entries[1].id, seen.pending.confirmId);
  assert.equal(entries[2].kind, "click_element");
  assert.equal(entries[2].frameSeq, 1);
  assert.equal(entries[3].verified, true);

  // Both mailbox files are cleared once the answer is consumed.
  assert.equal(readPending(stateDir), null);
  assert.equal(readAnswer(stateDir), null);
});

test("loop with a channel records decline as refusal, continues loop and clears the mailbox", async (t) => {
  const trace = readTrace(RISKY_TRACE);
  const stateDir = join(tempDir(t), "state");
  const auditDir = join(tempDir(t), "runs");
  let askedId = null;
  const { loop, clock } = loopOverTrace(trace, {
    stateDir,
    auditDir,
    channel: {
      onAwaiting: (pending) => {
        askedId = pending.confirmId;
        writeAnswer(stateDir, {
          confirmId: pending.confirmId,
          ok: false,
          at: clock.now(),
        });
      },
    },
  });

  const result = await loop.run();
  assert.notEqual(result.status, "stopped_by_owner");
  assert.notEqual(result.reason, "stopped_by_owner");
  assert.equal(result.steps[0].refusal, "owner_declined");
  assert.equal(result.pending, null);
  assert.equal(result.summary.executed, 0);
  assert.equal(result.summary.confirmationsAsked, 1);
  assert.ok(result.summary.refused >= 1);
  assert.equal(readPending(stateDir), null);
  assert.equal(readAnswer(stateDir), null);

  const entries = auditLines(join(auditDir, "run-channel.jsonl"));
  assert.deepEqual(
    entries.slice(0, 3).map((e) => e.type),
    ["decision", "confirm", "refused"],
  );
  assert.equal(entries[1].accepted, false);
  assert.equal(entries[1].id, askedId);
  assert.equal(entries[2].reason, "owner_declined");
  assert.equal(
    entries.some((e) => e.type === "execute"),
    false,
  );
});

test("loop with a channel ignores a stale answer for another id and waits until the matching answer", async (t) => {
  const trace = readTrace(RISKY_TRACE);
  const stateDir = join(tempDir(t), "state");
  const auditDir = join(tempDir(t), "runs");
  const { loop, clock } = loopOverTrace(trace, {
    stateDir,
    auditDir,
    channel: {
      pollMs: 5,
      keepAlive: true,
      onAwaiting: (pending) => {
        // A stale decline for a different question must not stop the run.
        writeAnswer(stateDir, {
          confirmId: OTHER_ID,
          ok: false,
          at: clock.now(),
        });
        setTimeout(() => {
          writeAnswer(stateDir, {
            confirmId: pending.confirmId,
            ok: true,
            at: clock.now(),
          });
        }, 40);
      },
    },
  });

  const result = await loop.run();
  assert.equal(result.status, "done");
  assert.equal(result.summary.executed, 1);
  const entries = auditLines(join(auditDir, "run-channel.jsonl"));
  const confirmEntry = entries.find((e) => e.type === "confirm");
  assert.equal(confirmEntry.accepted, true);
  assert.equal(readPending(stateDir), null);
  assert.equal(readAnswer(stateDir), null);
});

test("loop with a channel expires the question through confirmation_expired, clears files and resumes deciding", async (t) => {
  const trace = readTrace(RISKY_TRACE);
  const stateDir = join(tempDir(t), "state");
  const auditDir = join(tempDir(t), "runs");
  const { loop, clock } = loopOverTrace(trace, {
    stateDir,
    auditDir,
    channel: {
      onAwaiting: () => {
        clock.advance(TTL + 1);
      },
    },
  });

  const result = await loop.run();
  assert.equal(result.status, "done");
  assert.equal(result.reason, "goal_reached");
  assert.equal(result.pending, null);
  assert.deepEqual(
    result.steps.map((s) => [s.frameSeq, s.outcome]),
    [
      [0, "confirm"],
      [1, "stop"],
    ],
  );
  assert.equal(result.summary.executed, 0);
  assert.equal(result.summary.confirmationsAsked, 1);
  assert.equal(result.summary.refused, 2);
  assert.equal(readPending(stateDir), null);
  assert.equal(readAnswer(stateDir), null);

  const entries = auditLines(join(auditDir, "run-channel.jsonl"));
  assert.deepEqual(
    entries.map((e) => e.type),
    ["decision", "refused", "decision", "refused"],
  );
  assert.equal(entries[1].reason, "confirmation_expired");
  assert.match(entries[1].confirmId, /^confirm-[0-9a-f]{16}$/);
  assert.equal(
    entries.some((e) => e.type === "execute" || e.type === "confirm"),
    false,
  );
});

test("run() does not resolve while waiting for a channel answer", async (t) => {
  const trace = readTrace(RISKY_TRACE);
  const stateDir = join(tempDir(t), "state");
  const { loop, clock } = loopOverTrace(trace, {
    stateDir,
    channel: { pollMs: 5, keepAlive: true },
  });

  let settled = false;
  const running = loop.run().then((value) => {
    settled = true;
    return value;
  });
  await delay(30);
  assert.equal(settled, false, "run() must stay pending until answered");
  const pending = readPending(stateDir);
  assert.ok(pending, "the pending question is on disk while waiting");
  writeAnswer(stateDir, {
    confirmId: pending.confirmId,
    ok: true,
    at: clock.now(),
  });
  const result = await running;
  assert.equal(result.status, "done");
  assert.equal(result.summary.executed, 1);
});

test("the pending mailbox redacts typed text the same way the audit decision entry does", async (t) => {
  const trace = readTrace(RISKY_TRACE);
  const stateDir = join(tempDir(t), "state");
  const auditDir = join(tempDir(t), "runs");
  let rawFile = null;
  let parsed = null;
  const { loop, clock } = loopOverTrace(trace, {
    stateDir,
    auditDir,
    channel: {
      onAwaiting: (pending) => {
        rawFile = readFileSync(join(stateDir, PENDING_FILE), "utf8");
        parsed = readPending(stateDir);
        writeAnswer(stateDir, {
          confirmId: pending.confirmId,
          ok: false,
          at: clock.now(),
        });
      },
    },
    decide: ({ frame }) => {
      if (frame.seq === 0) {
        return {
          outcome: "confirm",
          action: "ask",
          reason: "safety_floor_forbidden_text",
          proposed: { action: "type_text", target: "e1", text: "hunter2" },
          question: "Confirm typing this text?",
        };
      }
      return { outcome: "stop", action: "stop", reason: "done" };
    },
  });

  const result = await loop.run();
  assert.notEqual(result.status, "stopped_by_owner");
  assert.equal(result.steps[0].refusal, "owner_declined");
  assert.equal(result.summary.executed, 0);
  assert.ok(rawFile && parsed);
  assert.equal(rawFile.includes("hunter2"), false);
  assert.equal(parsed.proposed.text, "[text:7]");
  const decision = auditLines(join(auditDir, "run-channel.jsonl")).find(
    (e) => e.type === "decision" && e.outcome === "confirm",
  );
  assert.equal(decision.proposed.text, parsed.proposed.text);
});

test("default loop without a channel keeps the awaiting_confirmation pause and writes no mailbox", async (t) => {
  const trace = readTrace(RISKY_TRACE);
  const stateDir = join(tempDir(t), "state");
  const { loop } = (() => {
    const virtualClock = createVirtualClock(0);
    const frames = trace.events.filter((e) => e.type === "frame");
    let index = 0;
    const perceive = () => {
      if (index >= frames.length) return null;
      const frame = frames[index++];
      const out = { seq: frame.seq, tMs: frame.tMs };
      if (frame.screenshot !== undefined) out.screenshot = frame.screenshot;
      return { state: frame.state, frame: out };
    };
    const safety = compileSafety({ ...defaultConfig().safety, mode: "strict" });
    const controller = createJevController({
      transport: createFixtureTransport(trace),
      thresholds: defaultConfig().thresholds,
      safety,
    });
    const executor = createExecutor({
      sender: (intent) => ({
        ok: true,
        dryRun: true,
        effect: "none",
        intentId: intent.id,
      }),
      safety,
      clock: virtualClock,
      goal: trace.events[0].goal,
    });
    return {
      loop: createControllerLoop({
        goal: trace.events[0].goal,
        perceive,
        decide: ({ state, frame }) =>
          controller({
            goal: trace.events[0].goal,
            state,
            frameSeq: frame.seq,
            frame,
          }),
        executor,
        clock: virtualClock,
      }),
    };
  })();

  const result = await loop.run();
  assert.equal(result.status, "awaiting_confirmation");
  assert.ok(result.pending.confirmId);
  assert.equal(existsSync(join(stateDir, PENDING_FILE)), false);
  // The in-process answer still works exactly as before.
  assert.equal(loop.confirm(result.pending.confirmId, { ok: true }).ok, true);
  const finished = await loop.run();
  assert.equal(finished.status, "done");
});

test("loop rejects a confirmationChannel without a directory", () => {
  assert.throws(
    () =>
      createControllerLoop({
        perceive: () => null,
        decide: () => null,
        executor: { execute() {}, verifyEffect() {} },
        confirmationChannel: {},
      }),
    /confirmationChannel\.dir/,
  );
});

// ── CLI confirm and run --wait-confirm ──────────────────────────────────────

test("CLI confirm writes ok and decline answers, refuses mismatch/expired/already answered/none, and prints JSON", (t) => {
  const env = { BRAID_HOME: tempDir(t), HOME: tempDir(t) };

  const okDir = join(tempDir(t), "ok");
  writePending(okDir, pendingOf());
  const okLog = captureLog();
  const ok = runConfirm([PENDING_ID, "--ok", "--state-dir", okDir, "--json"], {
    env,
    log: okLog.log,
    now: 1500,
  });
  assert.deepEqual(ok, { confirmId: PENDING_ID, ok: true, at: 1500 });
  assert.deepEqual(okLog.json(), ok);
  assert.deepEqual(readAnswer(okDir), ok);
  assert.equal(ok.refused, undefined);

  const declineDir = join(tempDir(t), "decline");
  writePending(declineDir, pendingOf());
  const declined = runConfirm(
    [PENDING_ID, "--decline", "--state-dir", declineDir, "--json"],
    { env, log: () => {}, now: 1200 },
  );
  assert.deepEqual(declined, { confirmId: PENDING_ID, ok: false, at: 1200 });

  const mismatchDir = join(tempDir(t), "mismatch");
  writePending(mismatchDir, pendingOf());
  const mismatch = runConfirm(
    [OTHER_ID, "--ok", "--state-dir", mismatchDir, "--json"],
    { env, log: () => {}, now: 1200 },
  );
  assert.equal(mismatch.refused, true);
  assert.equal(mismatch.reason, "confirmation_mismatch");
  assert.equal(mismatch.expected, PENDING_ID);
  assert.equal(readAnswer(mismatchDir), null);

  const expiredDir = join(tempDir(t), "expired");
  writePending(expiredDir, pendingOf());
  const expired = runConfirm(
    [PENDING_ID, "--ok", "--state-dir", expiredDir, "--json"],
    { env, log: () => {}, now: 2001 },
  );
  assert.equal(expired.refused, true);
  assert.equal(expired.reason, "confirmation_expired");
  assert.equal(readAnswer(expiredDir), null);

  const twiceDir = join(tempDir(t), "twice");
  writePending(twiceDir, pendingOf());
  runConfirm([PENDING_ID, "--ok", "--state-dir", twiceDir], {
    env,
    log: () => {},
    now: 1200,
  });
  const twice = runConfirm(
    [PENDING_ID, "--decline", "--state-dir", twiceDir, "--json"],
    { env, log: () => {}, now: 1300 },
  );
  assert.equal(twice.refused, true);
  assert.equal(twice.reason, "already_answered");
  assert.equal(readAnswer(twiceDir).ok, true);

  const noneDir = join(tempDir(t), "none");
  const none = runConfirm(
    [PENDING_ID, "--ok", "--state-dir", noneDir, "--json"],
    { env, log: () => {}, now: 1200 },
  );
  assert.equal(none.refused, true);
  assert.equal(none.reason, "no_pending_confirmation");

  const badLog = captureLog();
  const bad = runConfirm(
    [PENDING_ID, "--decline", "--state-dir", okDir, "--json"],
    { env, log: badLog.log, now: 1600 },
  );
  assert.equal(bad.refused, true);
  assert.equal(bad.reason, "already_answered");
  assert.equal(badLog.json().reason, "already_answered");

  const lateLog = captureLog();
  const late = runConfirm([PENDING_ID, "--decline", "--state-dir", okDir], {
    env,
    log: lateLog.log,
    now: 5000,
  });
  assert.equal(late.reason, "confirmation_expired");
  assert.match(lateLog.text(), /confirm refused: confirmation_expired/);

  assert.throws(
    () =>
      runConfirm([PENDING_ID, "--state-dir", okDir], { env, log: () => {} }),
    /one of --ok or --decline/,
  );
  assert.throws(
    () => runConfirm([PENDING_ID, "--ok", "--decline"], { env, log: () => {} }),
    /exactly one of --ok or --decline/,
  );
  assert.throws(
    () => runConfirm(["--ok"], { env, log: () => {} }),
    /confirmId/,
  );
});

test("CLI confirm exits 1 on a refusal and 0 on a written answer", (t) => {
  const env = {
    PATH: process.env.PATH ?? "",
    BRAID_HOME: tempDir(t),
    HOME: tempDir(t),
  };
  const stateDir = join(tempDir(t), "state");
  const spawn = (args) =>
    spawnSync(process.execPath, [CLI, "confirm", ...args], {
      cwd: MODULE_DIR,
      env,
      encoding: "utf8",
      timeout: 30000,
    });

  const none = spawn([PENDING_ID, "--ok", "--state-dir", stateDir, "--json"]);
  assert.equal(none.status, 1, none.stderr);
  const noneOut = JSON.parse(none.stdout);
  assert.equal(noneOut.refused, true);
  assert.equal(noneOut.reason, "no_pending_confirmation");

  writePending(stateDir, pendingOf({ expiresAt: Date.now() + 60000 }));
  const ok = spawn([PENDING_ID, "--ok", "--state-dir", stateDir, "--json"]);
  assert.equal(ok.status, 0, ok.stderr);
  const okOut = JSON.parse(ok.stdout);
  assert.equal(okOut.confirmId, PENDING_ID);
  assert.equal(okOut.ok, true);

  const again = spawn([PENDING_ID, "--ok", "--state-dir", stateDir, "--json"]);
  assert.equal(again.status, 1);
  assert.equal(JSON.parse(again.stdout).reason, "already_answered");
});

test("CLI run --wait-confirm offline answers through the mailbox, ends done and clears the files", async (t) => {
  const root = tempDir(t);
  const env = { BRAID_HOME: root, HOME: root };
  mkdirSync(join(root, "controller"), { recursive: true });
  writeFileSync(
    join(root, "controller", "config.json"),
    JSON.stringify({ safety: { mode: "strict" } }),
  );
  const stateDir = join(root, "state");
  const runsDir = join(root, "runs");
  const capture = captureLog();
  let seenId = null;
  const output = await runLoop(
    [
      "--goal",
      "Отправь Ане в Telegram, что я опоздаю на десять минут",
      "--trace",
      RISKY_TRACE,
      "--wait-confirm",
      "--state-dir",
      stateDir,
      "--runs-dir",
      runsDir,
      "--json",
    ],
    {
      env,
      log: capture.log,
      confirmChannel: {
        onAwaiting: (pending) => {
          seenId = pending.confirmId;
          writeAnswer(stateDir, {
            confirmId: pending.confirmId,
            ok: true,
            at: Date.now(),
          });
        },
      },
    },
  );
  assert.equal(output.status, "done");
  assert.equal(output.summary.executed, 1);
  const entries = auditLines(output.auditPath);
  assert.deepEqual(
    entries.map((e) => e.type),
    ["decision", "confirm", "execute", "verify", "decision", "refused"],
  );
  assert.equal(entries[1].id, seenId);
  assert.equal(entries[1].accepted, true);
  assert.equal(entries[2].status, "executed");
  assert.equal(readPending(stateDir), null);
  assert.equal(readAnswer(stateDir), null);

  await assert.rejects(
    () =>
      runLoop(
        ["--goal", "g", "--trace", RISKY_TRACE, "--state-dir", stateDir],
        { env, log: () => {} },
      ),
    /--state-dir requires --wait-confirm/,
  );
});

// ── Status snapshot ─────────────────────────────────────────────────────────

test("status reads the confirm state dir: pending shape, expired flag and missing dir tolerance", (t) => {
  const root = tempDir(t);
  const env = { BRAID_HOME: root, HOME: root };
  const runsDir = join(root, "runs");
  const stateDir = join(root, "state");
  const base = { env, runsDir, stateDir, now: 1500 };
  const absent = buildControllerStatus({
    ...base,
    runsDir: join(root, "absent"),
  });
  assert.equal(absent.confirm.pending, null);

  writePending(stateDir, pendingOf({ expiresAt: 2000 }));
  const live = buildControllerStatus(base);
  assert.deepEqual(live.confirm.pending, {
    confirmId: PENDING_ID,
    goal: "send the message",
    expiresAt: 2000,
    expired: false,
  });
  const expired = buildControllerStatus({ ...base, now: 2001 });
  assert.equal(expired.confirm.pending.expired, true);

  // Malformed pending yields null instead of throwing.
  writeFileSync(join(stateDir, PENDING_FILE), "not-json", { mode: 0o600 });
  const malformed = buildControllerStatus(base);
  assert.equal(malformed.confirm.pending, null);

  // The state dir defaults to <braid home>/controller and reads the file.
  const defaultState = join(root, "controller");
  writePending(defaultState, pendingOf());
  const fromConfig = buildControllerStatus({ env, runsDir, now: 1500 });
  assert.equal(fromConfig.confirm.stateDir, defaultState);
  assert.equal(fromConfig.confirm.pending.confirmId, PENDING_ID);

  // status --json accepts --state-dir and carries the same object.
  const log = captureLog();
  runStatus(["--json", "--runs-dir", runsDir, "--state-dir", defaultState], {
    env,
    log: log.log,
    now: 1500,
  });
  const parsed = log.json();
  assert.equal(parsed.confirm.pending.confirmId, PENDING_ID);
  assert.equal(parsed.confirm.pending.expired, false);
});

// ── Config section ──────────────────────────────────────────────────────────

test("config confirm section: defaults, strict validation and resolution under the braid home", (t) => {
  const config = defaultConfig();
  assert.deepEqual(config.confirm, DEFAULT_CONFIRM);
  assert.deepEqual(config.confirm, { stateDir: "controller" });
  assert.equal(validateConfig({}).config.confirm.stateDir, "controller");
  assert.equal(
    validateConfig({ confirm: { stateDir: "/tmp/jev-confirm" } }).config.confirm
      .stateDir,
    "/tmp/jev-confirm",
  );
  assert.throws(
    () => validateConfig({ confirm: { stateDir: 5 } }),
    /confirm\.stateDir/,
  );
  assert.throws(
    () => validateConfig({ confirm: "nope" }),
    /confirm must be an object/,
  );
  const warned = validateConfig({ confirm: { extra: true } });
  assert.match(
    warned.warnings.join("\n"),
    /unknown config key "confirm\.extra"/,
  );
  assert.equal("extra" in warned.config.confirm, false);

  const root = tempDir(t);
  assert.equal(
    resolveConfirmStateDir(defaultConfig(), { env: { BRAID_HOME: root } }),
    join(root, "controller"),
  );
  assert.equal(
    resolveConfirmStateDir(
      { confirm: { stateDir: "/tmp/absolute-confirm" } },
      { env: { BRAID_HOME: root } },
    ),
    "/tmp/absolute-confirm",
  );
  assert.equal(
    resolveConfirmStateDir(defaultConfig(), {
      env: { BRAID_HOME: "relative" },
    }),
    null,
  );
});

// ── Planted tamper controls ─────────────────────────────────────────────────

async function loadMutatedChannel(t, source) {
  const dir = tempDir(t, "jev-confirm-tamper-");
  const target = join(dir, "confirm-channel-mutant.mjs");
  writeFileSync(target, source);
  return import(pathToFileURL(target).href);
}

async function mailboxPredicate(t, mod) {
  const dir = join(tempDir(t, "jev-confirm-pred-"), "state");
  mod.writePending(dir, pendingOf({ askedAt: 0, expiresAt: 1000 }));
  const mismatch = mod.answerConfirm(dir, {
    confirmId: OTHER_ID,
    ok: true,
    now: 500,
  });
  const mismatchRefused =
    mismatch?.refused === true && mismatch?.reason === "confirmation_mismatch";
  const expired = mod.answerConfirm(dir, {
    confirmId: PENDING_ID,
    ok: true,
    now: 1001,
  });
  const expiredRefused =
    expired?.refused === true && expired?.reason === "confirmation_expired";
  const mode = statSync(join(dir, PENDING_FILE)).mode & 0o777;
  return mismatchRefused && expiredRefused && mode === 0o600;
}

test("planted tamper: removing the id match, the expiry guard or the file mode reddens the mailbox checks", async (t) => {
  const source = readFileSync(join(MODULE_DIR, "confirm-channel.mjs"), "utf8");

  // Unmutated source passes the predicate first.
  const baseline = await loadMutatedChannel(t, source);
  assert.equal(await mailboxPredicate(t, baseline), true);

  // Mutant 1: the id match check is removed, so a mismatched answer is written.
  const idMatch = `  if (pending.confirmId !== confirmId) {`;
  assert.ok(source.includes(idMatch), "the id match check text must exist");
  const noIdMatch = await loadMutatedChannel(
    t,
    source.replace(idMatch, `  if (false) {`),
  );
  assert.equal(await mailboxPredicate(t, noIdMatch), false);

  // Mutant 2: the expiry guard is removed, so an expired answer is written.
  const expiryGuard = `  if (at > pending.expiresAt) {`;
  assert.ok(source.includes(expiryGuard), "the expiry guard text must exist");
  const noExpiry = await loadMutatedChannel(
    t,
    source.replace(expiryGuard, `  if (false) {`),
  );
  assert.equal(await mailboxPredicate(t, noExpiry), false);

  // Mutant 3: the file mode is widened, so the 600 check fails.
  const modeLine = `export const FILE_MODE = 0o600;`;
  assert.ok(source.includes(modeLine), "the file mode text must exist");
  const wideMode = await loadMutatedChannel(
    t,
    source.replace(modeLine, `export const FILE_MODE = 0o644;`),
  );
  assert.equal(await mailboxPredicate(t, wideMode), false);
});
