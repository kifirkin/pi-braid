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
