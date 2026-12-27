import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_CHAT_DECIDER_PROMPT,
  createChatDecider,
  describeGoalStatus,
} from "../chat-brain.mjs";
import { classifyTextInput, createConversation } from "../conversation.mjs";
import {
  clearAnswer,
  clearPending,
  readAnswer,
  writePending,
} from "../confirm-channel.mjs";

const PENDING_ID = "confirm-0123456789abcdef";

function tempDir(t, prefix = "jev-chat-route-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function pendingOf(now, overrides = {}) {
  return {
    confirmId: PENDING_ID,
    runId: "run-confirm",
    goal: "send the message",
    proposed: { action: "click_element", target: "e1" },
    label: "Send",
    frameSeq: 1,
    askedAt: now - 1000,
    expiresAt: now + 60000,
    ...overrides,
  };
}

function createFakeSupervisor({ lastRun = null, handler = null } = {}) {
  const calls = [];
  const state = { active: null, queue: [] };
  return {
    calls,
    state,
    submitGoal(body) {
      calls.push({ ...body });
      if (handler) return Promise.resolve(handler(body, state));
      if (body.mode === "new") {
        return Promise.resolve({
          status: 200,
          body: { accepted: true, queued: false, runId: "run-1" },
        });
      }
      if (
        body.mode === "pause" ||
        body.mode === "resume" ||
        body.mode === "stop"
      ) {
        return Promise.resolve({ status: 200, body: { accepted: true } });
      }
      return Promise.resolve({
        status: 200,
        body: {
          accepted: true,
          runId: state.active?.runId ?? "run-steer",
          queued: false,
          mode: body.mode,
        },
      });
    },
    activeRunSnapshot() {
      return state.active ? { ...state.active } : null;
    },
    queueSnapshot() {
      return state.queue.map((item, index) => ({
        position: index + 1,
        ...item,
      }));
    },
    lastRunSnapshot() {
      return lastRun ? { ...lastRun } : null;
    },
  };
}

const TASK_PHRASES = [
  "ok let's read recent email",
  "let's run dosbox game",
  "calculate 380000+15% with calculator app",
  "open email app and read",
  "run calculator",
  "read my recent emails",
  "open mail and read",
  "посчитай 2+2 в калькуляторе",
  "открой почту и прочитай",
];

test("classifier routes task phrasings to desktop and keeps small talk and screen questions in chat", () => {
  for (const text of TASK_PHRASES) {
    assert.equal(classifyTextInput(text), "desktop", text);
  }
  for (const text of [
    "let's discuss the weather",
    "how are you?",
    "расскажи, как дела?",
    "what time is it",
    "который час",
    "I use Telegram every day",
    "what is on my screen",
    "что на экране",
  ]) {
    assert.equal(classifyTextInput(text), "chat", text);
  }
  assert.equal(classifyTextInput("Прочитай экран"), "chat");
  assert.equal(classifyTextInput("Open Safari and read the screen"), "desktop");
});

test("auto mode submits every task phrase to the supervisor without calling the decider", async () => {
  for (const text of TASK_PHRASES) {
    const supervisor = createFakeSupervisor();
    let deciderCalls = 0;
    const conversation = createConversation({
      supervisor,
      chatDecider: async () => {
        deciderCalls += 1;
        return { ok: true, action: "chat", text: "wrong lane" };
      },
    });
    const result = await conversation.handle({ text });
    assert.equal(result.kind, "goal", text);
    assert.equal(supervisor.calls.length, 1, text);
    assert.equal(supervisor.calls[0].mode, "new", text);
    assert.equal(supervisor.calls[0].text, text);
    assert.equal(deciderCalls, 0, text);
  }
});

test("mode task maps to new and explicit chat never reaches the decider or supervisor", async () => {
  const supervisor = createFakeSupervisor();
  let deciderCalls = 0;
  const conversation = createConversation({
    supervisor,
    chatAnswer: async ({ text }) => ({ ok: true, text: `chat: ${text}` }),
    chatDecider: async () => {
      deciderCalls += 1;
      return { ok: true, action: "goal.new", goal: "should not run" };
    },
  });
  const task = await conversation.handle({ text: "open Notes", mode: "task" });
  assert.equal(task.kind, "goal");
  assert.equal(supervisor.calls[0].mode, "new");
  assert.equal(supervisor.calls[0].text, "open Notes");

  const emptyTask = await conversation.handle({ text: "  ", mode: "task" });
  assert.equal(emptyTask.ok, false);
  assert.match(emptyTask.text, /Empty message/i);

  const submittedBefore = supervisor.calls.length;
  const chat = await conversation.handle({
    text: "открой калькулятор",
    mode: "chat",
  });
  assert.equal(chat.kind, "reply");
  assert.equal(chat.text, "chat: открой калькулятор");
  assert.equal(supervisor.calls.length, submittedBefore);
  assert.equal(deciderCalls, 0);
});

