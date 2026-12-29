import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ASSET_FORMATS,
  ASSET_MAX_BYTES,
  ASSET_MIN_SHORT_SIDE,
  DEFAULT_PROVIDERS,
  PROVIDER_PRESETS,
  assetFromImage,
  buildRequest,
  decide,
  imageDimensions,
  imageRefFromPath,
  resolveProviderKey,
} from "../decision-client.mjs";

const CONTROLLER_DIR = fileURLToPath(new URL("../", import.meta.url));
const SETTINGS_PNG = join(
  CONTROLLER_DIR,
  "perception",
  "fixtures",
  "settings-640x400.png",
);
const SMALL_PNG = join(
  CONTROLLER_DIR,
  "fixtures",
  "images",
  "screen-desktop.png",
);

const ANSWERS = {
  action: {
    type: "choice",
    choice: "click_element",
    probabilities: { click_element: 0.94 },
    confidence: 0.94,
  },
  target: {
    type: "choice",
    choice: "e1",
    probabilities: { e1: 0.9 },
    confidence: 0.9,
  },
  goal_reached: { type: "noul", noul: 0.02 },
  next_action_safe: { type: "noul", noul: 0.97 },
};

const STATE = {
  goal_text: "turn on dark mode",
  screen_state: { elements: [] },
};
const QUESTIONS = {
  action: { type: "choice", criteria: { click_element: "click" } },
  target: { type: "choice", criteria: { e1: "switch", none: "none" } },
  goal_reached: { type: "noul" },
  next_action_safe: { type: "noul" },
};

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "jev-controller-decision-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function responseJson(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function okFetch(calls = []) {
  return async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return responseJson({
      model: "jev-latest",
      answers: ANSWERS,
      usage: { input_tokens: 1000, output_tokens: 0 },
    });
  };
}

function jpegHeader(width, height) {
  const buf = Buffer.alloc(23);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xc0;
  buf.writeUInt16BE(17, 4);
  buf[6] = 8;
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[21] = 0xff;
  buf[22] = 0xd9;
  return buf;
}

test("provider presets keep agent-zero primary and venice fallback with the documented models and keys", () => {
  assert.deepEqual(
    DEFAULT_PROVIDERS.map((p) => p.id),
    ["agent-zero", "venice"],
  );
  assert.deepEqual(PROVIDER_PRESETS["agent-zero"], {
    id: "agent-zero",
    baseUrl: "https://llm.agent-zero.ai/v1",
    model: "jev-latest",
    keyEnv: "AGENT_ZERO_API_KEY_P0",
    keyEnvs: ["AGENT_ZERO_API_KEY_P0", "TYPESAFE_API_KEY"],
    timeoutMs: 12000,
  });
  assert.deepEqual(PROVIDER_PRESETS.venice, {
    id: "venice",
    baseUrl: "https://api.venice.ai/api/v1",
    model: "jev-latest",
    keyEnv: "VENICE_API_KEY",
    keyEnvs: ["VENICE_API_KEY", "VENICE_API_KEY_P0", "VENICE_API_KEY_P1"],
    timeoutMs: 12000,
  });
  assert.equal(ASSET_MIN_SHORT_SIDE, 320);
  assert.equal(ASSET_MAX_BYTES, 2 * 1024 * 1024);
  assert.deepEqual(ASSET_FORMATS, ["png", "jpg", "jpeg"]);
});

test("PNG and JPEG dimension decoding reads headers and rejects non-images", () => {
  const png = readFileSync(SETTINGS_PNG);
  assert.deepEqual(imageDimensions(png, "png"), { width: 640, height: 400 });
  const jpeg = jpegHeader(400, 320);
  assert.deepEqual(imageDimensions(jpeg, "jpg"), { width: 400, height: 320 });
  assert.deepEqual(imageDimensions(jpeg, "jpeg"), { width: 400, height: 320 });
  assert.throws(() => imageDimensions(Buffer.from("nope"), "png"), /not a PNG/);
  assert.throws(
    () => imageDimensions(Buffer.from("nope"), "jpg"),
    /not a JPEG/,
  );
  assert.throws(() => imageDimensions(png, "gif"), /unsupported image format/);
});

