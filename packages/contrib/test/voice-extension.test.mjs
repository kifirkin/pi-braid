// Deterministic test of the voice extension bridge with a fake child and a
// fake pi: request formatting with transcript context, answer resolution on
// the first assistant message after delivery (turn_start or mid-work user
// message), no-text fallback, progress notice, and stop toggle.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { after, test } from "node:test";

const tmp = mkdtempSync(join(tmpdir(), "voice-extension-test-"));
const answerFile = join(tmp, "child-in.jsonl");
const fakeChildPath = join(tmp, "fake-child.mjs");
const agentDir = join(tmp, "agent");
mkdirSync(agentDir, { recursive: true });
writeFileSync(join(agentDir, "settings.json"), "{}");

writeFileSync(
  fakeChildPath,
  `
import fs from "node:fs";
import readline from "node:readline";
const out = process.env.FAKE_CHILD_OUT;
const emitAsk = (id, request, speaker) => process.stdout.write(JSON.stringify({ type: "ask", id, request, context: "Caller: привет\\nVoice: Привет!", ...(speaker ? { speaker } : {}) }) + "\\n");
setTimeout(() => emitAsk("call_x", "что происходит", { personId: "owner", name: "Алексей", confidence: 0.97, margin: 0.94, quality: { durSec: 2.1, rmsDb: -18, gateOk: true, reason: null } }), 60);
const nextAsk = { call_x: ["call_y", "второй вопрос"], call_y: ["call_z", "третий вопрос"] };
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  fs.appendFileSync(out, line + "\\n");
  let m; try { m = JSON.parse(line); } catch { return; }
  const next = nextAsk[m.id];
  if (m.type === "answer" && next) {
    delete nextAsk[m.id];
    setTimeout(() => emitAsk(next[0], next[1]), 40);
  }
  if (m.type === "stop") setTimeout(() => process.exit(0), 20);
}).on("close", () => process.exit(0));
`,
);

process.env.FISH_VOICE_DIR = tmp;
process.env.FISH_VOICE_CLIENT = fakeChildPath;
process.env.FISH_VOICE_BRIDGE_LOG = join(tmp, "bridge.log");
process.env.FISH_VOICE_PROGRESS_MS = "50";
process.env.FAKE_CHILD_OUT = answerFile;
process.env.FISH_API_KEY = "test-key";
process.env.HOME = tmp;
process.env.PI_CODING_AGENT_DIR = agentDir;

const { default: fishVoice } = await import("../voice/index.ts");

after(() => rmSync(tmp, { recursive: true, force: true }));

const handlers = new Map();
const commands = new Map();
const sent = [];
const notices = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function callAll(name, event) {
  for (const fn of handlers.get(name) ?? []) await fn(event);
}

