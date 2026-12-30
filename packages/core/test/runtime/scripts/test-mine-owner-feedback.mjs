import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const {
  extractCandidates,
  mineOwnerFeedback,
  isOwnerCorrectionCandidate,
  redactSecrets,
  truncateQuote,
  isWorkerBriefText,
} = await import(join(ROOT, "scripts/lib/owner-feedback-miner.mjs"));

function userEntry(text, timestamp = 1700000000000) {
  return {
    type: "message",
    timestamp,
    message: { role: "user", content: [{ type: "text", text }] },
  };
}

test("owner correction seen in two sessions becomes one clustered proposal with two citations", () => {
  const correction = "why you keep doing everything manually instead of delegating the work";
  const result = mineOwnerFeedback([
    { sessionFile: "session-a.jsonl", entries: [userEntry(correction, 1700000000001)] },
    { sessionFile: "session-b.jsonl", entries: [null, userEntry(correction, 1700000000002)] },
  ]);
  assert.equal(result.proposals.length, 1);
  assert.equal(result.observations, 0);
  const proposal = result.proposals[0];
  assert.equal(proposal.status, "proposed");
  assert.equal(proposal.theme, "delegation");
  assert.equal(proposal.suggested_layer, "identity");
  assert.ok(proposal.confidence >= 0.7 && proposal.confidence <= 0.95);
  assert.equal(proposal.evidence.length, 2);
  assert.deepEqual(
    proposal.evidence.map((entry) => `${entry.sessionFile}:${entry.line}`),
    ["session-a.jsonl:1", "session-b.jsonl:2"],
  );
  assert.ok(proposal.evidence.every((entry) => entry.quote.length <= 140));
  assert.ok(proposal.suggested_change.length > 0);
});

test("worker brief, whisper envelope and tool-result lines are ignored", () => {
  const entries = [
    userEntry(
      "Read the file /tmp/prompts/braid-signals.md and execute it strictly. BRAID_SESSION_ROLE=worker why you do it",
    ),
    userEntry(
      "You are `braid-p1-signals` (non-interactive). why you keep ignoring the brief and doing everything manually",
    ),
    userEntry(
      "[braid-whisper - enforcement @ now] why you ignored the watchdog warning and kept going manually",
    ),
    { type: "message", message: { role: "user", content: [{ type: "tool_result", text: "why you failed" }] } },
  ];
  const result = mineOwnerFeedback([{ sessionFile: "session-a.jsonl", entries }]);
  assert.equal(result.candidates, 0);
  assert.equal(result.proposals.length, 0);
  assert.equal(result.observations, 0);
  assert.equal(isWorkerBriefText(entries[0].message.content[0].text), true);
  assert.equal(isOwnerCorrectionCandidate(entries[2].message.content[0].text), null);
});

test("pure acknowledgements and short fragments are ignored", () => {
  for (const text of ["ok", "okay", "continue", "retry", "amazing", "nice", "let's continue", "да", "продолжай", "ретрай", "ок", "хорошо"]) {
    const entry = userEntry(text);
    assert.equal(extractCandidates([entry], "session-a.jsonl").length, 0, `ack ignored: ${text}`);
  }
  const fragment = userEntry("why stop");
  assert.equal(extractCandidates([fragment], "session-a.jsonl").length, 0, "marker with <=4 tokens ignored");
  const codeOnly = userEntry("why you did this\n```\nwhy you did this again\n```");
  assert.equal(extractCandidates([codeOnly], "session-a.jsonl").length, 0);
});

test("secret-like substrings are redacted and quotes truncated to 140 chars", () => {
  const hexSecret = "a".repeat(64);
  const text =
    `why you pasted sk-ABCDEFGH12345678 Bearer abcdefghijklmnopqrstuvwx api_key=supersecretvalue ` +
    `${hexSecret} and kept the wrong manual workflow going for a very long time ` +
    "adding more filler words here to exceed the quote limit by a wide margin";
  const redacted = redactSecrets(text);
  assert.ok(!redacted.includes("sk-ABCDEFGH12345678"));
  assert.ok(!redacted.includes("Bearer abcdefghijklmnopqrstuvwx"));
  assert.ok(!redacted.includes("api_key=supersecretvalue"));
  assert.ok(!redacted.includes(hexSecret));
  assert.ok(redacted.includes("[REDACTED]"));
  const candidate = isOwnerCorrectionCandidate(text);
  assert.ok(candidate);
  assert.ok(candidate.quote.length <= 140);
  assert.equal(truncateQuote("x".repeat(200)).length, 140);
  assert.ok(!candidate.text.includes("ABCDEFGH12345678"));
});

test("single-session correction is an observation only, never a proposal", () => {
  const result = mineOwnerFeedback([
    {
      sessionFile: "session-a.jsonl",
      entries: [userEntry("why you keep ignoring the watchdog signal noise")],
    },
  ]);
  assert.equal(result.proposals.length, 0);
  assert.equal(result.observations, 1);
});

test("CLI dry-run writes zero files and prints a JSON summary", () => {
  const dir = mkdtempSync(join(tmpdir(), "feedback-miner-"));
  try {
    const sessionsDir = join(dir, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const text = "why you keep ignoring the watchdog signal after it fired again";
    const line = JSON.stringify(userEntry(text, 1700000000003));
    writeFileSync(join(sessionsDir, "a.jsonl"), `${line}\n`);
    writeFileSync(join(sessionsDir, "b.jsonl"), `${line}\n`);
    const outPath = join(dir, "proposals.jsonl");
    const script = join(ROOT, "scripts/mine-owner-feedback.mjs");
    const run = spawnSync(
      process.execPath,
      [script, "--sessions", sessionsDir, "--out", outPath, "--dry-run"],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr);
    const summary = JSON.parse(run.stdout.trim());
    assert.equal(summary.dryRun, true);
    assert.equal(summary.outWritten, false);
    assert.equal(summary.sessions, 2);
    assert.equal(summary.proposals, 1);
    assert.equal(existsSync(outPath), false, "dry-run writes no output file");

    const runNoOut = spawnSync(
      process.execPath,
      [script, "--session", join(sessionsDir, "a.jsonl"), "--session", join(sessionsDir, "b.jsonl")],
      { encoding: "utf8" },
    );
    assert.equal(runNoOut.status, 0, runNoOut.stderr);
    const noOutSummary = JSON.parse(runNoOut.stdout.trim());
    assert.equal(noOutSummary.outWritten, false);
    assert.equal(noOutSummary.dryRun, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
