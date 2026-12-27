import test from "node:test";
import assert from "node:assert/strict";

import {
  TYPED_AFTER_KEYS,
  createStringHelper,
  extractJsonObject,
  normalizeAfterKey,
} from "../string-helper.mjs";

function makeHelper(chat, options = {}) {
  return createStringHelper({
    chat,
    resolveKey: () => "test-key",
    env: {},
    timeoutMs: 200,
    ...options,
  });
}

test("extractJsonObject reads raw, fenced and prose-wrapped objects and never throws", () => {
  assert.deepEqual(extractJsonObject('{"text":"hello"}'), { text: "hello" });
  assert.deepEqual(extractJsonObject('```json\n{"command":"echo hi"}\n```'), {
    command: "echo hi",
  });
  assert.deepEqual(
    extractJsonObject(
      'Sure, here you go: {"text":"a } b \\"quoted\\""} thanks',
    ),
    { text: 'a } b "quoted"' },
  );
  assert.equal(extractJsonObject("[1,2,3]"), null);
  assert.equal(extractJsonObject("no object here"), null);
  assert.equal(extractJsonObject('{"unterminated": "x'), null);
  assert.equal(extractJsonObject(null), null);
  assert.equal(extractJsonObject(undefined), null);
  assert.equal(extractJsonObject(42), null);
});

test("no resolved key returns null from every method and never calls chat", async () => {
  let calls = 0;
  const helper = createStringHelper({
    chat: async () => {
      calls += 1;
      return { content: '{"text":"x"}' };
    },
    resolveKey: () => null,
    env: {},
  });
  assert.equal(await helper.typedText({ goal: "type hello" }), null);
  assert.equal(await helper.shellCommand({ goal: "run tool" }), null);
  assert.equal(await helper.question({ goal: "do it" }), null);
  assert.equal(await helper.summarize({ goal: "read it" }), null);
  assert.equal(calls, 0);
});

test("typedText returns the exact generated string and sends text-only context", async () => {
  const requests = [];
  const helper = makeHelper(async (request, clientOptions) => {
    requests.push({ request, clientOptions });
    return { content: '{"text":"  hello world  "}' };
  });
  const result = await helper.typedText({
    goal: "fill the name",
    guidance: "owner note",
    state: {
      app: "Notes",
      window_title: "Untitled",
      focused: { role: "textbox", label: "Name", value: "" },
      elements: [
        { id: "e1", role: "textbox", label: "Name" },
        { id: "e2", role: "button", label: "Save" },
      ],
      recentActions: [
        { action: "click_element", status: "done", label: "Name" },
      ],
    },
  });
  assert.equal(result, "hello world");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].request.model, "deepseek-v4-1-flash-1214");
  assert.equal(requests[0].clientOptions.key, "test-key");
  assert.equal(
    requests[0].clientOptions.baseUrl,
    "https://llm.agent-zero.ai/v1",
  );
  const user = requests[0].request.messages[1].content;
  assert.match(user, /Goal: fill the name/);
  assert.match(user, /textbox: Name/);
  assert.match(user, /Notes/);
  assert.equal(/data:image|base64/i.test(user), false);
  assert.equal(requests[0].request.messages.length, 2);
});

test("model fallback retries once on thrown error, empty content or bad JSON", async () => {
  const models = [];
  const helper = makeHelper(async (request) => {
    models.push(request.model);
    if (models.length === 1) throw new Error("primary down");
    return { content: '{"text":"from fallback"}' };
  });
  assert.equal(await helper.typedText({ goal: "fill" }), "from fallback");
  assert.deepEqual(models, ["deepseek-v4-1-flash-1214", "mistral-5-flash"]);

  const models2 = [];
  const helper2 = makeHelper(async (request) => {
    models2.push(request.model);
    if (models2.length === 1) return { content: "" };
    return { content: '```json\n{"text":"second"}\n```' };
  });
  assert.equal(await helper2.typedText({ goal: "fill" }), "second");
  assert.equal(models2.length, 2);

  const models3 = [];
  const helper3 = makeHelper(async (request) => {
    models3.push(request.model);
    return { content: "not json" };
  });
  assert.equal(await helper3.typedText({ goal: "fill" }), null);
  assert.equal(models3.length, 2);
});

