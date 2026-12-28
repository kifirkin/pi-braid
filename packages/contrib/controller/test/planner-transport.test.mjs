import test from "node:test";
import assert from "node:assert/strict";
import {
  createGenerativePlannerTransport,
  extractJsonObject,
  resolveReasoningEffort,
} from "../planner-transport.mjs";

const KEY = "super-secret-test-key-xyz";
const ENV = { TEST_PLANNER_KEY: KEY };

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

function textResponse(text, status = 400) {
  return {
    ok: false,
    status,
    json: async () => JSON.parse(text),
    text: async () => text,
  };
}

function actionReply(action = { action: "key", key: "enter" }) {
  return {
    choices: [{ message: { content: JSON.stringify(action) } }],
    usage: { total_tokens: 42 },
  };
}

function makeTransport(fetchImpl, extra = {}) {
  return createGenerativePlannerTransport({
    fetchImpl,
    env: ENV,
    keyEnvs: ["TEST_PLANNER_KEY"],
    ...extra,
  });
}

test("extractJsonObject handles raw, fenced, prose and string braces", () => {
  assert.deepEqual(extractJsonObject('{"action":"key","key":"a"}'), {
    action: "key",
    key: "a",
  });
  assert.deepEqual(
    extractJsonObject('```json\n{"action":"wait","ms":200}\n```'),
    { action: "wait", ms: 200 },
  );
  assert.deepEqual(
    extractJsonObject(
      'Thinking out loud...\n{"action":"ask","question":"?"} done!',
    ),
    {
      action: "ask",
      question: "?",
    },
  );
  assert.deepEqual(extractJsonObject('{"a":"}"}'), { a: "}" });
  assert.deepEqual(
    extractJsonObject('{"a":"Use {x} and \\"quoted\\" brace }"}'),
    {
      a: 'Use {x} and "quoted" brace }',
    },
  );
  assert.deepEqual(
    extractJsonObject(
      'prefix {invalid} then {"action":"key","key":"enter"} tail',
    ),
    {
      action: "key",
      key: "enter",
    },
  );
  assert.deepEqual(extractJsonObject('unclosed { decoy then {"ok":true}'), {
    ok: true,
  });
});

test("extractJsonObject rejects non-JSON, arrays and primitives", () => {
  for (const bad of [
    "",
    "no braces",
    "[1,2,3]",
    '{"a":1',
    '{"a":}',
    null,
    undefined,
  ]) {
    assert.equal(extractJsonObject(bad), null);
  }
  assert.equal(extractJsonObject('{"a":1,}'), null);
});

test("resolveReasoningEffort model defaults and explicit overrides", () => {
  assert.equal(resolveReasoningEffort("qwen-3-8-flash", null), "none");
  assert.equal(resolveReasoningEffort("qwen-3.8-flash", undefined), "none");
  assert.equal(resolveReasoningEffort("qwen3-vl-235b-a22b", null), null);
  assert.equal(resolveReasoningEffort("deepseek-chat", null), null);
  assert.equal(resolveReasoningEffort("qwen3-vl-235b-a22b", "low"), "low");
  assert.equal(resolveReasoningEffort("qwen-3-8-flash", " high "), "high");
  assert.equal(resolveReasoningEffort("qwen3-vl-235b-a22b", "none"), "none");
});

test("transport: default request body, headers, messages and result shape", async () => {
  const calls = [];
  const userContent = [{ type: "text", text: "{}" }];
  const transport = makeTransport(async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return jsonResponse(actionReply());
  });
  const res = await transport.complete({ userContent });
  assert.equal(res.ok, true);
  assert.deepEqual(res.parsed, { action: "key", key: "enter" });
  assert.equal(typeof res.text, "string");
  assert.equal(res.model, "qwen3-vl-235b-a22b");
  assert.deepEqual(res.usage, { total_tokens: 42 });
  assert.equal(typeof res.latencyMs, "number");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://llm.agent-zero.ai/v1/chat/completions");
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(calls[0].body.max_tokens, 1536);
  assert.equal(calls[0].body.temperature, 0);
  assert.equal("reasoning_effort" in calls[0].body, false);
  assert.equal(calls[0].body.messages.length, 2);
  assert.equal(calls[0].body.messages[0].role, "system");
  assert.deepEqual(calls[0].body.messages[1], {
    role: "user",
    content: userContent,
  });
  assert.equal(JSON.stringify(res).includes(KEY), false);
});

test("transport: qwen-3-8-flash auto includes reasoning_effort none", async () => {
  const bodies = [];
  const transport = makeTransport(async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return jsonResponse(actionReply());
  });
  const res = await transport.complete({
    userContent: "hi",
    model: "qwen-3-8-flash",
  });
  assert.equal(res.ok, true);
  assert.equal(bodies[0].reasoning_effort, "none");
});

test("transport: HTTP 429 fails over to fallback with reasoning none", async () => {
  const bodies = [];
  const transport = makeTransport(async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    if (bodies.length === 1) return textResponse("rate limited", 429);
    return jsonResponse(actionReply({ action: "wait", ms: 300 }));
  });
  const res = await transport.complete({ userContent: "hi" });
  assert.equal(res.ok, true);
  assert.equal(res.model, "qwen-3-8-flash");
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].model, "qwen3-vl-235b-a22b");
  assert.equal("reasoning_effort" in bodies[0], false);
  assert.equal(bodies[1].model, "qwen-3-8-flash");
  assert.equal(bodies[1].reasoning_effort, "none");
});