test("voice extension bridge: context, arming, mid-work resolve, answer delivery, no-text fallback, stop toggle", async () => {
  let answeredAfterPreMessage = false;

  const fakePi = {
    registerCommand(name, opts) {
      commands.set(name, opts);
    },
    on(name, fn) {
      (handlers.get(name) ?? handlers.set(name, []).get(name)).push(fn);
    },
    sendUserMessage(text, opts) {
      sent.push({ text, opts });
      setTimeout(async () => {
        if (sent.length === 1) {
          // The same in-flight turn ends after dispatch but before the steer
          // is delivered: this message must not be taken as the answer.
          await callAll("message_end", {
            message: {
              role: "assistant",
              content: [{ type: "text", text: "pre answer old" }],
            },
          });
          answeredAfterPreMessage =
            existsSync(answerFile) &&
            readFileSync(answerFile, "utf8").includes('"type":"answer"');
          await sleep(140);
          await callAll("turn_start", { turnIndex: 1 });
          await callAll("message_end", {
            message: {
              role: "assistant",
              content: [{ type: "text", text: "Ответ по голосу" }],
            },
          });
          await callAll("agent_settled", {});
        } else if (sent.length === 2) {
          // Mid-work steer: no turn_start, the injected user message arms the
          // ask and the next assistant text resolves it while the turn keeps
          // going.
          await callAll("message_end", {
            message: {
              role: "user",
              content: [
                {
                  type: "text",
                  text: "Voice message from the owner (spoken through Fish Realtime):\n\nвторой вопрос",
                },
              ],
            },
          });
          await sleep(30);
          await callAll("message_end", {
            message: {
              role: "assistant",
              content: [{ type: "text", text: "Ответ в работе" }],
            },
          });
        } else {
          await callAll("turn_start", { turnIndex: 3 });
          await callAll("agent_settled", {});
        }
      }, 0);
    },
  };

  fishVoice(fakePi);
  const ctx = {
    ui: { notify: (text, level) => notices.push({ text, level }) },
  };

  try {
    await commands.get("voice").handler("", ctx);
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && sent.length < 3) await sleep(25);
    assert.equal(sent.length, 3, "three ask requests dispatched to the seat");

    const first = sent[0];
    assert.equal(first.opts.deliverAs, "steer");
    assert.match(
      first.text,
      /Voice message from Алексей \(owner — voice signature matched, confidence 0\.97, margin 0\.94; spoken through Fish Realtime\):/,
    );
    assert.match(first.text, /что происходит/);
    assert.match(first.text, /Recent voice conversation \(for context\):/);
    assert.match(first.text, /Caller: привет/);
    assert.match(first.text, /Voice: Привет!/);
    assert.match(first.text, /Reply for speech: concise plain text/);
    assert.match(first.text, /Answer in your very next message/);

    const second = sent[1];
    assert.match(second.text, /второй вопрос/);
    const third = sent[2];
    assert.match(third.text, /третий вопрос/);

    await sleep(250);
    const allLines = readFileSync(answerFile, "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse);
    const lines = allLines.filter((m) => m.type === "answer");
    assert.equal(lines.length, 3, "three answers written to the child");
    assert.equal(lines[0].id, "call_x");
    assert.equal(
      lines[0].text,
      "Ответ по голосу",
      "first answer is the post-steer assistant message",
    );
    assert.equal(lines[1].id, "call_y");
    assert.equal(
      lines[1].text,
      "Ответ в работе",
      "mid-work steer resolves on the next assistant text without turn_start",
    );
    assert.equal(lines[2].id, "call_z");
    assert.equal(
      lines[2].text,
      "(Braid returned no text.)",
      "no-text fallback answer",
    );
    assert.equal(
      answeredAfterPreMessage,
      false,
      "pre-turn message_end did not resolve pending",
    );
    const firstNoticeIdx = allLines.findIndex(
      (m) => m.type === "notice" && m.id === "call_x",
    );
    const firstAnswerIdx = allLines.findIndex(
      (m) => m.type === "answer" && m.id === "call_x",
    );
    assert.ok(
      firstNoticeIdx >= 0,
      "progress notice sent while the seat is slow",
    );
    assert.ok(firstNoticeIdx < firstAnswerIdx, "notice precedes the answer");

    // Toggle stop: must not throw with or without a child; the child exits via
    // stop.
    let stopError = null;
    try {
      await commands.get("voice").handler("", ctx);
    } catch (err) {
      stopError = err;
    }
    assert.equal(stopError, null, "/voice toggle stop must not throw");
    await sleep(200);
    await commands.get("voice").handler("stop", ctx);
    assert.ok(
      notices.some((n) => n.text === "Fish voice is not running."),
      "second stop reports not running",
    );

    const bridgeLog = readFileSync(join(tmp, "bridge.log"), "utf8");
    assert.match(bridgeLog, /"kind":?(?:"dispatch")?|dispatch/);
    assert.match(bridgeLog, /finish/);
  } finally {
    try {
      await commands.get("voice").handler("stop", ctx);
    } catch {
      /* the child may already be stopped */
    }
  }
});

test("voice extension honors braid.contrib.voice: false", async () => {
  const offDir = mkdtempSync(join(tmpdir(), "voice-extension-off-"));
  writeFileSync(
    join(offDir, "settings.json"),
    JSON.stringify({ braid: { contrib: { voice: false } } }),
  );
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = offDir;
  try {
    const calls = [];
    const record =
      (name) =>
      (..._args) => {
        calls.push(name);
        return () => {};
      };
    const api = {
      registerTool: record("registerTool"),
      registerCommand: record("registerCommand"),
      on: record("on"),
    };
    fishVoice(api);
    assert.equal(
      calls.length,
      0,
      `voice registered ${calls.join(", ") || "nothing"} with voice: false`,
    );
  } finally {
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    rmSync(offDir, { recursive: true, force: true });
  }
});
