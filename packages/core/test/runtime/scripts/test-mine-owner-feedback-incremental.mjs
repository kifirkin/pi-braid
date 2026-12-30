import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SCRIPT = join(ROOT, "scripts", "mine-owner-feedback.mjs");

function userLine(text) {
  return `${JSON.stringify({ type: "message", timestamp: Date.now(), message: { role: "user", content: [{ type: "text", text }] } })}\n`;
}

test("incremental CLI appends only changed candidate records and tracks watermarks", () => {
  const dir = mkdtempSync(join(tmpdir(), "feedback-miner-inc-"));
  try {
    const sessions = join(dir, "sessions");
    mkdirSync(sessions, { recursive: true });
    const correction = "why you keep doing everything manually instead of delegating";
    writeFileSync(join(sessions, "a.jsonl"), userLine(correction));
    writeFileSync(join(sessions, "b.jsonl"), userLine(correction));
    const out = join(dir, "store", "feedback-candidates.jsonl");
    const state = join(dir, "store", "feedback-miner-state.json");

    const first = spawnSync(
      process.execPath,
      [
        SCRIPT,
        "--sessions",
        sessions,
        "--self-review-store",
        join(dir, "store"),
        "--max-age-hours",
        "24",
        "--limit-sessions",
        "10",
      ],
      { encoding: "utf8" },
    );
    assert.equal(first.status, 0, first.stderr);
    const firstSummary = JSON.parse(first.stdout.trim());
    assert.equal(firstSummary.proposals, 1);
    assert.equal(firstSummary.appended, 1);
    assert.equal(existsSync(out), true);
    assert.equal(existsSync(state), true);
    const firstLines = readFileSync(out, "utf8").trim().split("\n");
    assert.equal(firstLines.length, 1);
    const record = JSON.parse(firstLines[0]);
    assert.equal(record.kind, "feedback-candidate");
    assert.ok(record.signature);

    const second = spawnSync(
      process.execPath,
      [SCRIPT, "--sessions", sessions, "--self-review-store", join(dir, "store"), "--max-age-hours", "24"],
      { encoding: "utf8" },
    );
    assert.equal(second.status, 0, second.stderr);
    const secondSummary = JSON.parse(second.stdout.trim());
    assert.equal(secondSummary.appended, 0);
    assert.equal(secondSummary.skipped, 1);
    assert.equal(readFileSync(out, "utf8").trim().split("\n").length, 1);

    writeFileSync(join(sessions, "c.jsonl"), userLine(correction));
    const third = spawnSync(
      process.execPath,
      [SCRIPT, "--sessions", sessions, "--self-review-store", join(dir, "store"), "--max-age-hours", "24"],
      { encoding: "utf8" },
    );
    assert.equal(third.status, 0, third.stderr);
    const thirdSummary = JSON.parse(third.stdout.trim());
    assert.equal(thirdSummary.appended, 1);
    const lines = readFileSync(out, "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
    const parsedState = JSON.parse(readFileSync(state, "utf8"));
    assert.ok(parsedState.lastRunAt);
    assert.ok(Object.keys(parsedState.sessions).length >= 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("incremental feed exports singleton themes, skips custom_message, and keeps file line numbers", () => {
  const dir = mkdtempSync(join(tmpdir(), "feedback-miner-line-"));
  try {
    const sessions = join(dir, "sessions");
    mkdirSync(sessions, { recursive: true });
    const correction = "why you keep doing everything manually instead of delegating";
    const noise = "why you keep breaking things custom note noise";
    const assistantLine = `${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "reply" }] } })}\n`;
    const customLine = `${JSON.stringify({ type: "custom_message", customType: "orchestrator-note", message: { role: "user", content: [{ type: "text", text: noise }] } })}\n`;
    const body = assistantLine + assistantLine + customLine + assistantLine + userLine(correction);
    const sessionFile = join(sessions, "solo.jsonl");
    writeFileSync(sessionFile, body);
    // Second session with different wording so neither cluster has 2 sessions
    writeFileSync(join(sessions, "other.jsonl"), userLine("stop spamming desktop notices on every exit code"));
    const store = join(dir, "store");

    const res = spawnSync(
      process.execPath,
      [SCRIPT, "--sessions", sessions, "--self-review-store", store, "--max-age-hours", "24"],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    const out = join(store, "feedback-candidates.jsonl");
    const recs = readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(recs.length >= 2, `expected singleton clusters in digest feed, got ${recs.length}`);
    assert.ok(recs.some((r) => r.sessions === 1), "singleton theme must be exported for digest metrics");
    const rec = recs.find((r) => r.evidence?.[0]?.sessionFile === sessionFile);
    assert.ok(rec, "session singleton record present");
    assert.equal(rec.evidence[0].line, 5);
    const fifth = JSON.parse(body.split("\n")[4]);
    assert.equal(fifth.message.content[0].text, correction);
    for (const r of recs) {
      assert.equal(typeof r.theme, "string");
      assert.ok(r.theme.length > 0);
      for (const ev of r.evidence) assert.ok(!ev.quote.includes(noise));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