test("imageRefFromPath computes sha256 and dimensions from the fixture file", () => {
  const ref = imageRefFromPath(SETTINGS_PNG);
  const bytes = readFileSync(SETTINGS_PNG);
  assert.equal(ref.sha256, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(ref.mime, "image/png");
  assert.equal(ref.width, 640);
  assert.equal(ref.height, 400);
});

test("assetFromImage builds the assets map with data_base64 and format", () => {
  const ref = imageRefFromPath(SETTINGS_PNG);
  const { assets, meta } = assetFromImage(ref, { baseDir: CONTROLLER_DIR });
  assert.deepEqual(Object.keys(assets), ["screen"]);
  assert.equal(assets.screen.format, "png");
  const bytes = Buffer.from(assets.screen.data_base64, "base64");
  assert.deepEqual(bytes, readFileSync(SETTINGS_PNG));
  assert.equal(meta.name, "screen");
  assert.equal(meta.width, 640);
  assert.equal(meta.height, 400);
  assert.equal(meta.sha256, ref.sha256);
  assert.equal(meta.bytes, bytes.length);
});

test("asset guards refuse small images, sha mismatches, wrong types and oversized files", () => {
  const smallRef = imageRefFromPath(SMALL_PNG);
  assert.equal(smallRef.width, 96);
  assert.throws(
    () => assetFromImage(smallRef, { baseDir: CONTROLLER_DIR }),
    /short side must be at least 320 px/,
  );

  const ref = imageRefFromPath(SETTINGS_PNG);
  assert.throws(
    () => assetFromImage({ ...ref, sha256: "0".repeat(64) }),
    /sha256 mismatch/,
  );
  assert.throws(
    () => assetFromImage({ ...ref, sha256: undefined }),
    /no sha256/,
  );
  assert.throws(
    () => assetFromImage({ ...ref, mime: "image/webp" }),
    /unsupported image type/,
  );
  assert.throws(
    () =>
      assetFromImage({
        path: "screen.webp",
        sha256: ref.sha256,
        mime: "image/webp",
      }),
    /PNG or JPEG/,
  );
  assert.throws(
    () => assetFromImage({ ...ref, path: join(CONTROLLER_DIR, "nope.png") }),
    /cannot read/,
  );

  withTempDir((dir) => {
    const big = join(dir, "big.png");
    writeFileSync(big, Buffer.alloc(ASSET_MAX_BYTES + 1, 7));
    assert.throws(() => imageRefFromPath(big), /over the .* byte guard/);
    const badPng = join(dir, "fake.png");
    writeFileSync(badPng, Buffer.alloc(64, 0));
    assert.throws(() => imageRefFromPath(badPng), /not a PNG image/);
  });
});

test("JPEG assets carry format jpg and decode from a temp file", () => {
  withTempDir((dir) => {
    const file = join(dir, "screen.jpg");
    const bytes = jpegHeader(400, 320);
    writeFileSync(file, bytes);
    const ref = imageRefFromPath(file);
    assert.equal(ref.mime, "image/jpeg");
    assert.equal(ref.width, 400);
    assert.equal(ref.height, 320);
    const { assets, meta } = assetFromImage(ref, { baseDir: dir });
    assert.equal(assets.screen.format, "jpg");
    assert.equal(meta.format, "jpg");
    assert.deepEqual(Buffer.from(assets.screen.data_base64, "base64"), bytes);
  });
});

test("buildRequest adds assets only when present and never an images array", () => {
  assert.deepEqual(buildRequest({ state: STATE, questions: QUESTIONS }), {
    model: "jev-latest",
    state: STATE,
    questions: QUESTIONS,
  });
  const assets = { screen: { data_base64: "AA==", format: "png" } };
  const body = buildRequest({ state: STATE, questions: QUESTIONS, assets });
  assert.deepEqual(body.assets, assets);
  assert.equal("images" in body, false);
});

test("decide falls over to venice on 500, 429, non-JSON, timeout and transport errors", async () => {
  const failures = [
    () => responseJson({ error: "down" }, 500),
    () => responseJson({ error: "slow down" }, 429),
    () => new Response("not json", { status: 200 }),
    () => {
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    },
    () => {
      throw new Error("connect ECONNRESET");
    },
  ];
  for (const fail of failures) {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      if (url.includes("agent-zero")) return fail();
      return responseJson({
        model: "jev-latest",
        answers: ANSWERS,
        usage: { input_tokens: 900, output_tokens: 0 },
      });
    };
    const result = await decide(
      { state: STATE, questions: QUESTIONS },
      {
        env: {
          AGENT_ZERO_API_KEY_P0: "az-secret-test",
          VENICE_API_KEY: "venice-secret-test",
        },
        zshenvText: "",
        fetchImpl,
      },
    );
    assert.equal(calls.length, 2);
    assert.match(calls[0].url, /agent-zero/);
    assert.match(calls[1].url, /api\.venice\.ai\/api\/v1\/decisions$/);
    assert.equal(result.provider, "venice");
    assert.equal(result.model, "jev-latest");
    assert.equal(result.attempts.length, 2);
    assert.equal(result.attempts[0].provider, "agent-zero");
    assert.equal(result.attempts[1].provider, "venice");
    assert.equal(result.attempts[1].status, 200);
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes("az-secret-test"), false);
    assert.equal(serialized.includes("venice-secret-test"), false);
  }
});

