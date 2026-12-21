// jev.mjs unit tests: threshold mapping at and around both borders, the
// request shape (caller text only), configuration resolution and every failure
// mode of decide(). No request leaves the process: fetch is always injected.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classify,
  buildRequest,
  decide,
  loadSystemOneConfig,
  DEFAULT_URL,
  DEFAULT_MODEL,
  DEFAULT_ASK_AT,
  DEFAULT_DEFER_BELOW,
  DEFAULT_TIMEOUT_MS,
} from "../jev.mjs";

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
  };
}

function answer(p, extra = {}) {
  return {
    model: "jev-1.16.0",
    answers: {
      needs_braid: { noul: p },
      ...(extra.kind ? { kind: { choice: extra.kind } } : {}),
    },
    usage: { input_tokens: 120, output_tokens: 8 },
  };
}

test("classify maps at and around both thresholds", () => {
  assert.equal(classify(1), "ask");
  assert.equal(classify(DEFAULT_ASK_AT), "ask");
  assert.equal(classify(DEFAULT_ASK_AT + 0.001), "ask");
  assert.equal(classify(DEFAULT_ASK_AT - 0.001), "defer");
  assert.equal(classify(DEFAULT_DEFER_BELOW + 0.001), "defer");
  assert.equal(classify(DEFAULT_DEFER_BELOW), "skip");
  assert.equal(classify(DEFAULT_DEFER_BELOW - 0.001), "skip");
  assert.equal(classify(0), "skip");
  assert.equal(classify(0.5), "defer");
  assert.equal(classify(0.65, { askAt: 0.6, deferBelow: 0.4 }), "ask");
  assert.equal(classify(0.5, { askAt: 0.6, deferBelow: 0.4 }), "defer");
  assert.equal(classify(0.4, { askAt: 0.6, deferBelow: 0.4 }), "skip");
  assert.throws(() => classify(NaN));
  assert.throws(() => classify(undefined));
});

test("buildRequest state is the caller text only, one noul question by default", () => {
  const body = buildRequest({ callerText: "проверь журнал" });
  assert.equal(body.model, DEFAULT_MODEL);
  assert.deepEqual(body.state, { caller_text: "проверь журнал" });
  assert.deepEqual(Object.keys(body.questions), ["needs_braid"]);
  assert.equal(body.questions.needs_braid.type, "noul");
  assert.equal(typeof body.questions.needs_braid.instructions, "string");
  assert.deepEqual(Object.keys(body.questions.needs_braid.criteria), [
    "true",
    "false",
  ]);
  // No transcript, no synthesis: nothing beyond the caller's own words.
  assert.deepEqual(Object.keys(body.state), ["caller_text"]);
});

test("pendingAnswer adds one code flag and kind is opt-in", () => {
  const pending = buildRequest({
    callerText: "ну и где ответ?",
    pendingAnswer: true,
  });
  assert.deepEqual(pending.state, {
    caller_text: "ну и где ответ?",
    braid_answer_pending: true,
  });
  assert.deepEqual(
    Object.keys(buildRequest({ callerText: "x", pendingAnswer: false }).state),
    ["caller_text"],
  );
  const withKind = buildRequest({ callerText: "x", includeKind: true });
  assert.deepEqual(Object.keys(withKind.questions), ["needs_braid", "kind"]);
  assert.equal(withKind.questions.kind.type, "choice");
});

test("decide sends one POST and returns action, p and latency", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse(answer(0.82));
  };
  const result = await decide(
    { callerText: "check the journal" },
    { key: "test-key", fetchImpl },
  );
  assert.equal(result.action, "ask");
  assert.equal(result.p, 0.82);
  assert.equal(typeof result.latencyMs, "number");
  assert.ok(result.latencyMs >= 0);
  assert.deepEqual(result.usage, { input_tokens: 120, output_tokens: 8 });
  assert.equal("kind" in result, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, DEFAULT_URL);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, "Bearer test-key");
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body.state, { caller_text: "check the journal" });
  assert.deepEqual(Object.keys(body.questions), ["needs_braid"]);
});

