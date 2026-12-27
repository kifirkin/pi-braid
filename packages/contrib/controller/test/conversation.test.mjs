import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import {
  CHAT_MODES,
  classifyTextInput,
  createConversation,
  runConversationCli,
} from "../conversation.mjs";
import { readAnswer, writePending } from "../confirm-channel.mjs";
import { createRunSupervisor } from "../runner.mjs";

const PENDING_ID = "confirm-0123456789abcdef";

function tempDir(t, prefix = "jev-conv-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createFakeSupervisor(handler = null) {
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
      if (!state.active) {
        return Promise.resolve({
          status: 409,
          body: { accepted: false, reason: "no_active_run" },
        });
      }
      return Promise.resolve({
        status: 200,
        body: {
          accepted: true,
          runId: state.active.runId,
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
  };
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

function collectWrites() {
  const chunks = [];
  const output = {
    isTTY: false,
    write(value) {
      chunks.push(String(value));
      return true;
    },
    get text() {
      return chunks.join("");
    },
  };
  return output;
}

function makeTextInputStream(lines) {
  const input = new PassThrough();
  input.isTTY = false;
  for (const line of lines) input.write(`${line}\n`);
  input.end();
  return input;
}

// ── Classifier ──────────────────────────────────────────────────────────────

test("classifyTextInput separates chat from desktop directives", () => {
  assert.equal(classifyTextInput(""), "empty");
  assert.equal(classifyTextInput("   "), "empty");
  for (const text of [
    "Привет, как дела?",
    "расскажи анекдот",
    "What is the weather?",
    "tell me a joke",
    "What is Dustbox?",
    "Explain how computers work",
    "I like tea",
  ]) {
    assert.equal(classifyTextInput(text), "chat", text);
  }
  for (const text of [
    "открой калькулятор",
    "нажми на кнопку сохранить",
    "click the save button",
    "open Safari and click the first link",
    "type hello into the search field",
    "turn on dark mode",
    "Посмотри, какие игры из Dustbox есть на этом компьютере, и выбери одну",
    "Dustbox games on this computer",
  ]) {
    assert.equal(classifyTextInput(text), "desktop", text);
  }
});

// ── Auto mode: chat lane ────────────────────────────────────────────────────

test("auto mode sends pure chat to chatAnswer and never to the supervisor", async () => {
  const supervisor = createFakeSupervisor();
  const answers = [];
  const conversation = createConversation({
    supervisor,
    now: () => 1000,
    chatAnswer: async (request) => {
      answers.push(request);
      return { ok: true, text: "Все хорошо!" };
    },
  });

  const first = await conversation.handle({ text: "Привет, как дела?" });
  assert.equal(first.ok, true);
  assert.equal(first.kind, "reply");
  assert.equal(first.text, "Все хорошо!");
  assert.equal(supervisor.calls.length, 0);
  assert.equal(answers.length, 1);
  assert.equal(answers[0].text, "Привет, как дела?");
  assert.deepEqual(answers[0].history, []);
  assert.deepEqual(answers[0].goalStatus, {
    activeRun: null,
    queue: [],
    lastRun: null,
  });

  const second = await conversation.handle({
    text: "What can you help with?",
  });
  assert.equal(second.ok, true);
  assert.equal(answers.length, 2);
  assert.deepEqual(answers[1].history, [
    { role: "user", content: "Привет, как дела?" },
    { role: "assistant", content: "Все хорошо!" },
  ]);
  assert.equal(supervisor.calls.length, 0);

  const history = conversation.history();
  assert.deepEqual(
    history.map((message) => message.id),
    ["m1", "m2", "m3", "m4"],
  );
  assert.deepEqual(
    history.map((message) => message.role),
    ["user", "assistant", "user", "assistant"],
  );
  assert.equal(history[0].kind, "chat");
  assert.equal(history[1].kind, "reply");
});

test("chatAnswer failure still returns an honest reply so the thread answers", async () => {
  const supervisor = createFakeSupervisor();
  const conversation = createConversation({
    supervisor,
    chatAnswer: async () => ({
      ok: false,
      reason: "no_key",
      text: "Модель недоступна.",
    }),
  });
  const result = await conversation.handle({ text: "привет" });
  assert.equal(result.ok, true);
  assert.equal(result.kind, "reply");
  assert.equal(result.text, "Модель недоступна.");

  const throwing = createConversation({
    supervisor,
    chatAnswer: async () => {
      throw new Error("boom");
    },
  });
  const fallback = await throwing.handle({ text: "hello" });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.kind, "reply");
  assert.match(fallback.text, /could not get an answer/i);
});

// ── Auto mode: desktop lane ─────────────────────────────────────────────────

test("auto mode submits desktop directives and reports real supervisor outcomes", async () => {
  const supervisor = createFakeSupervisor();
  let chatCalls = 0;
  const conversation = createConversation({
    supervisor,
    chatAnswer: async () => {
      chatCalls += 1;
      return { ok: true, text: "chat" };
    },
  });

  const started = await conversation.handle({ text: "открой калькулятор" });
  assert.equal(started.kind, "goal");
  assert.equal(started.ok, true);
  assert.match(started.text, /Запускаю: открой калькулятор/);
  assert.deepEqual(started.goal, {
    accepted: true,
    queued: false,
    runId: "run-1",
  });
  assert.equal(supervisor.calls[0].mode, "new");
  assert.equal(supervisor.calls[0].text, "открой калькулятор");
  assert.equal(supervisor.calls[0].source, "chat");

  const dustbox = await conversation.handle({
    text: "Посмотри, какие игры из Dustbox есть на этом компьютере, и выбери одну",
  });
  assert.equal(dustbox.kind, "goal");
  assert.equal(chatCalls, 0, "the Dustbox directive never reaches chat");
  assert.equal(supervisor.calls.length, 2);
  assert.equal(supervisor.calls[1].mode, "new");
});

test("queued and refused supervisor outcomes are reported faithfully", async () => {
  const responses = [
    {
      status: 202,
      body: { accepted: true, queued: true, position: 2, runId: null },
    },
    {
      status: 409,
      body: { accepted: false, queued: false, reason: "live_disabled" },
    },
    { status: 409, body: { accepted: false, reason: "queue_full" } },
  ];
  const supervisor = createFakeSupervisor(() => responses.shift());
  const conversation = createConversation({
    supervisor,
    chatAnswer: async () => ({ ok: true, text: "unused" }),
  });

  const queued = await conversation.handle({ text: "open settings" });
  assert.equal(queued.ok, true);
  assert.equal(queued.kind, "goal");
  assert.match(queued.text, /Queued at position 2: open settings/);
  assert.deepEqual(queued.goal, {
    accepted: true,
    queued: true,
    position: 2,
    runId: null,
  });

  const refused = await conversation.handle({ text: "open settings" });
  assert.equal(refused.ok, false);
  assert.equal(refused.kind, "goal");
  assert.match(refused.text, /Live desktop control is disabled/);
  assert.equal(refused.text.includes("Starting"), false);
  assert.deepEqual(refused.goal, {
    accepted: false,
    queued: false,
    reason: "live_disabled",
  });

  const full = await conversation.handle({ text: "open settings" });
  assert.equal(full.ok, false);
  assert.match(full.text, /queue is full/i);
});

test("auto mode steers short follow-up directives while a run is active", async () => {
  const supervisor = createFakeSupervisor();
  const conversation = createConversation({
    supervisor,
    chatAnswer: async () => ({ ok: true, text: "chat" }),
  });

  // No active run: the same follow-up starts a new goal.
  await conversation.handle({ text: "теперь нажми на кнопку" });
  assert.equal(supervisor.calls[0].mode, "new");

  supervisor.state.active = { runId: "run-7", goal: "open settings" };
  const steered = await conversation.handle({
    text: "теперь нажми на кнопку",
  });
  assert.equal(steered.kind, "steer");
  assert.equal(steered.ok, true);
  assert.match(steered.text, /Уточнение принято/);
  assert.equal(supervisor.calls[1].mode, "steer");

  // A directive without a follow-up lead-ins starts a new goal, which the
  // runner queues while a run is active.
  await conversation.handle({ text: "открой Safari" });
  assert.equal(supervisor.calls[2].mode, "new");
});

// ── Explicit modes ──────────────────────────────────────────────────────────

test("explicit modes forward to the supervisor with honest refusals", async () => {
  const supervisor = createFakeSupervisor();
  const conversation = createConversation({ supervisor });

  const newGoal = await conversation.handle({
    text: "open notes",
    mode: "new",
  });
  assert.equal(newGoal.ok, true);
  assert.equal(newGoal.kind, "goal");
  assert.equal(supervisor.calls[0].mode, "new");

  const steerRefused = await conversation.handle({
    text: "click the button",
    mode: "steer",
  });
  assert.equal(steerRefused.ok, false);
  assert.equal(steerRefused.kind, "steer");
  assert.equal(steerRefused.status, 409);
  assert.equal(steerRefused.text, "Nothing is running right now.");

  const steerRu = await conversation.handle({
    text: "нажми на кнопку",
    mode: "steer",
  });
  assert.equal(steerRu.ok, false);
  assert.equal(steerRu.text, "Сейчас ничего не запущено.");

  supervisor.state.active = { runId: "run-1", goal: "open notes" };
  const steered = await conversation.handle({
    text: "click the button",
    mode: "steer",
  });
  assert.equal(steered.ok, true);
  assert.equal(steered.kind, "steer");
  assert.match(steered.text, /Steered: click the button/);

  for (const [mode, expectedMode, pattern] of [
    ["pause", "pause", /Paused/],
    ["resume", "resume", /Resumed/],
    ["stop", "stop", /Stopping/],
  ]) {
    const result = await conversation.handle({ text: "", mode });
    assert.equal(result.ok, true, mode);
    assert.equal(result.kind, "control");
    assert.match(result.text, pattern);
    assert.equal(supervisor.calls.at(-1).mode, expectedMode);
  }

  // Forced chat mode never reaches the supervisor.
  let chatCalls = 0;
  const chatty = createConversation({
    supervisor,
    chatAnswer: async () => {
      chatCalls += 1;
      return { ok: true, text: "sure" };
    },
  });
  const before = supervisor.calls.length;
  const chat = await chatty.handle({
    text: "открой калькулятор",
    mode: "chat",
  });
  assert.equal(chat.kind, "reply");
  assert.equal(chatCalls, 1);
  assert.equal(supervisor.calls.length, before);

  const unknown = await chatty.handle({ text: "hi", mode: "bogus" });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.kind, "reply");
});

test("conversation composes with the real run supervisor modes", async () => {
  const starts = [];
  const handles = [];
  const makeHandle = (goal) => {
    let status = "running";
    let paused = false;
    let settleResolve;
    const settled = new Promise((resolveSettled) => {
      settleResolve = resolveSettled;
    });
    const handle = {
      settled,
      steer(text) {
        return { ok: true, text };
      },
      pause() {
        paused = true;
      },
      resume() {
        paused = false;
      },
      abort(reason) {
        status = "stopped_by_owner";
        queueMicrotask(() => settleResolve({ status, reason }));
      },
      status() {
        return {
          status,
          reason: null,
          paused,
          steps: 0,
          lastAction: null,
          pending: null,
          question: null,
        };
      },
      finish() {
        status = "done";
        settleResolve({ status });
      },
    };
    return handle;
  };
  const runner = {
    async start(goal) {
      starts.push(goal);
      const handle = makeHandle(goal);
      handles.push(handle);
      return handle;
    },
  };
  const supervisor = createRunSupervisor({
    runner,
    emit: () => {},
    clock: () => 1000,
  });
  const conversation = createConversation({ supervisor });

  const first = await conversation.handle({
    text: "open settings",
    mode: "new",
  });
  assert.equal(first.ok, true);
  assert.equal(first.goal.queued, false);
  assert.equal(starts.length, 1);

  const second = await conversation.handle({
    text: "then dark mode",
    mode: "new",
  });
  assert.equal(second.ok, true);
  assert.equal(second.goal.queued, true);
  assert.equal(second.goal.position, 1);
  assert.match(second.text, /queued at position 1/i);

  const steer = await conversation.handle({
    text: "click the toggle",
    mode: "steer",
  });
  assert.equal(steer.ok, true);
  assert.equal(steer.kind, "steer");

  const stop = await conversation.handle({ text: "stop", mode: "auto" });
  assert.equal(stop.ok, true);
  assert.equal(stop.kind, "control");
  assert.equal(stop.text, "Stopping the current run.");

  const waitFor = async (predicate) => {
    for (let i = 0; i < 200; i++) {
      if (predicate()) return;
      await new Promise((resolveTick) => setTimeout(resolveTick, 5));
    }
    throw new Error("waitFor timed out");
  };
  handles[0].finish();
  await waitFor(() => starts.length === 2);
  handles[1].finish();
  await waitFor(() => supervisor.activeRunSnapshot() === null);
  const noActive = await conversation.handle({
    text: "click the toggle",
    mode: "steer",
  });
  assert.equal(noActive.ok, false);
  assert.equal(noActive.status, 409);
  assert.equal(noActive.text, "Nothing is running right now.");
});

// ── Auto control phrases ────────────────────────────────────────────────────

test("auto control phrases answer locally without the chat model", async () => {
  const supervisor = createFakeSupervisor();
  supervisor.state.active = {
    runId: "run-1",
    goal: "turn on dark mode",
    status: "running",
    paused: false,
    steps: 3,
    lastAction: "click_element e1",
  };
  supervisor.state.queue = [{ goal: "open notes" }];
  let chatCalls = 0;
  const conversation = createConversation({
    supervisor,
    chatAnswer: async () => {
      chatCalls += 1;
      return { ok: true, text: "chat" };
    },
  });

  const status = await conversation.handle({ text: "статус" });
  assert.equal(status.ok, true);
  assert.equal(status.kind, "control");
  assert.match(status.text, /turn on dark mode/);
  assert.match(status.text, /3/);
  assert.equal(supervisor.calls.length, 0);
  assert.equal(chatCalls, 0);

  const stop = await conversation.handle({ text: "стоп" });
  assert.equal(stop.kind, "control");
  assert.equal(supervisor.calls[0].mode, "stop");
  const pause = await conversation.handle({ text: "пауза" });
  assert.equal(supervisor.calls[1].mode, "pause");
  const resume = await conversation.handle({ text: "продолжи" });
  assert.equal(supervisor.calls[2].mode, "resume");
  const statusEn = await conversation.handle({ text: "status" });
  assert.equal(statusEn.kind, "control");
  assert.equal(chatCalls, 0);

  // A word that merely contains a keyword stays chat.
  const free = await conversation.handle({ text: "what is a stopwatch?" });
  assert.equal(free.kind, "reply");
  assert.equal(chatCalls, 1);
  assert.equal(supervisor.calls.length, 3);
});

// ── Validation and bounds ───────────────────────────────────────────────────

test("empty and oversized input is rejected without supervisor or chat calls", async () => {
  const supervisor = createFakeSupervisor();
  let chatCalls = 0;
  const conversation = createConversation({
    supervisor,
    chatAnswer: async () => {
      chatCalls += 1;
      return { ok: true, text: "chat" };
    },
    maxChars: 50,
  });

  const empty = await conversation.handle({ text: "   " });
  assert.equal(empty.ok, false);
  assert.equal(empty.kind, "reply");
  assert.match(empty.text, /Empty message/i);
  assert.equal(supervisor.calls.length, 0);
  assert.equal(chatCalls, 0);
  assert.equal(conversation.history().length, 0);

  const long = await conversation.handle({ text: "a".repeat(51) });
  assert.equal(long.ok, false);
  assert.match(long.text, /too long/i);
  assert.equal(supervisor.calls.length, 0);
  assert.equal(chatCalls, 0);
});

test("history is bounded, monotonic and snapshot carries the active session", async () => {
  const supervisor = createFakeSupervisor();
  supervisor.state.active = { runId: "run-9", goal: "run goal" };
  const conversation = createConversation({
    supervisor,
    maxHistory: 4,
    chatAnswer: async ({ text }) => ({ ok: true, text: `echo ${text}` }),
  });

  for (let i = 1; i <= 4; i++) {
    await conversation.handle({ text: `msg ${i}`, mode: "chat" });
  }
  const all = conversation.history();
  assert.equal(all.length, 4);
  assert.deepEqual(
    all.map((message) => message.id),
    ["m5", "m6", "m7", "m8"],
  );
  assert.equal(all[0].text, "msg 3");
  const lastTwo = conversation.history({ limit: 2 });
  assert.deepEqual(
    lastTwo.map((message) => message.text),
    ["msg 4", "echo msg 4"],
  );
  for (const message of all) {
    for (const key of ["id", "role", "kind", "text", "at"]) {
      assert.ok(key in message, `message has ${key}`);
    }
  }
  const snap = conversation.snapshot();
  assert.equal(snap.messages.length, 4);
  assert.deepEqual(snap.activeSession, {
    activeRun: { runId: "run-9", goal: "run goal" },
    queue: [],
  });
  assert.equal(JSON.stringify(snap).includes("token"), false);
});

test("concurrent handle calls serialize in arrival order", async () => {
  const supervisor = createFakeSupervisor();
  const gate = {};
  const seen = [];
  const conversation = createConversation({
    supervisor,
    chatAnswer: (request) => {
      seen.push(request.text);
      return new Promise((resolve) => {
        gate[request.text] = () =>
          resolve({ ok: true, text: `re ${request.text}` });
      });
    },
  });

  const first = conversation.handle({ text: "first", mode: "chat" });
  const second = conversation.handle({ text: "second", mode: "chat" });
  await new Promise((resolveTick) => setTimeout(resolveTick, 10));
  assert.deepEqual(seen, ["first"], "second waits for the first turn");

  gate.first();
  const firstResult = await first;
  assert.equal(firstResult.text, "re first");
  await new Promise((resolveTick) => setTimeout(resolveTick, 10));
  assert.deepEqual(seen, ["first", "second"]);
  gate.second();
  const secondResult = await second;
  assert.equal(secondResult.text, "re second");

  assert.deepEqual(
    conversation.history().map((message) => message.text),
    ["first", "re first", "second", "re second"],
  );
});

// ── Confirmation through the real mailbox ───────────────────────────────────

test("yes/no through auto mode answers the pending confirmation once and surfaces refusals", async (t) => {
  const stateDir = tempDir(t, "jev-conv-confirm-");
  const NOW = 1_800_000_000_000;
  let chatCalls = 0;
  const supervisor = createFakeSupervisor();
  const conversation = createConversation({
    supervisor,
    stateDir,
    now: () => NOW,
    chatAnswer: async () => {
      chatCalls += 1;
      return { ok: true, text: "chat" };
    },
  });

  // No pending: an explicit confirm is refused cleanly.
  const none = await conversation.handle({ text: "", mode: "confirm_yes" });
  assert.equal(none.ok, false);
  assert.equal(none.kind, "confirm");
  assert.match(none.text, /no pending confirmation/i);

  writePending(stateDir, pendingOf(NOW));

  const yes = await conversation.handle({ text: "Да!" });
  assert.equal(yes.ok, true);
  assert.equal(yes.kind, "confirm");
  assert.equal(yes.confirmId, PENDING_ID);
  assert.equal(yes.text, "Подтверждено.");
  const answer = readAnswer(stateDir);
  assert.equal(answer.confirmId, PENDING_ID);
  assert.equal(answer.ok, true);
  assert.equal(chatCalls, 0);
  assert.equal(supervisor.calls.length, 0);

  // A second answer on the same mailbox loses and says so.
  const again = await conversation.handle({ text: "нет" });
  assert.equal(again.ok, false);
  assert.equal(again.kind, "confirm");
  assert.match(again.text, /уже ответили/);
  assert.equal(readAnswer(stateDir).ok, true, "the first answer stands");
  assert.equal(chatCalls, 0);

  // Everything is recorded in the thread.
  const history = conversation.history();
  assert.deepEqual(
    history.map((message) => [message.role, message.kind]),
    [
      ["assistant", "confirm"],
      ["user", "confirm"],
      ["assistant", "confirm"],
      ["user", "confirm"],
      ["assistant", "confirm"],
    ],
  );
});

test("an expired pending confirmation is not answered by auto yes/no", async (t) => {
  const stateDir = tempDir(t, "jev-conv-expired-");
  const NOW = 1_800_000_000_000;
  let chatCalls = 0;
  const supervisor = createFakeSupervisor();
  const conversation = createConversation({
    supervisor,
    stateDir,
    now: () => NOW,
    chatAnswer: async () => {
      chatCalls += 1;
      return { ok: true, text: "chat reply" };
    },
  });

  writePending(stateDir, pendingOf(NOW, { expiresAt: NOW - 1 }));
  const result = await conversation.handle({ text: "yes" });
  assert.equal(result.kind, "reply");
  assert.equal(result.text, "chat reply");
  assert.equal(chatCalls, 1);
  assert.equal(readAnswer(stateDir), null, "no answer was written");

  // Explicit confirm mode still routes to answerConfirm and reports expiry.
  const explicit = await conversation.handle({
    text: "",
    mode: "confirm_no",
  });
  assert.equal(explicit.ok, false);
  assert.equal(explicit.kind, "confirm");
  assert.match(explicit.text, /expired/i);
});

test("answerConfirmFn is injectable for confirmation routing", async (t) => {
  const stateDir = tempDir(t, "jev-conv-fn-");
  const calls = [];
  const supervisor = createFakeSupervisor();
  const conversation = createConversation({
    supervisor,
    stateDir,
    answerConfirmFn: async (dir, args) => {
      calls.push({ dir, ...args });
      return { confirmId: args.confirmId, ok: args.ok, at: args.now };
    },
  });
  const pending = await conversation.handle({
    text: "",
    mode: "confirm_no",
  });
  assert.equal(pending.ok, false);
  assert.equal(calls.length, 0);

  const NOW = Date.now();
  writePending(stateDir, pendingOf(NOW));
  const declined = await conversation.handle({ text: "", mode: "confirm_no" });
  assert.equal(declined.ok, true);
  assert.equal(declined.kind, "confirm");
  assert.match(declined.text, /Declined/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].dir, stateDir);
  assert.equal(calls[0].ok, false);
  assert.equal(calls[0].confirmId, PENDING_ID);
});