test("other 4xx replies do not fall over; the chain stops with the status and attempts", async () => {
  for (const status of [400, 401, 403, 404]) {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return responseJson({ error: "bad" }, status);
    };
    await assert.rejects(
      () =>
        decide(
          { state: STATE, questions: QUESTIONS },
          {
            env: {
              AGENT_ZERO_API_KEY_P0: "az-secret-test",
              VENICE_API_KEY: "venice-secret-test",
            },
            zshenvText: "",
            fetchImpl,
          },
        ),
      (err) => {
        assert.equal(err.status, status);
        assert.equal(err.attempts.length, 1);
        assert.equal(err.attempts[0].provider, "agent-zero");
        assert.equal(err.attempts[0].retryable, false);
        return true;
      },
    );
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /agent-zero/);
  }
});

test("a provider pin bypasses failover and unknown pins refuse", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return responseJson({ error: "down" }, 500);
  };
  await assert.rejects(
    () =>
      decide(
        { state: STATE, questions: QUESTIONS, provider: "venice" },
        {
          env: {
            AGENT_ZERO_API_KEY_P0: "az-secret-test",
            VENICE_API_KEY: "venice-secret-test",
          },
          zshenvText: "",
          fetchImpl,
        },
      ),
    (err) => {
      assert.equal(err.attempts.length, 1);
      assert.equal(err.attempts[0].provider, "venice");
      return true;
    },
  );
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /api\.venice\.ai/);
  assert.equal(
    calls[0].init.headers.Authorization,
    "Bearer venice-secret-test",
  );
  await assert.rejects(
    () =>
      decide(
        { state: STATE, questions: QUESTIONS, provider: "ghost" },
        { env: {}, zshenvText: "", fetchImpl },
      ),
    /unknown provider/,
  );
});

test("a provider without a key is skipped and the fallback still answers", async () => {
  const calls = [];
  const result = await decide(
    { state: STATE, questions: QUESTIONS },
    {
      env: { VENICE_API_KEY: "venice-secret-test" },
      zshenvText: "",
      fetchImpl: okFetch(calls),
    },
  );
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /api\.venice\.ai\/api\/v1\/decisions$/);
  assert.equal(
    calls[0].init.headers.Authorization,
    "Bearer venice-secret-test",
  );
  assert.equal(result.provider, "venice");
  assert.equal(result.attempts.length, 2);
  assert.equal(result.attempts[0].skipped, true);
  assert.equal(result.attempts[0].provider, "agent-zero");
  assert.match(result.attempts[0].error, /AGENT_ZERO_API_KEY_P0/);
  assert.equal(JSON.stringify(result).includes("venice-secret-test"), false);
});

test("no provider key fails with the env names and skipped attempts", async () => {
  await assert.rejects(
    () =>
      decide(
        { state: STATE, questions: QUESTIONS },
        { env: {}, zshenvText: "", fetchImpl: okFetch() },
      ),
    (err) => {
      assert.equal(err.attempts.length, 2);
      assert.equal(
        err.attempts.every((a) => a.skipped === true),
        true,
      );
      assert.match(err.message, /AGENT_ZERO_API_KEY_P0/);
      assert.match(err.message, /VENICE_API_KEY/);
      return true;
    },
  );
});

test("keys resolve from the environment first, then ~/.zshenv, per provider", () => {
  const provider = { keyEnv: "VENICE_API_KEY" };
  const envHit = resolveProviderKey(provider, {
    env: { VENICE_API_KEY: "from-env" },
    zshenvText: 'export VENICE_API_KEY="from-file"\n',
  });
  assert.equal(envHit.key, "from-env");
  assert.equal(envHit.from, "env");
  const fileHit = resolveProviderKey(provider, {
    env: {},
    zshenvText: "export VENICE_API_KEY='from-file'\n",
  });
  assert.equal(fileHit.key, "from-file");
  assert.equal(fileHit.from, "zshenv");
  const none = resolveProviderKey(provider, { env: {}, zshenvText: "" });
  assert.equal(none.key, null);
});