test("decide honours askAt and deferBelow and returns kind only when asked", async () => {
  let p = 0.65;
  const fetchImpl = async () =>
    jsonResponse(answer(p, { kind: "braid_request" }));
  const deferred = await decide({ callerText: "x" }, { key: "k", fetchImpl });
  assert.equal(deferred.action, "defer");
  const asked = await decide(
    { callerText: "x" },
    { key: "k", fetchImpl, askAt: 0.6, deferBelow: 0.2 },
  );
  assert.equal(asked.action, "ask");
  const skipped = await decide(
    { callerText: "x" },
    { key: "k", fetchImpl, askAt: 0.8, deferBelow: 0.65 },
  );
  assert.equal(skipped.action, "skip");
  const withKind = await decide(
    { callerText: "x" },
    { key: "k", fetchImpl, includeKind: true },
  );
  assert.equal(withKind.kind, "braid_request");
  p = 0.95;
  const ask = await decide({ callerText: "x" }, { key: "k", fetchImpl });
  assert.equal(ask.action, "ask");
});

test("every failure mode throws and carries no key", async () => {
  const key = "super-secret-key-value";
  const failures = [
    ["HTTP 429", async () => jsonResponse({ error: "rate" }, 429)],
    ["HTTP 500", async () => jsonResponse({ error: "boom" }, 500)],
    ["HTTP 404", async () => jsonResponse({ error: "nope" }, 404)],
    [
      "network error",
      async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:9");
      },
    ],
    [
      "timeout",
      (url, init) =>
        new Promise((_, reject) => {
          init.signal.addEventListener("abort", () =>
            reject(new Error("aborted by signal")),
          );
        }),
    ],
    [
      "non-JSON body",
      async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error("bad json");
        },
      }),
    ],
    ["missing noul", async () => jsonResponse({ answers: {} })],
  ];
  for (const [name, fetchImpl] of failures) {
    await assert.rejects(
      () =>
        decide(
          { callerText: "check status" },
          { key, fetchImpl, timeoutMs: 25 },
        ),
      (err) => {
        assert.equal(typeof err.message, "string", `${name}: message`);
        assert.equal(
          err.message.includes(key),
          false,
          `${name}: error message must not carry the key`,
        );
        return true;
      },
      name,
    );
  }
});

test("decide rejects an empty caller text and a missing key without fetching", async () => {
  let called = 0;
  const fetchImpl = async () => {
    called += 1;
    return jsonResponse(answer(0.9));
  };
  await assert.rejects(() =>
    decide({ callerText: "   " }, { key: "k", fetchImpl }),
  );
  await assert.rejects(() => decide({ callerText: "hi" }, { fetchImpl }));
  await assert.rejects(() => decide({}, { key: "k", fetchImpl }));
  assert.equal(called, 0);
});

test("default timeout is 600 ms", () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 600);
  const cfg = loadSystemOneConfig({ env: {}, zshenvText: "" });
  assert.equal(cfg.timeoutMs, 600);
});

test("config defaults: off, gateway URL, run-jev model, 0.7 / 0.3", () => {
  const cfg = loadSystemOneConfig({ env: {}, zshenvText: "" });
  assert.equal(cfg.mode, "off");
  assert.equal(cfg.reason, "switch_off");
  assert.equal(cfg.url, DEFAULT_URL);
  assert.equal(cfg.model, DEFAULT_MODEL);
  assert.equal(cfg.model, "jev-latest");
  assert.equal(cfg.url, "https://llm.agent-zero.ai/v1/decisions");
  assert.equal(cfg.askAt, DEFAULT_ASK_AT);
  assert.equal(cfg.deferBelow, DEFAULT_DEFER_BELOW);
  assert.equal(cfg.askAt, 0.7);
  assert.equal(cfg.deferBelow, 0.3);
  assert.equal(cfg.key, null);
});

