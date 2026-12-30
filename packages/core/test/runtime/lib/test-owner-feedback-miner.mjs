import { test } from "node:test";
import assert from "node:assert/strict";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const {
  clusterSignature,
  dedupeCandidateRecords,
  extractCandidates,
  isMinerDue,
  mergeSessionCandidates,
  mineOwnerFeedbackFromCandidates,
  planIncrementalRead,
  redactSecrets,
  toCandidateRecord,
} = await import(join(ROOT, "scripts/lib/owner-feedback-miner.mjs"));

function userEntry(text, timestamp = 1700000000000) {
  return {
    type: "message",
    timestamp,
    message: { role: "user", content: [{ type: "text", text }] },
  };
}

test("external token and secret shapes are redacted before quotes are stored", () => {
  const secret = [
    "Bearer abcdefghijklmnopqrstuvwx",
    "Authorization: Basic dXNlcjpwYXNz",
    "api_key=supersecretvalue",
    "sk-ABCDEFGH12345678",
    "a".repeat(64),
  ].join(" ");
  const redacted = redactSecrets(secret);
  for (const part of ["abcdefghijklmnopqrstuvwx", "dXNlcjpwYXNz", "supersecretvalue", "sk-ABCDEFGH12345678", "a".repeat(64)]) {
    assert.ok(!redacted.includes(part), `secret removed: ${part.slice(0, 12)}`);
  }
  assert.match(redacted, /\[REDACTED\]/);
});

test("cluster signature is stable across sessions and mapped from extracted candidates", () => {
  const correction = "why you keep doing everything manually instead of delegating";
  const candidatesA = extractCandidates([userEntry(correction)], "a.jsonl");
  const candidatesB = extractCandidates([null, userEntry(correction)], "b.jsonl");
  const mined = mineOwnerFeedbackFromCandidates([
    { sessionFile: "a.jsonl", candidates: candidatesA },
    { sessionFile: "b.jsonl", candidates: candidatesB },
  ]);
  assert.equal(mined.proposals.length, 1);
  const proposal = mined.proposals[0];
  assert.equal(proposal.sessions, 2);
  assert.equal(proposal.signature, proposal.clusterId);
  assert.equal(
    proposal.signature,
    clusterSignature(proposal.suggested_layer, proposal.theme, candidatesA[0].normalized),
  );
  assert.equal(proposal.evidence.length, 2);

  const record = toCandidateRecord(proposal, "2026-01-02T03:04:05.000Z");
  assert.equal(record.kind, "feedback-candidate");
  assert.equal(record.schema, 1);
  assert.equal(record.signature, proposal.signature);
});

test("identical observations inside one session never become a proposal", () => {
  const correction = "why you keep ignoring the watchdog signal";
  const mined = mineOwnerFeedbackFromCandidates([
    {
      sessionFile: "only.jsonl",
      candidates: extractCandidates([userEntry(correction), userEntry(correction)], "only.jsonl"),
    },
  ]);
  assert.equal(mined.proposals.length, 0);
  assert.equal(mined.observations, 1);
});

test("candidate dedupe keeps the newest stronger record per signature", () => {
  const base = {
    kind: "feedback-candidate",
    schema: 1,
    minedAt: "2026-01-01T00:00:00.000Z",
    signature: "feedback|identity|delegation|abc",
    clusterId: "feedback|identity|delegation|abc",
    theme: "delegation",
    suggested_layer: "identity",
    suggested_change: "change",
    status: "proposed",
    confidence: 0.7,
    sessions: 2,
    firstSeen: "",
    lastSeen: "",
    evidence: [],
  };
  const deduped = dedupeCandidateRecords([
    base,
    { ...base, sessions: 4, confidence: 0.8, minedAt: "2026-01-02T00:00:00.000Z" },
    { ...base, sessions: 3, confidence: 0.75, minedAt: "2026-01-03T00:00:00.000Z" },
  ]);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].sessions, 4);
  assert.equal(deduped[0].minedAt, "2026-01-02T00:00:00.000Z");
});

test("incremental read planner handles unchanged, appended, capped tail and shrink", () => {
  const same = planIncrementalRead({ offset: 100, size: 200, mtimeMs: 10 }, { size: 200, mtimeMs: 10 }, 64);
  assert.deepEqual(same, { startOffset: 100, endOffset: 100, unchanged: true, reset: false });

  const appended = planIncrementalRead({ offset: 100, size: 200, mtimeMs: 10 }, { size: 260, mtimeMs: 11 }, 1024);
  assert.equal(appended.startOffset, 100);
  assert.equal(appended.endOffset, 260);
  assert.equal(appended.unchanged, false);
  assert.equal(appended.reset, false);

  const capped = planIncrementalRead({ offset: 0, size: 100, mtimeMs: 10 }, { size: 1000, mtimeMs: 11 }, 200);
  assert.equal(capped.startOffset, 800);
  assert.equal(capped.endOffset, 1000);

  const shrunk = planIncrementalRead({ offset: 500, size: 600, mtimeMs: 10 }, { size: 100, mtimeMs: 12 }, 200);
  assert.equal(shrunk.startOffset, 0);
  assert.equal(shrunk.endOffset, 100);
  assert.equal(shrunk.reset, true);
});

test("session candidate merge dedupes normalized text and enforces the cap", () => {
  const one = extractCandidates([userEntry("why you keep ignoring the watchdog signal")], "s.jsonl")[0];
  const merged = mergeSessionCandidates([one], [{ ...one, line: 9 }], 10);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].line, 1);

  const many = [];
  for (let i = 0; i < 5; i += 1) {
    many.push({ ...one, normalized: `unique-${i}`, text: `why you repeated correction ${i}` });
  }
  assert.equal(mergeSessionCandidates([], many, 3).length, 3);
});

test("miner due predicate honors interval and malformed timestamps", () => {
  const now = Date.parse("2026-01-02T12:00:00.000Z");
  assert.equal(isMinerDue(null, now, 1000), true);
  assert.equal(isMinerDue("not-a-date", now, 1000), true);
  assert.equal(isMinerDue("2026-01-02T11:59:00.000Z", now, 61_000), false);
  assert.equal(isMinerDue("2026-01-02T11:58:00.000Z", now, 60_000), true);
});