test("provider keyEnvs lists resolve alternate names in order from env then zshenv", () => {
  const venice = PROVIDER_PRESETS.venice;
  const envHit = resolveProviderKey(venice, {
    env: { VENICE_API_KEY_P0: "p0-secret" },
    zshenvText: "",
  });
  assert.deepEqual(envHit, {
    key: "p0-secret",
    source: "VENICE_API_KEY_P0",
    from: "env",
  });
  const zshenvHit = resolveProviderKey(venice, {
    env: {},
    zshenvText: 'export VENICE_API_KEY_P1="p1-secret"\n',
  });
  assert.deepEqual(zshenvHit, {
    key: "p1-secret",
    source: "VENICE_API_KEY_P1",
    from: "zshenv",
  });
  const agentZero = resolveProviderKey(PROVIDER_PRESETS["agent-zero"], {
    env: { TYPESAFE_API_KEY: "ts-secret" },
    zshenvText: "",
  });
  assert.equal(agentZero.source, "TYPESAFE_API_KEY");
  const first = resolveProviderKey(venice, {
    env: { VENICE_API_KEY: "v-secret", VENICE_API_KEY_P0: "p0-secret" },
    zshenvText: "",
  });
  assert.equal(first.source, "VENICE_API_KEY");
});

test("decide resolves a provider through its keyEnvs list when the legacy name is absent", async () => {
  const calls = [];
  const result = await decide(
    { state: STATE, questions: QUESTIONS },
    {
      env: { VENICE_API_KEY_P0: "venice-p0-secret" },
      zshenvText: "",
      fetchImpl: okFetch(calls),
    },
  );
  assert.equal(result.provider, "venice");
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /api\.venice\.ai\/api\/v1\/decisions$/);
  assert.equal(calls[0].init.headers.Authorization, "Bearer venice-p0-secret");
  assert.equal(JSON.stringify(result).includes("venice-p0-secret"), false);

  const fileCalls = [];
  const fromFile = await decide(
    { state: STATE, questions: QUESTIONS },
    {
      env: {},
      zshenvText: 'export VENICE_API_KEY_P1="venice-p1-secret"\n',
      fetchImpl: okFetch(fileCalls),
    },
  );
  assert.equal(fromFile.provider, "venice");
  assert.equal(
    fileCalls[0].init.headers.Authorization,
    "Bearer venice-p1-secret",
  );
});

test("decide applies each provider timeoutMs and falls over at its own boundary", async () => {
  const calls = [];
  const fetchImpl = (url, init) => {
    calls.push({ url, signal: init.signal });
    if (url.includes("slow")) {
      return new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "TimeoutError";
          reject(err);
        });
      });
    }
    return Promise.resolve(
      responseJson({
        model: "jev-latest",
        answers: ANSWERS,
        usage: { input_tokens: 900, output_tokens: 0 },
      }),
    );
  };
  const started = performance.now();
  const result = await decide(
    { state: STATE, questions: QUESTIONS },
    {
      providers: [
        {
          id: "slow",
          endpoint: "https://slow.test/decisions",
          model: "m",
          key: "slow-key",
          timeoutMs: 30,
        },
        {
          id: "fast",
          endpoint: "https://fast.test/decisions",
          model: "m",
          key: "fast-key",
          timeoutMs: 5000,
        },
      ],
      defaultTimeoutMs: 5000,
      env: {},
      zshenvText: "",
      fetchImpl,
    },
  );
  const elapsed = performance.now() - started;
  assert.equal(result.provider, "fast");
  assert.equal(result.attempts.length, 2);
  assert.equal(result.attempts[0].provider, "slow");
  assert.match(result.attempts[0].error, /timed out after/);
  assert.equal(result.attempts[1].status, 200);
  assert.equal(calls.length, 2);
  assert.ok(elapsed >= 15 && elapsed < 400, `elapsed ${elapsed} ms`);
});

test("an explicit timeout overrides provider timeout and defaultTimeoutMs backs a provider without one", async () => {
  const hangingFetch = (url, init) =>
    new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => {
        const err = new Error("aborted");
        err.name = "TimeoutError";
        reject(err);
      });
    });

  const explicitStarted = performance.now();
  await assert.rejects(
    () =>
      decide(
        { state: STATE, questions: QUESTIONS },
        {
          providers: [
            {
              id: "p",
              endpoint: "https://p.test/decisions",
              model: "m",
              key: "k",
              timeoutMs: 5000,
            },
          ],
          timeoutMs: 25,
          env: {},
          zshenvText: "",
          fetchImpl: hangingFetch,
        },
      ),
    /timed out after/,
  );
  const explicitElapsed = performance.now() - explicitStarted;
  assert.ok(explicitElapsed >= 15 && explicitElapsed < 1000);

  const fallbackStarted = performance.now();
  await assert.rejects(
    () =>
      decide(
        { state: STATE, questions: QUESTIONS },
        {
          providers: [
            {
              id: "p2",
              endpoint: "https://p2.test/decisions",
              model: "m",
              key: "k",
            },
          ],
          defaultTimeoutMs: 25,
          env: {},
          zshenvText: "",
          fetchImpl: hangingFetch,
        },
      ),
    /timed out after/,
  );
  const fallbackElapsed = performance.now() - fallbackStarted;
  assert.ok(fallbackElapsed >= 15 && fallbackElapsed < 1000);
});

