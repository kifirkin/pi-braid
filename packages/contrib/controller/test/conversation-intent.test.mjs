import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  classifyTextInput,
  createConversation,
  needsScreenContext,
} from "../conversation.mjs";
import { readAnswer, writePending } from "../confirm-channel.mjs";

const CONFIRM_ID = "confirm-0123456789abcdef";

function tempDir(t, prefix = "jev-intent-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createFakeSupervisor() {
  const calls = [];
  const state = { active: null, queue: [] };
  return {
    calls,
    state,
    submitGoal(body) {
      calls.push({ ...body });
      if (body.mode === "new") {
        return Promise.resolve({
          status: 200,
          body: { accepted: true, queued: false, runId: "run-1" },
        });
      }
      return Promise.resolve({
        status: 200,
        body: {
          accepted: true,
          runId: "run-1",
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

function pendingOf(now) {
  return {
    confirmId: CONFIRM_ID,
    runId: "run-confirm",
    goal: "send the message",
    proposed: { action: "click_element", target: "e1" },
    label: "Send",
    frameSeq: 1,
    askedAt: now - 1000,
    expiresAt: now + 60000,
  };
}

const INTENT_TABLE = [
  ["", "empty"],
  ["   ", "empty"],
  // Greetings, small talk, questions.
  ["Привет, как дела?", "chat"],
  ["Здравствуйте, доброе утро", "chat"],
  ["расскажи анекдот", "chat"],
  ["What is the weather?", "chat"],
  ["tell me a joke", "chat"],
  ["What is Dustbox?", "chat"],
  ["Explain how computers work", "chat"],
  ["I like tea", "chat"],
  ["hello", "chat"],
  ["how are you?", "chat"],
  ["спасибо", "chat"],
  ["мне нравится кофе", "chat"],
  ["What's the capital of France?", "chat"],
  // App opinions and bare app-name mentions.
  ["I use Telegram every day", "chat"],
  ["Safari is slow today", "chat"],
  ["Мне нравится Телеграм", "chat"],
  ["Chrome is my default browser", "chat"],
  ["Я каждый день открываю Telegram", "chat"],
  ["Spotify is better than Apple Music", "chat"],
  ["Файндер удобнее проводника", "chat"],
  ["Telegram keeps notifying me", "chat"],
  ["Я пользуюсь Safari на маке", "chat"],
  ["Notes is where I keep my ideas", "chat"],
  // How-to, advice and capability questions.
  ["Как открыть настройки?", "chat"],
  ["Как открыть калькулятор?", "chat"],
  ["How do I open Terminal?", "chat"],
  ["How do I close Safari?", "chat"],
  ["What can you run on a Mac?", "chat"],
  ["Can you run commands?", "chat"],
  ["Почему Safari не закрывается?", "chat"],
  ["Why won't Chrome open?", "chat"],
  ["What do you think of Telegram?", "chat"],
  ["Как переключить окно на маке?", "chat"],
  ["Объясни, как пользоваться Finder", "chat"],
  ["Где найти настройки Telegram?", "chat"],
  ["Сколько стоит Telegram Premium?", "chat"],
  ["Which browser is faster, Chrome or Safari?", "chat"],
  ["Do you like Spotify?", "chat"],
  ["Зачем нужен Finder?", "chat"],
  ["What is Telegram used for?", "chat"],
  ["Можно ли удалить Safari?", "chat"],
  ["Как выключить уведомления в Chrome?", "chat"],
  // Direct imperatives.
  ["открой калькулятор", "desktop"],
  ["нажми на кнопку сохранить", "desktop"],
  ["click the save button", "desktop"],
  ["open Safari and click the first link", "desktop"],
  ["type hello into the search field", "desktop"],
  ["turn on dark mode", "desktop"],
  ["запусти терминал", "desktop"],
  ["выбери вторую вкладку", "desktop"],
  ["закрой окно браузера", "desktop"],
  ["скопируй текст в буфер", "desktop"],
  ["open Settings", "desktop"],
  ["send this message", "desktop"],
  ["delete that file", "desktop"],
  ["switch to Telegram", "desktop"],
  ["прокрути страницу вниз", "desktop"],
  ["включи тёмную тему", "desktop"],
  ["создай файл заметки", "desktop"],
  // Polite and adverbial imperatives.
  ["Открой, пожалуйста, калькулятор", "desktop"],
  ["Пожалуйста, открой Finder", "desktop"],
  ["please open Safari", "desktop"],
  ["Пожалуйста, закрой окно", "desktop"],
  ["Давай открой Telegram", "desktop"],
  ["теперь нажми на кнопку", "desktop"],
  // Machine context and screen requests.
  [
    "Посмотри, какие игры из Dustbox есть на этом компьютере, и выбери одну",
    "desktop",
  ],
  ["Dustbox games on this computer", "desktop"],
  ["Show me what is in the window", "chat"],
  ["Что сейчас на экране?", "chat"],
  ["What's on my screen?", "chat"],
  ["Что на экране", "chat"],
  ["Что там на экране?", "chat"],
  ["Какое окно открыто?", "chat"],
  ["Какие окна открыты?", "chat"],
  ["Что открыто на экране?", "chat"],
  ["Какая программа открыта?", "chat"],
  ["Что за окно?", "chat"],
  ["Прочитай экран", "chat"],
  ["Прочитай, что на экране", "chat"],
  ["Посмотри, что на экране", "chat"],
  ["Что видишь на экране?", "chat"],
  ["What's on screen?", "chat"],
  ["whats on screen", "chat"],
  ["What is on the screen?", "chat"],
  ["What is on my screen?", "chat"],
  ["What do you see on screen?", "chat"],
  ["What window is open?", "chat"],
  ["Which windows are open?", "chat"],
  ["What is open on screen?", "chat"],
  ["Read the screen", "chat"],
  ["Look at my screen", "chat"],
  ["What's on TV tonight?", "chat"],
  ["Open Safari and read the screen", "desktop"],
];

test("classifier table maps RU and EN chat, advice, imperative and screen utterances to exact lanes", () => {
  assert.equal(INTENT_TABLE.length >= 60, true);
  for (const [text, lane] of INTENT_TABLE) {
    assert.equal(classifyTextInput(text), lane, JSON.stringify(text));
  }
});

test("auto mode routes every table utterance to its lane without cross-calling", async () => {
  const supervisor = createFakeSupervisor();
  let chatCalls = 0;
  const conversation = createConversation({
    supervisor,
    now: () => 1000,
    perceiveScreen: () => ({ ok: false, reason: "live_disabled" }),
    chatAnswer: async () => {
      chatCalls += 1;
      return { ok: true, text: "chat reply" };
    },
  });
  for (const [text, lane] of INTENT_TABLE) {
    const chatBefore = chatCalls;
    const submitBefore = supervisor.calls.length;
    const result = await conversation.handle({ text });
    if (lane === "chat") {
      assert.equal(
        chatCalls,
        chatBefore + 1,
        `chat answer expected for ${JSON.stringify(text)}`,
      );
      assert.equal(
        supervisor.calls.length,
        submitBefore,
        `no goal expected for ${JSON.stringify(text)}`,
      );
      assert.equal(result.kind, "reply", JSON.stringify(text));
    } else if (lane === "desktop") {
      assert.equal(
        supervisor.calls.length,
        submitBefore + 1,
        `goal expected for ${JSON.stringify(text)}`,
      );
      assert.equal(
        chatCalls,
        chatBefore,
        `no chat answer expected for ${JSON.stringify(text)}`,
      );
      assert.equal(result.kind, "goal", JSON.stringify(text));
      assert.equal(supervisor.calls.at(-1).mode, "new", JSON.stringify(text));
    } else {
      assert.equal(chatCalls, chatBefore, JSON.stringify(text));
      assert.equal(supervisor.calls.length, submitBefore, JSON.stringify(text));
      assert.equal(result.kind, "reply", JSON.stringify(text));
    }
  }
});

test("needsScreenContext recognizes screen questions and rejects tasks and chit-chat", () => {
  const screenQuestions = [
    "что на экране",
    "Что сейчас на экране?",
    "что там на экране",
    "какое окно открыто",
    "какие окна открыты",
    "что открыто на экране",
    "какая программа открыта",
    "что за окно",
    "прочитай экран",
    "прочитай, что на экране",
    "посмотри, что на экране",
    "что видишь на экране",
    "what's on screen",
    "whats on screen",
    "what is on the screen",
    "what is on my screen",
    "what's on my screen",
    "what do you see on screen",
    "what window is open",
    "which windows are open",
    "what is open on screen",
    "read the screen",
    "look at my screen",
    "what's in the Telegram window",
    "what is on the Safari screen",
  ];
  for (const text of screenQuestions) {
    assert.equal(needsScreenContext(text), true, JSON.stringify(text));
  }
  const notScreen = [
    "",
    "расскажи анекдот",
    "what's on TV tonight",
    "Open Safari and read the screen",
    "I use Telegram every day",
    "Dustbox games on this computer",
  ];
  for (const text of notScreen) {
    assert.equal(needsScreenContext(text), false, JSON.stringify(text));
  }
});

test("a screen question stays in the chat lane and passes compact screen context", async () => {
  const supervisor = createFakeSupervisor();
  const requests = [];
  const conversation = createConversation({
    supervisor,
    now: () => 1000,
    perceiveScreen: () => ({
      state: {
        app: "Safari",
        window_title: "Example",
        focused: null,
        elements: [{ id: "e1", role: "link", label: "Docs" }],
        elements_total: 1,
        truncated: false,
      },
      frame: { seq: 0 },
      capturedAt: 1_700_000_000_000,
    }),
    chatAnswer: async (request) => {
      requests.push(request);
      return { ok: true, text: "На экране Safari." };
    },
  });
  const answer = await conversation.handle({ text: "Что сейчас на экране?" });
  assert.equal(answer.kind, "reply");
  assert.equal(supervisor.calls.length, 0);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].goalStatus, {
    activeRun: null,
    queue: [],
    lastRun: null,
  });
  assert.deepEqual(requests[0].screenContext, {
    ok: true,
    app: "Safari",
    windowTitle: "Example",
    capturedAt: new Date(1_700_000_000_000).toISOString(),
    summary:
      'App: Safari; Window: Example.\nElements: 1; showing 1.\n- e1: link "Docs"',
  });

  await conversation.handle({ text: "Привет, как дела?" });
  assert.equal("screenContext" in requests[1], false);
});

test("a screen question with a non-live config short-circuits to live_disabled", async (t) => {
  const dir = tempDir(t);
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({ live: { enabled: false } }));
  const supervisor = createFakeSupervisor();
  const requests = [];
  const env = { HOME: dir, BRAID_HOME: dir, PATH: "" };
  const conversation = createConversation({
    supervisor,
    configPath,
    env,
    chatAnswer: async (request) => {
      requests.push(request);
      return { ok: true, text: "ok" };
    },
  });
  const started = Date.now();
  const result = await conversation.handle({ text: "Что сейчас на экране?" });
  assert.equal(result.kind, "reply");
  assert.deepEqual(requests[0].screenContext, {
    ok: false,
    reason: "live_disabled",
  });
  assert.equal(supervisor.calls.length, 0);
  assert.equal(Date.now() - started < 1500, true);

  const withoutConfig = createConversation({
    supervisor,
    env,
    chatAnswer: async (request) => {
      requests.push(request);
      return { ok: true, text: "ok" };
    },
  });
  await withoutConfig.handle({ text: "what is on my screen?" });
  assert.deepEqual(requests[1].screenContext, {
    ok: false,
    reason: "live_disabled",
  });
});

test("injected screen failures map to safe reason codes without leaking error text", async () => {
  const supervisor = createFakeSupervisor();
  const requests = [];
  const collect = async (options, text = "what window is open") => {
    const conversation = createConversation({
      supervisor,
      chatAnswer: async (request) => {
        requests.push(request);
        return { ok: true, text: "ok" };
      },
      ...options,
    });
    await conversation.handle({ text });
    return requests.at(-1).screenContext;
  };

  const thrown = await collect({
    perceiveScreen: () => {
      throw new Error("boom at /var/tmp/private/secret-file.mjs");
    },
  });
  assert.deepEqual(thrown, { ok: false, reason: "perceive_failed" });
  assert.equal(JSON.stringify(thrown).includes("private"), false);

  const unavailable = await collect({
    perceiveScreen: () => ({ ok: false, reason: "screen_locked" }),
  });
  assert.deepEqual(unavailable, { ok: false, reason: "screen_locked" });

  const unsafe = await collect({
    perceiveScreen: () => ({
      ok: false,
      reason: "/var/tmp/private/secret-file.mjs failed",
    }),
  });
  assert.deepEqual(unsafe, { ok: false, reason: "perceive_unavailable" });

  const started = Date.now();
  const timedOut = await collect({
    perceiveScreen: () => new Promise(() => {}),
    perceiveScreenTimeoutMs: 30,
  });
  assert.deepEqual(timedOut, { ok: false, reason: "perceive_timeout" });
  assert.equal(Date.now() - started < 1000, true);
});

test("pending confirmation state reaches the chat answerer as a boolean", async (t) => {
  const stateDir = tempDir(t, "jev-intent-state-");
  const NOW = 1_800_000_000_000;
  writePending(stateDir, pendingOf(NOW));
  const supervisor = createFakeSupervisor();
  const requests = [];
  const conversation = createConversation({
    supervisor,
    stateDir,
    now: () => NOW,
    chatAnswer: async (request) => {
      requests.push(request);
      return { ok: true, text: "ok" };
    },
  });
  await conversation.handle({ text: "Привет, как дела?" });
  assert.equal(requests[0].pendingConfirm, true);
  assert.deepEqual(requests[0].goalStatus, {
    activeRun: null,
    queue: [],
    lastRun: null,
  });
  assert.equal(readAnswer(stateDir), null);

  const plain = createConversation({
    supervisor,
    now: () => NOW,
    chatAnswer: async (request) => {
      requests.push(request);
      return { ok: true, text: "ok" };
    },
  });
  await plain.handle({ text: "Привет, как дела?" });
  assert.equal(requests[1].pendingConfirm, false);
});

test("screen context defaults stay inert when the message is not a screen question", async (t) => {
  const dir = tempDir(t);
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true });
  const supervisor = createFakeSupervisor();
  const requests = [];
  const conversation = createConversation({
    supervisor,
    stateDir,
    env: { HOME: dir, BRAID_HOME: dir, PATH: "" },
    chatAnswer: async (request) => {
      requests.push(request);
      return { ok: true, text: "ok" };
    },
  });
  await conversation.handle({ text: "I use Telegram every day" });
  assert.equal(requests.length, 1);
  assert.equal("screenContext" in requests[0], false);
  assert.equal(supervisor.calls.length, 0);
});
