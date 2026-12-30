import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "braid-feedback-home-"));
const BRAID_HOME = mkdtempSync(join(tmpdir(), "braid-feedback-state-"));
process.env.HOME = FAKE_HOME;
process.env.BRAID_HOME = BRAID_HOME;
mkdirSync(join(FAKE_HOME, ".pi", "agent"), { recursive: true });
const FAKE_SCRIPT = join(FAKE_HOME, "fake-miner.mjs");
writeFileSync(FAKE_SCRIPT, "process.exit(0);\n");
process.env.BRAID_FEEDBACK_MINER_SCRIPT = FAKE_SCRIPT;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const DIST = join(ROOT, "dist");
const { default: feedbackMinerExtension, tryStartFeedbackMiner } = await import(
  join(DIST, "extensions", "self", "feedback-miner", "index.js")
);
const { getEntry } = await import(join(DIST, "extensions", "manifest.js"));

function fakePi() {
  const handlers = new Map();
  const sent = [];
  return {
    handlers,
    sent,
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool() {},
    getAllTools: () => [],
    getActiveTools: () => [],
    sendMessage(params) {
      sent.push(params);
    },
    sendUserMessage() {},
  };
}

test("manifest registers the feedback miner as a default-on extension", () => {
  const entry = getEntry("feedback-miner");
  assert.ok(entry, "manifest carries feedback-miner");
  assert.equal(entry.disabledByDefault ?? false, false);
});

test("extension registers lifecycle handlers and injects no prompt or message", () => {
  const pi = fakePi();
  feedbackMinerExtension(pi);
  assert.equal(pi.handlers.get("session_start")?.length, 1);
  assert.equal(pi.handlers.get("session_shutdown")?.length, 1);
  process.env.BRAID_FEEDBACK_MINER = "0";
  for (const handler of pi.handlers.get("session_shutdown") ?? []) handler({}, {});
  assert.equal(pi.sent.length, 0);
  assert.equal(existsSync(join(BRAID_HOME, "self-review", "feedback-miner-state.json")), false);
});

test("role-marked delegated session and disable switch skip the trigger", () => {
  const statePath = join(BRAID_HOME, "self-review", "feedback-miner-state.json");
  process.env.BRAID_SESSION_ROLE = "child";
  delete process.env.BRAID_FEEDBACK_MINER;
  assert.equal(tryStartFeedbackMiner(Date.now()), false);
  assert.equal(existsSync(statePath), false);

  delete process.env.BRAID_SESSION_ROLE;
  process.env.BRAID_FEEDBACK_MINER = "0";
  assert.equal(tryStartFeedbackMiner(Date.now()), false);
  assert.equal(existsSync(statePath), false);
  delete process.env.BRAID_FEEDBACK_MINER;
});