test("shellCommand accepts command or text, enforces the length bound and passes host tools", async () => {
  const seen = [];
  const helper = makeHelper(async (request) => {
    seen.push(request);
    return { content: '{"command":"/opt/bin/democli --run"}' };
  });
  const command = await helper.shellCommand({
    goal: "launch the demo",
    hostTools: [{ token: "democli", kind: "cli", path: "/opt/bin/democli" }],
  });
  assert.equal(command, "/opt/bin/democli --run");
  const prompt = seen[0].messages[1].content;
  assert.match(prompt, /\/opt\/bin\/democli/);
  assert.match(seen[0].messages[0].content, /non-interactive/i);
  assert.match(seen[0].messages[0].content, /sudo/);

  const textFallback = makeHelper(async () => ({
    content: '{"text":"echo fallback"}',
  }));
  assert.equal(
    await textFallback.shellCommand({ goal: "run echo" }),
    "echo fallback",
  );

  const tooLong = makeHelper(async () => ({
    content: JSON.stringify({ command: "x".repeat(1001) }),
  }));
  assert.equal(await tooLong.shellCommand({ goal: "run something" }), null);
});

test("question and summarize return localized non-empty strings or null on empty", async () => {
  const prompts = [];
  const helper = makeHelper(async (request) => {
    prompts.push(request.messages[1].content);
    return {
      content:
        '{"question":"Какой файл открыть?","summary":"На экране два файла."}',
    };
  });
  assert.equal(
    await helper.question({ goal: "Открой файл" }),
    "Какой файл открыть?",
  );
  assert.match(prompts[0], /Russian/);
  assert.equal(
    await helper.summarize({
      goal: "Прочитай список",
      observation: "file1\nfile2",
    }),
    "На экране два файла.",
  );
  assert.match(prompts[1], /Observation:\nfile1/);

  const emptyHelper = makeHelper(async () => ({
    content: '{"question":"   "}',
  }));
  assert.equal(await emptyHelper.question({ goal: "do it" }), null);
});

test("a hanging chat provider resolves to null at the timeout", async () => {
  const helper = makeHelper(() => new Promise(() => {}), {
    timeoutMs: 30,
    fallbackModels: [],
  });
  const started = Date.now();
  assert.equal(await helper.typedText({ goal: "fill" }), null);
  assert.ok(Date.now() - started < 1500);
});

test("extractJsonObject handles nested objects inside string fields", () => {
  assert.deepEqual(
    extractJsonObject(
      'prefix {"command":"echo {\\"a\\": 1}","text":"ok"} suffix',
    ),
    { command: 'echo {"a": 1}', text: "ok" },
  );
});

test("typedInput asks for after_key and returns the validated afterKey with the exact text", async () => {
  const requests = [];
  const helper = makeHelper(async (request) => {
    requests.push(request);
    return { content: '{"text":"  42  ","after_key":"ENTER"}' };
  });
  const result = await helper.typedInput({ goal: "calculate 6 times 7" });
  assert.deepEqual(result, { text: "42", afterKey: "enter" });
  assert.match(requests[0].messages[0].content, /after_key/);
  assert.match(requests[0].messages[1].content, /after_key/);
  assert.match(requests[0].messages[1].content, /"tab"/);

  for (const [raw, expected] of [
    ["cmd+q", null],
    ["delete", null],
    ["rm -rf /", null],
    [" Tab ", "tab"],
    ["escape", "escape"],
    [null, null],
  ]) {
    const h = makeHelper(async () => ({
      content: JSON.stringify({ text: "hello", after_key: raw }),
    }));
    assert.deepEqual(await h.typedInput({ goal: "fill" }), {
      text: "hello",
      afterKey: expected,
    });
  }

  const noAfter = makeHelper(async () => ({ content: '{"text":"plain"}' }));
  assert.deepEqual(await noAfter.typedInput({ goal: "fill" }), {
    text: "plain",
    afterKey: null,
  });

  const legacy = makeHelper(async () => ({
    content: '{"text":"legacy","after_key":"enter"}',
  }));
  assert.equal(await legacy.typedText({ goal: "fill" }), "legacy");
});

test("the afterKey allowlist is tight and normalizes case", () => {
  assert.deepEqual(TYPED_AFTER_KEYS, ["enter", "tab", "escape"]);
  assert.equal(normalizeAfterKey(" RETURN "), null);
  assert.equal(normalizeAfterKey("Enter"), "enter");
  assert.equal(normalizeAfterKey("TAB"), "tab");
  assert.equal(normalizeAfterKey("escape"), "escape");
  assert.equal(normalizeAfterKey("cmd+q"), null);
  assert.equal(normalizeAfterKey(42), null);
});