test("decide attaches an image as an assets entry and sends no images array", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return responseJson({
      model: "jev-1-16-0",
      answers: ANSWERS,
      usage: { input_tokens: 1450, output_tokens: 0 },
    });
  };
  const ref = imageRefFromPath(SETTINGS_PNG);
  const result = await decide(
    {
      state: { ...STATE, image_asset: "screen" },
      questions: QUESTIONS,
      image: ref,
    },
    {
      env: { AGENT_ZERO_API_KEY_P0: "az-secret-test" },
      zshenvText: "",
      fetchImpl,
      baseDir: CONTROLLER_DIR,
    },
  );
  assert.equal(calls.length, 1);
  const body = calls[0].body;
  assert.equal("images" in body, false);
  assert.equal(body.assets.screen.format, "png");
  assert.deepEqual(
    Buffer.from(body.assets.screen.data_base64, "base64"),
    readFileSync(SETTINGS_PNG),
  );
  assert.equal(result.provider, "agent-zero");
  assert.equal(result.model, "jev-1-16-0");
  assert.equal(result.latencyMs >= 0, true);
  assert.equal(JSON.stringify(result).includes("az-secret-test"), false);
});

test("planted tamper: dropping the keyEnvs list branch reddens the venice key-list resolution check", async (t) => {
  const source = readFileSync(
    join(CONTROLLER_DIR, "decision-client.mjs"),
    "utf8",
  );
  const listBranch = `  if (Array.isArray(provider?.keyEnvs)) return keyNamesOf(provider.keyEnvs);`;
  assert.ok(source.includes(listBranch), "keyEnvs branch text must exist");
  const venice = {
    id: "venice",
    keyEnv: "VENICE_API_KEY",
    keyEnvs: ["VENICE_API_KEY", "VENICE_API_KEY_P0", "VENICE_API_KEY_P1"],
  };
  const predicate = (mod) =>
    mod.resolveProviderKey(venice, {
      env: { VENICE_API_KEY_P0: "p0-secret" },
      zshenvText: "",
    }).key === "p0-secret";
  const dir = mkdtempSync(join(tmpdir(), "jev-decision-tamper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const baselinePath = join(dir, "decision-client-baseline.mjs");
  writeFileSync(baselinePath, source);
  const baseline = await import(pathToFileURL(baselinePath).href);
  assert.equal(predicate(baseline), true);
  const mutantPath = join(dir, "decision-client-mutant.mjs");
  writeFileSync(
    mutantPath,
    source.replace(
      listBranch,
      "  if (false) return keyNamesOf(provider.keyEnvs);",
    ),
  );
  const mutant = await import(pathToFileURL(mutantPath).href);
  assert.equal(predicate(mutant), false);
});

test("an invalid asset refuses before any gateway call", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return responseJson({ answers: ANSWERS });
  };
  const smallRef = imageRefFromPath(SMALL_PNG);
  await assert.rejects(
    () =>
      decide(
        { state: STATE, questions: QUESTIONS, image: smallRef },
        {
          env: { AGENT_ZERO_API_KEY_P0: "az-secret-test" },
          zshenvText: "",
          fetchImpl,
          baseDir: CONTROLLER_DIR,
        },
      ),
    /short side must be at least 320 px/,
  );
  assert.equal(calls, 0);
});

test("decideDirect includes bounded response body detail on HTTP 400", async () => {
  const { decideDirect } = await import("../decision-client.mjs");
  let caught = null;
  try {
    await decideDirect(
      { state: { goal_text: "g" }, questions: { action: { type: "choice" } } },
      {
        key: "test-key",
        fetchImpl: async () => ({
          ok: false,
          status: 400,
          text: async () => '{"error":"Invalid request parameters"}',
        }),
      },
    );
  } catch (err) {
    caught = err;
  }
  assert.ok(caught);
  assert.equal(caught.status, 400);
  assert.equal(caught.retryable, false);
  assert.match(caught.message, /Invalid request parameters/);
  assert.equal(typeof caught.detail, "string");
});