test("config: shadow and on need a key; without one the feature stays off", () => {
  for (const mode of ["shadow", "on"]) {
    const cfg = loadSystemOneConfig({
      env: { FISH_VOICE_SYSTEMONE: mode },
      zshenvText: "",
    });
    assert.equal(cfg.mode, "off");
    assert.equal(cfg.reason, "no_key");
    assert.equal(cfg.key, null);
  }
  const garbled = loadSystemOneConfig({
    env: { FISH_VOICE_SYSTEMONE: "banana", AGENT_ZERO_API_KEY_P0: "k" },
    zshenvText: "",
  });
  assert.equal(garbled.mode, "off");
  assert.equal(garbled.reason, "invalid_switch");
  assert.equal(garbled.key, null, "an off mode keeps no key");
});

test("config: key from env or zshenv; ENV wins; typeSafe host prefers TYPESAFE_API_KEY", () => {
  const fromEnv = loadSystemOneConfig({
    env: { FISH_VOICE_SYSTEMONE: "shadow", AGENT_ZERO_API_KEY_P0: "env-key" },
    zshenvText: "export AGENT_ZERO_API_KEY_P0='zshenv-key'\n",
  });
  assert.equal(fromEnv.mode, "shadow");
  assert.equal(fromEnv.key, "env-key");
  assert.equal(fromEnv.reason, null);

  const fromZsh = loadSystemOneConfig({
    env: { FISH_VOICE_SYSTEMONE: "on" },
    zshenvText: 'export AGENT_ZERO_API_KEY_P0="quoted-key"\n',
  });
  assert.equal(fromZsh.mode, "on");
  assert.equal(fromZsh.key, "quoted-key");

  const typesafe = loadSystemOneConfig({
    env: {
      FISH_VOICE_SYSTEMONE: "shadow",
      FISH_VOICE_SYSTEMONE_URL: "https://api.typesafe.ai/v1/systemone",
      TYPESAFE_API_KEY: "ts-key",
      AGENT_ZERO_API_KEY_P0: "az-key",
    },
    zshenvText: "",
  });
  assert.equal(typesafe.key, "ts-key");

  const gateway = loadSystemOneConfig({
    env: {
      FISH_VOICE_SYSTEMONE: "shadow",
      TYPESAFE_API_KEY: "ts-key",
      AGENT_ZERO_API_KEY_P0: "az-key",
    },
    zshenvText: "",
  });
  assert.equal(gateway.key, "az-key", "gateway URL takes the gateway key");

  const onlyTypesafe = loadSystemOneConfig({
    env: { FISH_VOICE_SYSTEMONE: "shadow", TYPESAFE_API_KEY: "ts-key" },
    zshenvText: "",
  });
  assert.equal(onlyTypesafe.key, "ts-key", "the other key is a fallback");
});

test("config: threshold and model overrides parse; junk falls back", () => {
  const cfg = loadSystemOneConfig({
    env: {
      FISH_VOICE_SYSTEMONE: "on",
      AGENT_ZERO_API_KEY_P0: "k",
      FISH_VOICE_SYSTEMONE_MODEL: "jev-1.16.0",
      FISH_VOICE_SYSTEMONE_URL: "https://api.typesafe.ai/v1/systemone",
      FISH_VOICE_SYSTEMONE_ASK_AT: "0.6",
      FISH_VOICE_SYSTEMONE_DEFER_BELOW: "0.2",
      FISH_VOICE_SYSTEMONE_TIMEOUT_MS: "800",
    },
    zshenvText: "",
  });
  assert.equal(cfg.model, "jev-1.16.0");
  assert.equal(cfg.askAt, 0.6);
  assert.equal(cfg.deferBelow, 0.2);
  assert.equal(cfg.timeoutMs, 800);
  const junk = loadSystemOneConfig({
    env: {
      FISH_VOICE_SYSTEMONE: "on",
      AGENT_ZERO_API_KEY_P0: "k",
      FISH_VOICE_SYSTEMONE_ASK_AT: "not-a-number",
      FISH_VOICE_SYSTEMONE_DEFER_BELOW: "-1",
    },
    zshenvText: "",
  });
  assert.equal(junk.askAt, DEFAULT_ASK_AT);
  assert.equal(junk.deferBelow, DEFAULT_DEFER_BELOW);
});
