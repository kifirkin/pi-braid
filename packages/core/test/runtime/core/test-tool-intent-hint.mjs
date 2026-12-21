/**
 * Test: context-management/tool-intent.ts — a reasoning text that names a
 * deferred family with intent gets one hint, never an automatic activation.
 *
 * Contract:
 *   (a) A family word inside an intent verb's reach triggers the hint only
 *       while the family's deferred tools are registered and none is active;
 *       a family with an active tool or with only direct tools does not.
 *   (b) A negated mention, a topic mention without an intent verb, and a
 *       family already hinted stay silent.
 *   (c) The message_end handler sends one steer message per hint, bounded by
 *       MAX_HINTS_PER_SESSION, and never calls setActiveTools.
 *
 * Hermetic: HOME is redirected to a temp dir before the dist imports.
 */

import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "tool-intent-hint-"));
process.env.HOME = FAKE_HOME;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const DIST = join(ROOT, "dist");
const {
  findToolIntentHints,
  registerToolIntentHint,
  MAX_HINTS_PER_SESSION,
} = await import(join(DIST, "extensions", "context-management", "tool-intent.js"));
const { beginTurn } = await import(join(DIST, "lib", "enforcement", "turn-dedup.js"));
const { clearAllBuckets } = await import(join(DIST, "lib", "utils", "injection-tracker.js"));

const ALL_TOOLS = [
  { name: "browser_eval", exposure: "deferred" },
  { name: "browser_navigate", exposure: "deferred" },
  { name: "herdr_layout", exposure: "deferred" },
  { name: "web_search", exposure: "direct" },
  { name: "read", exposure: "direct" },
];

test("(a) intent + deferred + inactive family triggers; active or direct does not", () => {
  const hit = findToolIntentHints("Let me use the browser to check the page.", ALL_TOOLS, ["read"]);
  assert.deepEqual(hit.map((h) => h.family), ["browser"]);
  assert.deepEqual(hit[0].tools, ["browser_navigate", "browser_eval"]);

  assert.equal(
    findToolIntentHints("Let me use the browser to check the page.", ALL_TOOLS, ["browser_eval"]).length,
    0,
    "a family with an active tool needs no hint",
  );
  assert.equal(
    findToolIntentHints("I need to use a web search here.", ALL_TOOLS, ["read"]).length,
    0,
    "only deferred/codemode-family tools count",
  );
});

test("(b) negation, topic mention and an already-hinted family stay silent", () => {
  assert.equal(
    findToolIntentHints("There is no browser to use here, avoid chrome.", ALL_TOOLS, ["read"]).length,
    0,
    "negated mention",
  );
  assert.equal(
    findToolIntentHints("The browser history is interesting context.", ALL_TOOLS, ["read"]).length,
    0,
    "topic mention without an intent verb",
  );
  assert.equal(
    findToolIntentHints("use herdr now", ALL_TOOLS, ["read"], new Set(["herdr"])).length,
    0,
    "already hinted family",
  );
});

function fakePi(allTools) {
  const handlers = {};
  const sent = [];
  let active = ["read"];
  return {
    handlers,
    sent,
    on: (event, handler) => {
      handlers[event] = handler;
    },
    getAllTools: () => allTools,
    getActiveTools: () => active,
    setActiveTools: () => {
      throw new Error("setActiveTools must not be called by the hint module");
    },
    sendMessage: (params, options) => {
      sent.push({ params, options });
    },
  };
}

function fakeCtx() {
  return {
    sessionManager: { getSessionId: () => `tool-intent-${Math.random()}` },
    cwd: FAKE_HOME,
  };
}

test("(c) message_end sends one hint message, bounded per session, never activates", () => {
  beginTurn();
  clearAllBuckets();
  const pi = fakePi(ALL_TOOLS);
  registerToolIntentHint(pi);
  const ctx = fakeCtx();
  const assistant = (thinking) => ({
    message: { role: "assistant", content: [{ type: "thinking", thinking }] },
  });

  pi.handlers.message_end(assistant("let me use the browser to see the page"), ctx);
  assert.equal(pi.sent.length, 1, "one hint");
  const text = pi.sent[0].params.content[0].text;
  assert.ok(text.includes("[TOOL HINT]"), "has the hint envelope");
  assert.ok(text.includes("browser"), "names the family");
  assert.ok(text.includes("tool_search"), "names the way in");
  assert.equal(pi.sent[0].params.details.family, "browser");

  // Same family again and another turn: not sent twice.
  beginTurn();
  pi.handlers.message_end(assistant("let me call the browser again"), ctx);
  assert.equal(pi.sent.length, 1, "a family is hinted once per session");

  // Hard bound: MAX_HINTS_PER_SESSION.
  beginTurn();
  pi.handlers.message_end(assistant("let me use herdr now"), ctx);
  beginTurn();
  pi.handlers.message_end(assistant("let me use the browser again and use herdr"), ctx);
  assert.ok(pi.sent.length <= MAX_HINTS_PER_SESSION, "bounded per session");
});