test("decider actions execute through the supervisor with grounded replies and never echo model ack text", async () => {
  const supervisor = createFakeSupervisor();
  const seen = [];
  const decisions = {
    "I want the calculator open": {
      ok: true,
      action: "goal.new",
      text: "Starting: fake model claim",
      goal: "open Calculator",
      confirmOk: null,
    },
    "instead hit save": {
      ok: true,
      action: "goal.steer",
      text: "Steering: fake model claim",
      goal: "click Save",
      confirmOk: null,
    },
    "stop it now": {
      ok: true,
      action: "goal.stop",
      text: "Stopping: fake",
      goal: "",
      confirmOk: null,
    },
    "hold that": {
      ok: true,
      action: "goal.pause",
      text: "",
      goal: "",
      confirmOk: null,
    },
    "keep going": {
      ok: true,
      action: "goal.resume",
      text: "",
      goal: "",
      confirmOk: null,
    },
    "what happened": {
      ok: true,
      action: "chat",
      text: "The last run stopped with error.",
      goal: "",
      confirmOk: null,
    },
  };
  const conversation = createConversation({
    supervisor,
    chatDecider: async (args) => {
      seen.push(args);
      return decisions[args.text];
    },
  });

  const started = await conversation.handle({
    text: "I want the calculator open",
  });
  assert.equal(started.kind, "goal");
  assert.equal(started.ok, true);
  assert.equal(started.text, "Starting: open Calculator");
  assert.equal(started.text.includes("fake"), false);
  assert.equal(supervisor.calls[0].mode, "new");
  assert.equal(supervisor.calls[0].text, "open Calculator");

  const steered = await conversation.handle({ text: "instead hit save" });
  assert.equal(steered.kind, "steer");
  assert.equal(steered.text, "Steered: click Save");
  assert.equal(steered.text.includes("fake"), false);
  assert.equal(supervisor.calls[1].mode, "steer");
  assert.equal(supervisor.calls[1].text, "click Save");

  const stopped = await conversation.handle({ text: "stop it now" });
  assert.equal(stopped.kind, "control");
  assert.equal(stopped.text, "Stopping the current run.");
  assert.equal(supervisor.calls[2].mode, "stop");

  const paused = await conversation.handle({ text: "hold that" });
  assert.equal(paused.kind, "control");
  assert.equal(paused.text, "Paused.");
  assert.equal(supervisor.calls[3].mode, "pause");

  const resumed = await conversation.handle({ text: "keep going" });
  assert.equal(resumed.kind, "control");
  assert.equal(resumed.text, "Resumed.");
  assert.equal(supervisor.calls[4].mode, "resume");

  const chat = await conversation.handle({ text: "what happened" });
  assert.equal(chat.kind, "reply");
  assert.equal(chat.text, "The last run stopped with error.");
  assert.equal(supervisor.calls.length, 5);
  assert.equal(seen.length, 6);
});

test("decider refusals are reported faithfully without a fabricated Starting line", async () => {
  const supervisor = createFakeSupervisor({
    handler: () => ({
      status: 409,
      body: { accepted: false, queued: false, reason: "live_disabled" },
    }),
  });
  const conversation = createConversation({
    supervisor,
    chatDecider: async () => ({
      ok: true,
      action: "goal.new",
      text: "Starting: invented",
      goal: "open Notes",
      confirmOk: null,
    }),
  });
  const result = await conversation.handle({ text: "open notes please" });
  assert.equal(result.ok, false);
  assert.equal(result.kind, "goal");
  assert.match(result.text, /Live desktop control is disabled/);
  assert.equal(result.text.includes("Starting"), false);
  assert.equal(result.text.includes("invented"), false);
});