// ── Lazy default chatAnswer fallback ────────────────────────────────────────

test("lazy default chatAnswer falls back when chat-brain is absent and never throws", async (t) => {
  const root = tempDir(t, "jev-conv-chat-");
  const supervisor = createFakeSupervisor();
  const noKey = createConversation({
    supervisor,
    env: { HOME: root, BRAID_HOME: root, PATH: "" },
    fetchImpl: async () => {
      throw new Error("network must not be called without a key");
    },
  });
  const result = await noKey.handle({ text: "привет", mode: "chat" });
  assert.equal(result.ok, true);
  assert.equal(result.kind, "reply");
  assert.match(result.text, /API-ключ/);

  const callChats = [];
  const withCallChat = createConversation({
    supervisor,
    env: { HOME: root, AGENT_ZERO_API_KEY_P0: "test-key" },
    callChat: async (params, transport) => {
      callChats.push({ params, transport });
      return { content: "Привет из fallback" };
    },
  });
  const viaCallChat = await withCallChat.handle({
    text: "привет",
    mode: "chat",
  });
  assert.equal(viaCallChat.text, "Привет из fallback");
  assert.equal(callChats.length, 1);
  assert.equal(callChats[0].params.model, "qwen3-vl-235b-a22b");
  assert.equal(callChats[0].params.maxTokens, 320);
  assert.equal(callChats[0].params.messages[0].role, "system");
  assert.equal(callChats[0].params.messages.at(-1).content, "привет");
  assert.equal(callChats[0].transport.baseUrl, "https://llm.agent-zero.ai/v1");
  assert.equal(callChats[0].transport.key, "test-key");

  const requests = [];
  const withFetch = createConversation({
    supervisor,
    env: { HOME: root, AGENT_ZERO_API_KEY_P0: "test-key" },
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: "qwen3-vl-235b-a22b",
          choices: [{ message: { content: "hello from fetch" } }],
          usage: { prompt_tokens: 3, completion_tokens: 2 },
        }),
      };
    },
  });
  const viaFetch = await withFetch.handle({ text: "hello", mode: "chat" });
  assert.equal(viaFetch.text, "hello from fetch");
  assert.equal(requests.length, 1);
  assert.equal(
    requests[0].url,
    "https://llm.agent-zero.ai/v1/chat/completions",
  );
  assert.equal(requests[0].init.headers.Authorization, "Bearer test-key");
  const body = JSON.parse(requests[0].init.body);
  assert.equal(body.model, "qwen3-vl-235b-a22b");
  assert.equal(body.max_tokens, 320);
  assert.equal(body.messages.at(-1).content, "hello");

  const failingFetch = createConversation({
    supervisor,
    env: { HOME: root, AGENT_ZERO_API_KEY_P0: "test-key" },
    fetchImpl: async () => {
      throw new Error("socket closed");
    },
  });
  const failed = await failingFetch.handle({ text: "hello", mode: "chat" });
  assert.equal(failed.ok, true);
  assert.equal(failed.kind, "reply");
  assert.match(failed.text, /unavailable|cannot reach/i);
  assert.equal(failed.text.includes("socket closed"), false);
});