test("transport: unparseable or empty primary content fails over to fallback", async () => {
  for (const badContent of [
    "not json at all",
    "",
    '{"action":"key","key":"unterminated',
  ]) {
    const models = [];
    const transport = makeTransport(async (_url, init) => {
      const body = JSON.parse(init.body);
      models.push(body.model);
      if (models.length === 1) {
        return jsonResponse({
          choices: [{ message: { content: badContent } }],
        });
      }
      return jsonResponse(actionReply());
    });
    const res = await transport.complete({ userContent: "hi" });
    assert.equal(res.ok, true);
    assert.deepEqual(models, ["qwen3-vl-235b-a22b", "qwen-3-8-flash"]);
  }
});

test("transport: network error and HTTP 503 fail over to next model", async () => {
  for (const mode of ["network", "503"]) {
    const models = [];
    const transport = makeTransport(async (_url, init) => {
      const body = JSON.parse(init.body);
      models.push(body.model);
      if (models.length === 1) {
        if (mode === "network") throw new Error(`socket closed ${KEY}`);
        return textResponse("upstream down", 503);
      }
      return jsonResponse(actionReply());
    });
    const res = await transport.complete({ userContent: "hi" });
    assert.equal(res.ok, true);
    assert.equal(models.length, 2);
    assert.equal(JSON.stringify(res).includes(KEY), false);
  }
});

test("transport: 400 mentioning reasoning_effort retries same model without it", async () => {
  const bodies = [];
  const transport = makeTransport(async (_url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    if (bodies.length === 1) {
      return textResponse(
        '{"error":{"message":"invalid reasoning_effort"}}',
        400,
      );
    }
    return jsonResponse(actionReply());
  });
  const res = await transport.complete({
    userContent: "hi",
    model: "qwen-3-8-flash",
  });
  assert.equal(res.ok, true);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].model, "qwen-3-8-flash");
  assert.equal(bodies[1].model, "qwen-3-8-flash");
  assert.equal(bodies[0].reasoning_effort, "none");
  assert.equal("reasoning_effort" in bodies[1], false);
});

test("transport: non-reasoning 400 moves to fallback model", async () => {
  const models = [];
  const transport = makeTransport(async (_url, init) => {
    const body = JSON.parse(init.body);
    models.push(body.model);
    if (models.length === 1) return textResponse("bad image format", 400);
    return jsonResponse(actionReply());
  });
  const res = await transport.complete({ userContent: "hi" });
  assert.equal(res.ok, true);
  assert.deepEqual(models, ["qwen3-vl-235b-a22b", "qwen-3-8-flash"]);
});

test("transport: HTTP 401, 402, 403 return immediately without failover", async () => {
  for (const status of [401, 402, 403]) {
    let count = 0;
    const transport = makeTransport(async () => {
      count++;
      return textResponse("auth failed", status);
    });
    const res = await transport.complete({ userContent: "hi" });
    assert.deepEqual(res, {
      ok: false,
      reason: `http_${status}`,
      detail: "auth failed",
      model: "qwen3-vl-235b-a22b",
    });
    assert.equal(count, 1);
  }
});

test("transport: all candidates exhausted returns bounded attempts and modelsTried", async () => {
  let count = 0;
  const transport = makeTransport(async () => {
    count++;
    return textResponse("too many requests", 429);
  });
  const res = await transport.complete({ userContent: "hi" });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "http_429");
  assert.equal(res.attempts, 2);
  assert.deepEqual(res.modelsTried, ["qwen3-vl-235b-a22b", "qwen-3-8-flash"]);
  assert.equal(count, 2);
});

test("transport: timeout with AbortError returns ok false without hanging", async () => {
  const transport = makeTransport(
    (_url, init) =>
      new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      }),
    { timeoutMs: 30, fallbackModels: [] },
  );
  const started = Date.now();
  const res = await transport.complete({ userContent: "hi" });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "timeout");
  assert.ok(Date.now() - started < 1000);
});

test("transport: external caller abort stops immediately and removes timer", async () => {
  const ctrl = new AbortController();
  ctrl.abort();
  let count = 0;
  const transport = makeTransport(async () => {
    count++;
    return jsonResponse(actionReply());
  });
  const res = await transport.complete({
    userContent: "hi",
    signal: ctrl.signal,
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "aborted");
  assert.equal(count, 0);
});

test("transport: missing API key short-circuits before fetch", async () => {
  let count = 0;
  const transport = createGenerativePlannerTransport({
    env: {},
    apiKey: null,
    keyEnvs: ["TEST_PLANNER_KEY"],
    fetchImpl: async () => {
      count++;
      return jsonResponse(actionReply());
    },
  });
  const res = await transport.complete({ userContent: "hi" });
  assert.deepEqual(res, { ok: false, reason: "missing_api_key" });
  assert.equal(count, 0);
});

test("transport: explicit apiKey override and systemPrompt override work", async () => {
  let seen = null;
  const transport = createGenerativePlannerTransport({
    apiKey: "explicit-fake-key",
    keyEnvs: [],
    env: {},
    fetchImpl: async (_url, init) => {
      seen = { headers: init.headers, body: JSON.parse(init.body) };
      return jsonResponse(actionReply());
    },
  });
  const res = await transport.complete({
    userContent: "hi",
    systemPrompt: "custom sys",
  });
  assert.equal(res.ok, true);
  assert.equal(seen.headers.Authorization, "Bearer explicit-fake-key");
  assert.equal(seen.body.messages[0].content, "custom sys");
});

test("transport: secret key redacted from error detail and result", async () => {
  const transport = makeTransport(async () =>
    textResponse(`bad request for key ${KEY}`, 400),
  );
  const res = await transport.complete({ userContent: "hi" });
  assert.equal(res.ok, false);
  assert.equal(JSON.stringify(res).includes(KEY), false);
  assert.ok(res.detail.includes("[redacted]"));
});