test("decider confirm actions use the on-disk confirmation mailbox once", async (t) => {
  const NOW = 1_800_000_000_000;
  const yesDir = tempDir(t, "jev-chat-confirm-yes-");
  writePending(yesDir, pendingOf(NOW));
  const yesSupervisor = createFakeSupervisor();
  const yesConversation = createConversation({
    supervisor: yesSupervisor,
    stateDir: yesDir,
    now: () => NOW,
    chatDecider: async () => ({
      ok: true,
      action: "confirm.yes",
      text: "confirmed",
      goal: "",
      confirmOk: true,
    }),
  });
  const yes = await yesConversation.handle({ text: "go ahead with it" });
  assert.equal(yes.kind, "confirm");
  assert.equal(yes.ok, true);
  assert.equal(yes.confirmId, PENDING_ID);
  assert.equal(yes.text, "Confirmed.");
  assert.equal(readAnswer(yesDir).ok, true);
  assert.equal(yesSupervisor.calls.length, 0);

  const noDir = tempDir(t, "jev-chat-confirm-no-");
  writePending(noDir, pendingOf(NOW));
  const noConversation = createConversation({
    supervisor: createFakeSupervisor(),
    stateDir: noDir,
    now: () => NOW,
    chatDecider: async () => ({
      ok: true,
      action: "confirm.no",
      text: "declined",
      goal: "",
      confirmOk: false,
    }),
  });
  const no = await noConversation.handle({ text: "please decline that" });
  assert.equal(no.kind, "confirm");
  assert.equal(no.ok, true);
  assert.equal(no.text, "Declined.");
  assert.equal(readAnswer(noDir).ok, false);
  clearAnswer(yesDir);
  clearPending(yesDir);
  clearAnswer(noDir);
  clearPending(noDir);
});

test("decider failures and unknown actions return safe chat text with no side effects", async (t) => {
  const stateDir = tempDir(t, "jev-chat-safe-");
  const NOW = 1_800_000_000_000;
  writePending(stateDir, pendingOf(NOW));
  const variants = [
    async () => ({
      ok: false,
      reason: "chat_decision_parse_failed",
      action: "chat",
      text: "",
    }),
    async () => {
      throw new Error("boom");
    },
    async () => ({ ok: true, action: "delete.everything", text: "nope" }),
    async () => null,
  ];
  for (const chatDecider of variants) {
    const supervisor = createFakeSupervisor();
    const conversation = createConversation({
      supervisor,
      stateDir,
      now: () => NOW,
      chatDecider,
    });
    const result = await conversation.handle({ text: "do something vague" });
    assert.equal(result.kind, "reply");
    assert.equal(result.ok, true);
    assert.match(result.text, /rephrase/i);
    assert.equal(result.text.includes("Starting"), false);
    assert.equal(supervisor.calls.length, 0);
    assert.equal(readAnswer(stateDir), null);
  }
  clearPending(stateDir);
});

test("decider receives goalStatus with lastRun, pendingConfirm and screen context", async (t) => {
  const NOW = 1_800_000_000_000;
  const stateDir = tempDir(t, "jev-chat-context-");
  writePending(stateDir, pendingOf(NOW));
  const lastRun = {
    runId: "run-7",
    goal: "open Notes",
    source: "chat",
    startedAt: NOW - 1000,
    settledAt: NOW - 10,
    status: "needs_owner",
    reason: "needs_owner",
    steps: 4,
    lastAction: "click_element e2",
    question: "Which window?",
    auditPath: null,
  };
  const supervisor = createFakeSupervisor({ lastRun });
  const seen = [];
  const conversation = createConversation({
    supervisor,
    stateDir,
    now: () => NOW,
    perceiveScreen: () => ({
      ok: true,
      app: "Safari",
      windowTitle: "Example",
      capturedAt: NOW,
      summary: "Page text",
    }),
    chatDecider: async (args) => {
      seen.push(args);
      return {
        ok: true,
        action: "chat",
        text: "ok",
        goal: "",
        confirmOk: null,
      };
    },
  });
  const plain = await conversation.handle({ text: "what happened" });
  assert.equal(plain.ok, true);
  assert.deepEqual(seen[0].goalStatus, {
    activeRun: null,
    queue: [],
    lastRun,
    pendingConfirm: true,
  });
  assert.equal(seen[0].pendingConfirm, true);
  assert.equal("screenContext" in seen[0], false);

  const screen = await conversation.handle({ text: "what is on my screen?" });
  assert.equal(screen.kind, "reply");
  assert.deepEqual(seen[1].screenContext, {
    ok: true,
    app: "Safari",
    windowTitle: "Example",
    capturedAt: new Date(NOW).toISOString(),
    summary: "Page text",
  });
  clearPending(stateDir);
});

test("legacy injected chatAnswer still handles auto chat without constructing a decider", async () => {
  const supervisor = createFakeSupervisor();
  const answers = [];
  const conversation = createConversation({
    supervisor,
    chatAnswer: async (request) => {
      answers.push(request);
      return { ok: true, text: "legacy reply" };
    },
  });
  const result = await conversation.handle({
    text: "I use Telegram every day",
  });
  assert.equal(result.kind, "reply");
  assert.equal(result.text, "legacy reply");
  assert.equal(answers.length, 1);
  assert.equal(supervisor.calls.length, 0);
});

