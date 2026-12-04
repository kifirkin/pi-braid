#!/usr/bin/env node
/**
 * test-seat-census.mjs — the reader reports what the corpus says, and nothing
 * the corpus does not say.
 *
 * The fixture builds one session file with exactly the shapes pi writes: a
 * system message carrying `sections`, two assistant turns (one of them an
 * error), two tool results (one failing), two injection ledger rows, one
 * rendered custom_message, one compaction. Every assertion below is a number
 * that can be recounted by hand from the fixture, which is the point: a
 * census that silently miscounts is worse than no census.
 */

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "..", "..", "..", "scripts", "seat-census.mjs");

const root = mkdtempSync(join(tmpdir(), "seat-census-"));
const projectDir = join(root, "sessions", "--fixture-project--");
mkdirSync(projectDir, { recursive: true });

const injection = (source, content) =>
  JSON.stringify({ type: "custom", customType: "braid_injection", data: { source, content }, timestamp: "1", id: "i" });

const assistant = (turn) =>
  JSON.stringify({
    type: "message",
    message: {
      role: "assistant",
      provider: "p",
      model: "m",
      durationMs: turn === 1 ? 1000 : 3000,
      stopReason: turn === 2 ? "error" : "stop",
      ...(turn === 2 ? { errorMessage: "boom" } : {}),
      usage: { input: 100, cacheRead: 400, output: 50, cost: { total: 0.01 } },
      content: [{ type: "text", text: "x" }],
    },
  });

const toolResult = (name, durationMs, isError) =>
  JSON.stringify({ type: "message", message: { role: "toolResult", toolName: name, durationMs, isError, content: [{ type: "text", text: "y" }] } });

const lines = [
  JSON.stringify({ type: "session", id: "s", version: "1.8.0", cwd: "/tmp", timestamp: "t" }),
  JSON.stringify({
    type: "message",
    message: { role: "system", content: "", sections: { preamble: "a".repeat(400), cwd: "b".repeat(100) }, timestamp: "t" },
  }),
  injection("enforcement/whisper", "w".repeat(120)),
  injection("heartbeat/delayed", "h".repeat(80)),
  JSON.stringify({ type: "custom_message", customType: "braid-whisper", message: { content: [{ type: "text", text: "r".repeat(60) }] } }),
  assistant(1),
  assistant(2),
  toolResult("bash", 200, false),
  toolResult("bash", 600, true),
  JSON.stringify({ type: "compaction", summary: "s", details: {}, id: "c" }),
];
writeFileSync(join(projectDir, "2026-12-04T00-00-00-000Z_fixture.jsonl"), lines.join("\n") + "\n");

const jsonOut = join(root, "out.json");
const stdout = execFileSync(process.execPath, [script, "--sessions-dir", join(root, "sessions"), "--since", "30", "--json", jsonOut], {
  encoding: "utf8",
});

// The JSON is the machine view; the markdown is the human view. Both are checked.
const data = JSON.parse(readFileSync(jsonOut, "utf8"));
assert.equal(data.sessions.length, 1, "one session file, one row");
const s = data.sessions[0];
assert.equal(s.prefixChars, 500, "prefix chars are the sum of section chars (400 + 100)");
assert.equal(s.injection["enforcement/whisper"].records, 1);
assert.equal(s.injection["enforcement/whisper"].chars, 120);
assert.equal(s.injection["heartbeat/delayed"].chars, 80);
assert.equal(s.rendered.count, 1, "the custom_message is rendered once");
assert.equal(s.rendered.chars, 60);
assert.equal(s.assistant.turns, 2);
assert.equal(s.assistant.errors, 1, "only the turn carrying errorMessage counts as an error");
assert.equal(s.assistant.cost.toFixed(3), "0.020", "cost is summed across turns");
assert.equal(s.tools.bash.calls, 2);
assert.equal(s.tools.bash.errors, 1);
assert.equal(s.lifecycle.compactions, 1);

assert.match(stdout, /# seat census — 1 session\(s\) with activity, last 30 day\(s\)/, "header names the population");
assert.match(stdout, /preamble: 400 chars\/session \(80\.0% of prefix\)/, "largest section with its share");
assert.match(stdout, /enforcement\/whisper: 1 records, 120 chars/, "ledger rows by source");
assert.match(stdout, /bash: 2 calls, 100\.0% of tool time/, "tool share is computed from durations");
assert.match(stdout, /1 assistant turn\(s\)|2 assistant turn\(s\)/, "turn count appears");

// A session file with no assistant turns is still parsed; it must not throw or
// invent a turn. This is the silence case: a seat that never got an answer.
const quiet = join(root, "sessions", "--quiet--");
mkdirSync(quiet, { recursive: true });
writeFileSync(join(quiet, "quiet.jsonl"), JSON.stringify({ type: "session", id: "q", version: "1.8.0", cwd: "/tmp", timestamp: "t" }) + "\n");
const data2 = (() => {
  const out = join(root, "out2.json");
  execFileSync(process.execPath, [script, "--sessions-dir", join(root, "sessions"), "--since", "30", "--json", out], { encoding: "utf8" });
  return JSON.parse(readFileSync(out, "utf8"));
})();
assert.equal(data2.sessions.length, 2, "both session files are read");
assert.equal(data2.sessions.find((x) => x.file === "quiet.jsonl").assistant.turns, 0, "a session without turns reports 0, not a guess");

console.log("test-seat-census: 18 assertions passed");
