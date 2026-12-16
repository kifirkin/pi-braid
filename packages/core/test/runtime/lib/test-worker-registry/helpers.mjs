/**
 * Shared fixtures for the worker-registry test: temp project and git-repo
 * builders, the per-project registry path lookup, and the session/result-block
 * builders plus mtime pinning. Exports functions and asserts nothing on its own.
 */

import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getWorkersFilePath } from "../../../../dist/lib/config/braid-paths.js";

/** Fresh project dir per test — registry state never leaks across tests. */
function freshProject() {
  return mkdtempSync(join(tmpdir(), "workers-project-"));
}

/** Fresh git repo on main with one base commit. */
function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), "workers-repo-"));
  gitIn(repo, "init", "-q", "-b", "main");
  gitIn(repo, "config", "user.email", "test@example.com");
  gitIn(repo, "config", "user.name", "test");
  gitIn(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "base.txt"), "base\n");
  gitIn(repo, "add", "-A");
  gitIn(repo, "commit", "-q", "-m", "base");
  return repo;
}

function gitIn(repo, ...args) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf-8" }).trim();
}

function branchExistsIn(repo, branch) {
  return gitIn(repo, "branch", "--list", branch).length > 0;
}

function registryFile(project) {
  return getWorkersFilePath(project);
}

/** Write a session JSONL fixture; one JSON object per line. */
function writeSession(dir, lines) {
  const file = join(dir, "session.jsonl");
  writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf-8");
  return file;
}

function assistantTurn(text) {
  return { type: "message", message: { role: "assistant", content: [{ type: "text", text }] } };
}

/** A result-schema block per the subagent contract design (§2.3). */
function resultBlock(overrides = {}) {
  const block = {
    worker: "fixture",
    spec: "research",
    status: "completed",
    output_file: "/tmp/report.md",
    artifacts: [],
    gate_evidence: [],
    claims: [],
    blocked_reason: null,
    next: "none",
    ...overrides,
  };
  return "```json\n" + JSON.stringify(block, null, 2) + "\n```";
}

function fencedJson(raw) {
  return "```json\n" + raw + "\n```";
}

/**
 * Set a file's mtime relative to a spawn timestamp. The offset is explicit,
 * so the evidence judgment cannot ride on filesystem timestamp granularity.
 */
function pinMtime(file, spawnedIso, offsetMs) {
  const at = new Date(Date.parse(spawnedIso) + offsetMs);
  utimesSync(file, at, at);
}

export {
  freshProject,
  makeRepo,
  gitIn,
  branchExistsIn,
  registryFile,
  writeSession,
  assistantTurn,
  resultBlock,
  fencedJson,
  pinMtime,
};