test("describeGoalStatus appends lastRun status, reason, steps and question", () => {
  const wrapped = describeGoalStatus({
    activeRun: null,
    queue: [],
    lastRun: {
      status: "needs_owner",
      reason: "needs_owner",
      steps: 4,
      question: "Which window?",
    },
  });
  assert.match(wrapped, /lastRun status="needs_owner"/);
  assert.match(wrapped, /lastRun reason="needs_owner"/);
  assert.match(wrapped, /lastRun steps=4/);
  assert.match(wrapped, /lastRun question="Which window\?"/);

  const flat = describeGoalStatus({
    running: false,
    goal: null,
    status: "idle",
    steps: 0,
    lastAction: null,
    pendingConfirm: false,
    lastRun: {
      status: "error",
      reason: "decide_error",
      steps: 2,
      question: null,
    },
  });
  assert.match(flat, /lastRun status="error"/);
  assert.match(flat, /lastRun reason="decide_error"/);
  assert.match(flat, /lastRun steps=2/);
  assert.match(flat, /lastRun question=null/);
});

// ── createChatDecider transport and parsing ─────────────────────────────────

test("createChatDecider sends strict JSON instructions and normalizes a valid completion", async () => {
  const calls = [];
  const decider = createChatDecider({
    env: { AGENT_ZERO_API_KEY_P0: "test-key" },
    callChat: async (request, options) => {
      calls.push({ request, options });
      return {
        content:
          '{"action":"goal.new","text":"Starting: fake","goal":"open Calculator"}',
      };
    },
  });
  const decision = await decider({
    text: "open calculator please",
    history: [{ role: "user", content: "earlier" }],
    goalStatus: {
      activeRun: null,
      queue: [],
      lastRun: {
        status: "error",
        reason: "decide_error",
        steps: 2,
        question: "Which?",
      },
    },
    pendingConfirm: true,
    screenContext: {
      ok: true,
      app: "Safari",
      windowTitle: "Example",
      capturedAt: 1_700_000_000_000,
      summary: "Page text",
    },
  });
  assert.deepEqual(decision, {
    ok: true,
    action: "goal.new",
    text: "Starting: fake",
    goal: "open Calculator",
    confirmOk: null,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].request.model, "qwen3-vl-235b-a22b");
  assert.equal(calls[0].request.maxTokens, 320);
  assert.equal(calls[0].options.baseUrl, "https://llm.agent-zero.ai/v1");
  assert.equal(calls[0].options.key, "test-key");
  const system = calls[0].request.messages[0].content;
  assert.equal(system.startsWith(DEFAULT_CHAT_DECIDER_PROMPT), true);
  assert.match(system, /Return ONLY one JSON object/);
  assert.match(system, /lastRun status="error"/);
  assert.match(system, /lastRun question="Which\?"/);
  assert.match(system, /pendingConfirm=true/);
  assert.match(system, /Screen observation BEGIN/);
  assert.equal(
    calls[0].request.messages.at(-1).content,
    "open calculator please",
  );
  assert.equal(calls[0].request.messages[1].content, "earlier");
});

test("createChatDecider extracts fenced and prose-wrapped JSON objects", async () => {
  const replies = [
    '```json\n{"action":"chat","text":"Hello","goal":""}\n```',
    'Sure, here is the decision: {"action":"goal.stop","text":"","goal":""} done.',
    '{"action":"confirm.yes","text":"","goal":""}',
  ];
  let index = 0;
  const decider = createChatDecider({
    env: { AGENT_ZERO_API_KEY_P0: "k" },
    callChat: async () => ({ content: replies[index++] }),
  });
  const chat = await decider({ text: "hi" });
  assert.equal(chat.ok, true);
  assert.equal(chat.action, "chat");
  assert.equal(chat.text, "Hello");
  assert.equal(chat.confirmOk, null);
  const stop = await decider({ text: "stop" });
  assert.equal(stop.action, "goal.stop");
  const confirm = await decider({ text: "yes" });
  assert.equal(confirm.action, "confirm.yes");
  assert.equal(confirm.confirmOk, true);
});