// ── Terminal CLI ────────────────────────────────────────────────────────────

test("runConversationCli daemon mode answers two lines and exits 0 over injected fetch", async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    const body = JSON.parse(init.body);
    const kind = body.mode === "new" ? "goal" : "reply";
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        result: {
          ok: true,
          kind,
          text:
            kind === "goal"
              ? `Starting: ${body.text}`
              : `Ответ на ${body.text}`,
        },
        messages: [],
      }),
    };
  };
  const output = collectWrites();
  const code = await runConversationCli({
    argv: [
      "--url",
      "http://127.0.0.1:9999",
      "--token",
      "test-token",
      "--no-events",
    ],
    input: makeTextInputStream([
      "привет",
      "как дела",
      "/new открой калькулятор",
      "/quit",
    ]),
    output,
    fetchImpl,
  });
  assert.equal(code, 0);
  assert.match(output.text, /assistant> Ответ на привет/);
  assert.match(output.text, /assistant> Ответ на как дела/);
  assert.match(output.text, /\[goal\] Starting: открой калькулятор/);
  assert.equal(requests.length, 3);
  assert.equal(requests[0].url, "http://127.0.0.1:9999/v1/chat");
  assert.equal(requests[0].init.method, "POST");
  assert.equal(requests[0].init.headers.Authorization, "Bearer test-token");
  assert.equal(requests[0].init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(requests[0].init.body), {
    text: "привет",
    mode: "auto",
  });
  assert.deepEqual(JSON.parse(requests[2].init.body), {
    text: "открой калькулятор",
    mode: "new",
  });
  assert.equal(CHAT_MODES.includes("auto"), true);
});