test("createChatDecider repairs invalid JSON once, then fails safely", async () => {
  let calls = 0;
  const requests = [];
  const repaired = createChatDecider({
    env: { AGENT_ZERO_API_KEY_P0: "k" },
    callChat: async (request) => {
      calls += 1;
      requests.push(request);
      if (calls === 1) return { content: "not json at all" };
      return { content: '{"action":"goal.pause","text":"","goal":""}' };
    },
  });
  const decision = await repaired({ text: "pause please" });
  assert.equal(decision.action, "goal.pause");
  assert.equal(calls, 2);
  assert.equal(requests[1].messages.length, requests[0].messages.length + 2);
  assert.equal(requests[1].messages.at(-2).role, "assistant");
  assert.match(requests[1].messages.at(-1).content, /valid decision JSON/);

  const failingCalls = [];
  const failing = createChatDecider({
    env: { AGENT_ZERO_API_KEY_P0: "k" },
    callChat: async (request) => {
      failingCalls.push(request);
      return { content: "still not json" };
    },
  });
  const failed = await failing({ text: "something" });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "chat_decision_parse_failed");
  assert.equal(failed.action, "chat");
  assert.equal(failed.text, "");
  assert.equal(failed.confirmOk, null);
  assert.equal(failingCalls.length, 2);

  let zeroCalls = 0;
  const noRetry = createChatDecider({
    env: { AGENT_ZERO_API_KEY_P0: "k" },
    retries: 0,
    callChat: async () => {
      zeroCalls += 1;
      return { content: "{}" };
    },
  });
  const invalid = await noRetry({ text: "x" });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, "chat_decision_parse_failed");
  assert.equal(zeroCalls, 1);
});

test("createChatDecider rejects unknown actions and never retries 4xx transport errors", async () => {
  let unknownCalls = 0;
  const unknown = createChatDecider({
    env: { AGENT_ZERO_API_KEY_P0: "k" },
    callChat: async () => {
      unknownCalls += 1;
      return { content: '{"action":"delete.everything","text":"","goal":""}' };
    },
  });
  const badAction = await unknown({ text: "x" });
  assert.equal(badAction.ok, false);
  assert.equal(badAction.reason, "chat_decision_parse_failed");
  assert.equal(unknownCalls, 2);

  let errorCalls = 0;
  const error = createChatDecider({
    env: { AGENT_ZERO_API_KEY_P0: "k" },
    callChat: async () => {
      errorCalls += 1;
      throw new Error("vision-chat: HTTP 403 after 5 ms");
    },
  });
  const denied = await error({ text: "x" });
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, "http_error");
  assert.equal(errorCalls, 1);
});

test("createChatDecider resolves the shared key env and uses chatCompletion over fetch", async (t) => {
  const dir = tempDir(t);
  let fetched = false;
  const missing = createChatDecider({
    env: { HOME: dir },
    fetchImpl: async () => {
      fetched = true;
      throw new Error("network must not be called");
    },
  });
  const noKey = await missing({ text: "hello" });
  assert.equal(noKey.ok, false);
  assert.equal(noKey.reason, "missing_key");
  assert.equal(fetched, false);

  const requests = [];
  const overFetch = createChatDecider({
    env: { HOME: dir, AGENT_ZERO_API_KEY_P0: "bearer-secret" },
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: "qwen3-vl-235b-a22b",
          choices: [
            {
              message: {
                content: '{"action":"chat","text":"Hello there.","goal":""}',
              },
            },
          ],
        }),
      };
    },
  });
  const decision = await overFetch({ text: "say hi" });
  assert.equal(decision.ok, true);
  assert.equal(decision.action, "chat");
  assert.equal(decision.text, "Hello there.");
  assert.equal(requests.length, 1);
  assert.equal(
    requests[0].url,
    "https://llm.agent-zero.ai/v1/chat/completions",
  );
  assert.equal(requests[0].init.headers.Authorization, "Bearer bearer-secret");
  const body = JSON.parse(requests[0].init.body);
  assert.equal(body.model, "qwen3-vl-235b-a22b");
  assert.equal(body.max_tokens, 320);
  assert.equal(body.messages.at(-1).content, "say hi");
});

test("createChatDecider supports an injected chatBrain function without a key or network", async (t) => {
  const dir = tempDir(t);
  let seen = null;
  const decider = createChatDecider({
    env: { HOME: dir },
    chatBrain: async (args) => {
      seen = args;
      if (args.text.includes("open")) {
        return { action: "goal.new", text: "", goal: "open Calculator" };
      }
      return { ok: true, text: '{"action":"chat","text":"Hi","goal":""}' };
    },
  });
  const goal = await decider({ text: "open calc" });
  assert.equal(goal.ok, true);
  assert.equal(goal.action, "goal.new");
  assert.equal(goal.goal, "open Calculator");
  assert.match(seen.systemPrompt, /Return ONLY one JSON object/);
  const chat = await decider({ text: "hello" });
  assert.equal(chat.action, "chat");
  assert.equal(chat.text, "Hi");
});