test("runConversationCli daemon mode prints a start hint when the daemon is unreachable", async () => {
  const output = collectWrites();
  const code = await runConversationCli({
    argv: ["--url", "http://127.0.0.1:9", "--token", "t", "--no-events"],
    input: makeTextInputStream(["hi"]),
    output,
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  assert.equal(code, 1);
  assert.match(output.text, /cli\.mjs daemon start/);
});

test("runConversationCli standalone mode chats and never starts a live desktop session", async (t) => {
  const root = tempDir(t, "jev-conv-cli-");
  const output = collectWrites();
  const code = await runConversationCli({
    argv: ["--standalone", "--state-dir", join(root, "state")],
    env: { HOME: root, BRAID_HOME: root, PATH: "" },
    input: makeTextInputStream([
      "привет",
      "/new открой калькулятор",
      "/mode chat как дела?",
      "/quit",
    ]),
    output,
    chatAnswer: async ({ text }) => ({ ok: true, text: `Ответ: ${text}` }),
  });
  assert.equal(code, 0);
  assert.match(output.text, /assistant> Ответ: привет/);
  assert.match(
    output.text,
    /\[goal\] Живое управление рабочим столом отключено/,
  );
  assert.match(output.text, /assistant> Ответ: как дела\?/);
  assert.equal(output.text.includes("Запускаю"), false);
});
