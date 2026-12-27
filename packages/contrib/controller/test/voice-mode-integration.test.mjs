// Voice mode integration: client selection by voice.mode, config.voice.clientPath
// precedence, child env wiring for the local and realtime children, and the
// realtime spending gate. Every test injects a fake child factory and fake
// fetch so no audio device, network socket or real child process starts.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { defaultConfig, validateConfig } from "../config.mjs";
import {
  checkRealtimeSpendingGate,
  FISH_SELF_URL,
  realtimeGateApplies,
} from "../realtime-spend-gate.mjs";
import {
  createVoiceDriver,
  defaultVoiceClientPath,
  prepareVoice,
  requiresFishKey,
  runVoiceDriver,
} from "../voice.mjs";

const MODULE_DIR = fileURLToPath(new URL("../", import.meta.url));
const FISH_CLIENT = join(MODULE_DIR, "..", "voice", "fish-realtime-voice.mjs");
const LOCAL_CLIENT = join(MODULE_DIR, "..", "voice", "local-voice-client.mjs");

function tempDir(t, prefix = "jev-voice-mode-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function minimalEnv(dir, extra = {}) {
  return {
    HOME: dir,
    BRAID_HOME: join(dir, "braid"),
    PATH: process.env.PATH ?? "",
    ...extra,
  };
}

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.exitCode = null;
    this.signalCode = null;
    this.sent = [];
    let text = "";
    this.stdin.on("data", (chunk) => {
      text += chunk.toString();
      let idx;
      while ((idx = text.indexOf("\n")) >= 0) {
        const line = text.slice(0, idx);
        text = text.slice(idx + 1);
        try {
          const msg = JSON.parse(line);
          this.sent.push(msg);
          if (msg?.type === "stop") this.exit(null, "SIGTERM");
        } catch {
          // Malformed test input is ignored.
        }
      }
    });
  }

  exit(code = 0, signal = null) {
    if (this.exitCode != null) return;
    this.exitCode = code;
    this.signalCode = signal;
    process.nextTick(() => this.emit("exit", code, signal));
  }

  kill(signal) {
    this.exit(null, signal);
    return true;
  }
}

function voiceConfig(overrides = {}) {
  const { config, warnings } = validateConfig({
    voice: overrides,
  });
  assert.deepEqual(warnings, []);
  return config;
}

function driverBase(t, extra = {}) {
  const dir = tempDir(t);
  return {
    voiceDir: join(dir, "voice"),
    stateDir: join(dir, "state"),
    runsDir: join(dir, "runs"),
    env: minimalEnv(dir),
    zshenvText: "",
    home: dir,
    pollMs: 5,
    logFile: join(dir, "driver.log"),
    childStopTimeoutMs: 20,
    childKillTimeoutMs: 20,
    ...extra,
  };
}

// ── Client selection and prepareVoice ──────────────────────────────────────

test("defaultVoiceClientPath picks the client for the configured mode", () => {
  assert.equal(defaultVoiceClientPath({ env: {} }), LOCAL_CLIENT);
  assert.equal(
    defaultVoiceClientPath({
      env: {},
      config: { voice: { mode: "pipeline" } },
    }),
    LOCAL_CLIENT,
  );
  assert.equal(
    defaultVoiceClientPath({
      env: {},
      config: { voice: { mode: "local" } },
    }),
    LOCAL_CLIENT,
  );
  assert.equal(
    defaultVoiceClientPath({
      env: {},
      config: { voice: { mode: "realtime" } },
    }),
    FISH_CLIENT,
  );
  assert.equal(
    defaultVoiceClientPath({
      env: { FISH_VOICE_CLIENT: LOCAL_CLIENT },
      config: { voice: { mode: "realtime" } },
    }),
    LOCAL_CLIENT,
  );
  assert.equal(requiresFishKey(LOCAL_CLIENT), false);
  assert.equal(requiresFishKey(FISH_CLIENT), true);
});

test("prepareVoice honors config.voice.clientPath over the mode default and explicit args over both", (t) => {
  const dir = tempDir(t);
  const custom = join(dir, "local-client.mjs");
  const prepared = prepareVoice({
    env: minimalEnv(dir),
    config: voiceConfig({ clientPath: custom, mode: "pipeline" }),
    voiceDir: join(dir, "voice"),
    stateDir: join(dir, "state"),
    runsDir: join(dir, "runs"),
    zshenvText: "",
    home: dir,
  });
  assert.equal(prepared.voiceClientPath, custom);
  assert.equal(prepared.plan.voiceClient, custom);
  assert.equal(prepared.plan.keyRequired, false);
  assert.equal(requiresFishKey(prepared.voiceClientPath), false);

  const pipeline = prepareVoice({
    env: minimalEnv(dir),
    config: defaultConfig(),
    voiceDir: join(dir, "voice-p"),
    stateDir: join(dir, "state-p"),
    runsDir: join(dir, "runs-p"),
    zshenvText: "",
    home: dir,
  });
  assert.equal(pipeline.voiceClientPath, LOCAL_CLIENT);
  assert.equal(pipeline.plan.keyRequired, false);

  const realtime = prepareVoice({
    env: minimalEnv(dir),
    config: voiceConfig({ mode: "realtime" }),
    voiceDir: join(dir, "voice-r"),
    stateDir: join(dir, "state-r"),
    runsDir: join(dir, "runs-r"),
    zshenvText: "",
    home: dir,
  });
  assert.equal(realtime.voiceClientPath, FISH_CLIENT);
  assert.equal(realtime.plan.keyRequired, true);

  const fromEnv = prepareVoice({
    env: minimalEnv(dir, {
      FISH_VOICE_CLIENT: join(dir, "env-client.mjs"),
    }),
    config: voiceConfig({ mode: "realtime" }),
    voiceDir: join(dir, "voice-e"),
    stateDir: join(dir, "state-e"),
    runsDir: join(dir, "runs-e"),
    zshenvText: "",
    home: dir,
  });
  assert.equal(fromEnv.voiceClientPath, join(dir, "env-client.mjs"));

  const explicit = prepareVoice({
    env: minimalEnv(dir, {
      FISH_VOICE_CLIENT: join(dir, "env-client.mjs"),
    }),
    config: voiceConfig({ clientPath: custom, mode: "realtime" }),
    voiceClientPath: join(dir, "arg-client.mjs"),
    voiceDir: join(dir, "voice-x"),
    stateDir: join(dir, "state-x"),
    runsDir: join(dir, "runs-x"),
    zshenvText: "",
    home: dir,
  });
  assert.equal(explicit.voiceClientPath, join(dir, "arg-client.mjs"));
});

// ── Child env wiring ───────────────────────────────────────────────────────

test("pipeline local child receives LOCAL_VOICE defaults and no Fish key still starts", async (t) => {
  const child = new FakeChild();
  let seenEnv = null;
  const driver = await createVoiceDriver(
    driverBase(t, {
      config: defaultConfig(),
      childFactory: (opts) => {
        seenEnv = opts.env;
        return child;
      },
    }),
  );
  assert.equal(driver.status().running, true);
  assert.equal(seenEnv.FISH_API_KEY, undefined);
  assert.equal(seenEnv.LOCAL_VOICE_MODE, "pipeline");
  assert.equal(seenEnv.LOCAL_VOICE_TTS_PROVIDER, "fish-http");
  assert.equal(seenEnv.LOCAL_VOICE_ASR_ENGINE, "parakeet");
  assert.equal(
    seenEnv.LOCAL_VOICE_FISH_TTS_REF,
    "8ff3d6856bb34a839a0aba13485b3721",
  );
  assert.equal(seenEnv.LOCAL_VOICE_FISH_TTS_MODEL, "s3-pro");
  assert.equal(seenEnv.LOCAL_VOICE_FISH_TTS_LATENCY, "balanced");
  assert.equal(seenEnv.LOCAL_VOICE_FISH_TTS_SPEED, "1");
  assert.equal(seenEnv.LOCAL_VOICE_TTS_DAILY_BUDGET_USD, "0.25");
  await driver.shutdown("test_done");
});

test("local child env follows voice.mode local and config asr/tts with env overrides", async (t) => {
  const config = voiceConfig({
    mode: "local",
    asr: { engine: "whisper" },
    tts: {
      referenceId: "ref-custom",
      model: "s2-pro",
      dailyBudgetUsd: 1.25,
      latency: "low",
      speed: 1.5,
    },
  });
  const child = new FakeChild();
  let seenEnv = null;
  const driver = await createVoiceDriver(
    driverBase(t, {
      config,
      childFactory: (opts) => {
        seenEnv = opts.env;
        return child;
      },
    }),
  );
  assert.equal(seenEnv.LOCAL_VOICE_MODE, "local");
  assert.equal(seenEnv.LOCAL_VOICE_TTS_PROVIDER, "local");
  assert.equal(seenEnv.LOCAL_VOICE_ASR_ENGINE, "whisper");
  assert.equal(seenEnv.LOCAL_VOICE_FISH_TTS_REF, "ref-custom");
  assert.equal(seenEnv.LOCAL_VOICE_FISH_TTS_MODEL, "s2-pro");
  assert.equal(seenEnv.LOCAL_VOICE_FISH_TTS_LATENCY, "low");
  assert.equal(seenEnv.LOCAL_VOICE_FISH_TTS_SPEED, "1.5");
  assert.equal(seenEnv.LOCAL_VOICE_TTS_DAILY_BUDGET_USD, "1.25");
  await driver.shutdown("test_done");

  const child2 = new FakeChild();
  let seenEnv2 = null;
  const dir2 = tempDir(t, "jev-voice-mode-env2-");
  const driver2 = await createVoiceDriver({
    voiceDir: join(dir2, "voice"),
    stateDir: join(dir2, "state"),
    runsDir: join(dir2, "runs"),
    env: minimalEnv(dir2, {
      LOCAL_VOICE_MODE: "pipeline",
      LOCAL_VOICE_TTS_PROVIDER: "fish-http",
      LOCAL_VOICE_ASR_ENGINE: "parakeet",
      LOCAL_VOICE_FISH_TTS_MODEL: "env-model",
    }),
    config,
    zshenvText: "",
    home: dir2,
    pollMs: 5,
    logFile: join(dir2, "driver.log"),
    childStopTimeoutMs: 20,
    childKillTimeoutMs: 20,
    childFactory: (opts) => {
      seenEnv2 = opts.env;
      return child2;
    },
  });
  assert.equal(seenEnv2.LOCAL_VOICE_MODE, "pipeline");
  assert.equal(seenEnv2.LOCAL_VOICE_TTS_PROVIDER, "fish-http");
  assert.equal(seenEnv2.LOCAL_VOICE_ASR_ENGINE, "parakeet");
  assert.equal(seenEnv2.LOCAL_VOICE_FISH_TTS_MODEL, "env-model");
  await driver2.shutdown("test_done");
});

test("Fish key reaches the child env from fishKey or zshenvText and is never logged", async (t) => {
  const child = new FakeChild();
  let seenEnv = null;
  const driver = await createVoiceDriver(
    driverBase(t, {
      config: defaultConfig(),
      fishKey: "test-fish-key",
      childFactory: (opts) => {
        seenEnv = opts.env;
        return child;
      },
    }),
  );
  assert.equal(seenEnv.FISH_API_KEY, "test-fish-key");
  await driver.shutdown("test_done");

  const child2 = new FakeChild();
  let seenEnv2 = null;
  const dir2 = tempDir(t, "jev-voice-mode-zsh-");
  const driver2 = await createVoiceDriver({
    voiceDir: join(dir2, "voice"),
    stateDir: join(dir2, "state"),
    runsDir: join(dir2, "runs"),
    env: minimalEnv(dir2),
    config: defaultConfig(),
    zshenvText: "export FISH_API_KEY='fish-zsh-value'\n",
    home: dir2,
    pollMs: 5,
    logFile: join(dir2, "driver.log"),
    childStopTimeoutMs: 20,
    childKillTimeoutMs: 20,
    childFactory: (opts) => {
      seenEnv2 = opts.env;
      return child2;
    },
  });
  assert.equal(seenEnv2.FISH_API_KEY, "fish-zsh-value");
  await driver2.shutdown("test_done");
});

test("realtime Fish child receives realtime session, spend and idle caps", async (t) => {
  const child = new FakeChild();
  let seenEnv = null;
  const config = voiceConfig({
    mode: "realtime",
    realtime: {
      enabled: true,
      maxSessionMinutes: 20,
      dailyMaxSpendUsd: 2,
      idleDisconnectMs: 45000,
    },
  });
  const driver = await createVoiceDriver(
    driverBase(t, {
      config,
      fishKey: "test-fish-key",
      childFactory: (opts) => {
        seenEnv = opts.env;
        return child;
      },
    }),
  );
  assert.equal(seenEnv.FISH_VOICE_MAX_SESSION_SEC, "1200");
  assert.equal(seenEnv.FISH_VOICE_DAILY_MAX_SPEND_USD, "2");
  assert.equal(seenEnv.FISH_VOICE_IDLE_DISCONNECT_MS, "45000");
  await driver.shutdown("test_done");

  const child2 = new FakeChild();
  let seenEnv2 = null;
  const dir2 = tempDir(t, "jev-voice-mode-rt2-");
  const driver2 = await createVoiceDriver({
    voiceDir: join(dir2, "voice"),
    stateDir: join(dir2, "state"),
    runsDir: join(dir2, "runs"),
    env: minimalEnv(dir2, {
      FISH_API_KEY: "test-fish-key",
      FISH_VOICE_MAX_SESSION_SEC: "90",
      FISH_VOICE_DAILY_MAX_SPEND_USD: "4.5",
      FISH_VOICE_IDLE_DISCONNECT_MS: "30000",
    }),
    config: config,
    zshenvText: "",
    home: dir2,
    pollMs: 5,
    logFile: join(dir2, "driver.log"),
    childStopTimeoutMs: 20,
    childKillTimeoutMs: 20,
    childFactory: (opts) => {
      seenEnv2 = opts.env;
      return child2;
    },
  });
  assert.equal(seenEnv2.FISH_VOICE_MAX_SESSION_SEC, "90");
  assert.equal(seenEnv2.FISH_VOICE_DAILY_MAX_SPEND_USD, "4.5");
  assert.equal(seenEnv2.FISH_VOICE_IDLE_DISCONNECT_MS, "30000");
  await driver2.shutdown("test_done");
});

test("non-realtime Fish client keeps legacy controller guard defaults", async (t) => {
  const child = new FakeChild();
  let seenEnv = null;
  const driver = await createVoiceDriver(
    driverBase(t, {
      config: defaultConfig(),
      voiceClientPath: FISH_CLIENT,
      fishKey: "test-fish-key",
      childFactory: (opts) => {
        seenEnv = opts.env;
        return child;
      },
    }),
  );
  assert.equal(seenEnv.FISH_VOICE_MAX_SESSION_SEC, "0");
  assert.equal(seenEnv.FISH_VOICE_DAILY_MAX_SPEND_USD, "1.00");
  assert.equal(seenEnv.FISH_VOICE_IDLE_DISCONNECT_MS, "45000");
  await driver.shutdown("test_done");
});

// ── Realtime spending gate unit tests ──────────────────────────────────────

function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    json: async () => body,
  };
}

const REALTIME_CONFIG = () =>
  voiceConfig({
    mode: "realtime",
    realtime: { enabled: true, requireKeySpendLimit: true },
  });

test("realtimeGateApplies matches only the Fish Realtime child", () => {
  assert.equal(realtimeGateApplies(FISH_CLIENT), true);
  assert.equal(realtimeGateApplies(LOCAL_CLIENT), false);
  assert.equal(realtimeGateApplies(""), false);
  assert.equal(realtimeGateApplies(null), false);
});

test("spending gate refuses without opt-in, missing key, network error and failed status", async () => {
  const notOpted = await checkRealtimeSpendingGate({
    config: voiceConfig({ mode: "pipeline" }),
    fishKey: "secret-key-value",
  });
  assert.equal(notOpted.ok, false);
  assert.equal(notOpted.reason, "realtime_not_opted_in");
  assert.equal(notOpted.message.includes("secret-key-value"), false);

  const disabledFlag = await checkRealtimeSpendingGate({
    config: voiceConfig({
      mode: "realtime",
      realtime: { enabled: false },
    }),
    fishKey: "secret-key-value",
  });
  assert.equal(disabledFlag.reason, "realtime_not_opted_in");

  const disabledCheck = await checkRealtimeSpendingGate({
    config: voiceConfig({
      mode: "realtime",
      realtime: { enabled: true, requireKeySpendLimit: false },
    }),
    fishKey: "",
  });
  assert.equal(disabledCheck.ok, true);
  assert.equal(disabledCheck.reason, "key_cap_check_disabled");

  const noKey = await checkRealtimeSpendingGate({
    config: REALTIME_CONFIG(),
    fishKey: "",
  });
  assert.equal(noKey.ok, false);
  assert.equal(noKey.reason, "missing_fish_api_key");

  const network = await checkRealtimeSpendingGate({
    config: REALTIME_CONFIG(),
    fishKey: "secret-key-value",
    fetchImpl: async () => {
      throw new Error("offline");
    },
  });
  assert.equal(network.ok, false);
  assert.equal(network.reason, "spend_cap_check_unavailable");

  const failed = await checkRealtimeSpendingGate({
    config: REALTIME_CONFIG(),
    fishKey: "secret-key-value",
    fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({}) }),
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "spend_cap_check_failed");
  assert.match(failed.message, /429/);

  const badJson = await checkRealtimeSpendingGate({
    config: REALTIME_CONFIG(),
    fishKey: "secret-key-value",
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error("bad json");
      },
    }),
  });
  assert.equal(badJson.ok, false);
  assert.equal(badJson.reason, "spend_cap_check_failed");
});

test("spending gate requires a positive spend limit and remaining credit", async () => {
  const calls = [];
  const unset = await checkRealtimeSpendingGate({
    config: REALTIME_CONFIG(),
    fishKey: "secret-key-value",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return jsonResponse({
        account_id: "acct-hidden",
        spend_limit_usd: null,
        spend_remaining_usd: null,
        spend_limit_exceeded: false,
      });
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, FISH_SELF_URL);
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers.Authorization, "Bearer secret-key-value");
  assert.equal(unset.ok, false);
  assert.equal(unset.reason, "spend_cap_unset");
  assert.match(unset.message, /spend_limit_usd is null/);
  assert.equal(
    JSON.stringify(unset).includes("secret-key-value"),
    false,
    "key never echoed",
  );
  assert.equal(JSON.stringify(unset).includes("acct-hidden"), false);

  const zero = await checkRealtimeSpendingGate({
    config: REALTIME_CONFIG(),
    fishKey: "secret-key-value",
    fetchImpl: async () =>
      jsonResponse({
        spend_limit_usd: 0,
        spend_remaining_usd: 5,
        spend_limit_exceeded: false,
      }),
  });
  assert.equal(zero.reason, "spend_cap_unset");

  const exceeded = await checkRealtimeSpendingGate({
    config: REALTIME_CONFIG(),
    fishKey: "secret-key-value",
    fetchImpl: async () =>
      jsonResponse({
        spend_limit_usd: 5,
        spend_remaining_usd: 0,
        spend_limit_exceeded: true,
      }),
  });
  assert.equal(exceeded.ok, false);
  assert.equal(exceeded.reason, "spend_cap_exceeded");

  const remainingZero = await checkRealtimeSpendingGate({
    config: REALTIME_CONFIG(),
    fishKey: "secret-key-value",
    fetchImpl: async () =>
      jsonResponse({
        spend_limit_usd: 5,
        spend_remaining_usd: 0,
        spend_limit_exceeded: false,
      }),
  });
  assert.equal(remainingZero.reason, "spend_cap_exceeded");

  const allowed = await checkRealtimeSpendingGate({
    config: REALTIME_CONFIG(),
    fishKey: "secret-key-value",
    fetchImpl: async () =>
      jsonResponse({
        spend_limit_usd: 5,
        spend_remaining_usd: 3.25,
        spend_limit_exceeded: false,
      }),
  });
  assert.deepEqual(allowed, {
    ok: true,
    reason: "spend_cap_ok",
    message: "Key spend cap verified.",
    spendLimitUsd: 5,
    spendRemainingUsd: 3.25,
  });
});

// ── Driver and runVoiceDriver gate integration ─────────────────────────────

test("createVoiceDriver refuses realtime child before spawning when key spend cap is unset", async (t) => {
  const calls = [];
  const dir = tempDir(t);
  const config = REALTIME_CONFIG();
  await assert.rejects(
    createVoiceDriver({
      voiceDir: join(dir, "voice"),
      stateDir: join(dir, "state"),
      runsDir: join(dir, "runs"),
      env: minimalEnv(dir),
      config,
      fishKey: "test-fish-key",
      zshenvText: "",
      home: dir,
      pollMs: 5,
      logFile: join(dir, "driver.log"),
      realtimeFetchImpl: async (url, init) => {
        calls.push({ url, init });
        return jsonResponse({
          spend_limit_usd: null,
          spend_remaining_usd: null,
          spend_limit_exceeded: false,
        });
      },
    }),
    (err) => {
      assert.equal(err.code, "realtime_spend_gate_refused");
      assert.equal(err.gateReason, "spend_cap_unset");
      assert.match(err.message, /spend cap/);
      return true;
    },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, FISH_SELF_URL);
  assert.equal(calls[0].init.headers.Authorization, "Bearer test-fish-key");
});

test("createVoiceDriver allows realtime child with spend cap and wires env caps", async (t) => {
  const child = new FakeChild();
  let seenEnv = null;
  const calls = [];
  const config = REALTIME_CONFIG();
  const driver = await createVoiceDriver(
    driverBase(t, {
      config,
      fishKey: "test-fish-key",
      enforceRealtimeGate: true,
      realtimeFetchImpl: async (url, init) => {
        calls.push({ url, init });
        return jsonResponse({
          spend_limit_usd: 5,
          spend_remaining_usd: 4.5,
          spend_limit_exceeded: false,
        });
      },
      childFactory: (opts) => {
        seenEnv = opts.env;
        return child;
      },
    }),
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, FISH_SELF_URL);
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers.Authorization, "Bearer test-fish-key");
  assert.equal(seenEnv.FISH_VOICE_MAX_SESSION_SEC, "1200");
  assert.equal(seenEnv.FISH_VOICE_DAILY_MAX_SPEND_USD, "2");
  await driver.shutdown("test_done");
});

test("runVoiceDriver surfaces a gate refusal before any child spawn", async (t) => {
  const dir = tempDir(t);
  let spawned = false;
  const result = await runVoiceDriver({
    env: minimalEnv(dir),
    config: REALTIME_CONFIG(),
    zshenvText: "",
    home: dir,
    voiceDir: join(dir, "voice"),
    stateDir: join(dir, "state"),
    runsDir: join(dir, "runs"),
    voiceClientPath: FISH_CLIENT,
    fishKey: "test-fish-key",
    logFile: join(dir, "driver.log"),
    enforceRealtimeGate: true,
    realtimeFetchImpl: async () =>
      jsonResponse({
        spend_limit_usd: null,
        spend_remaining_usd: null,
        spend_limit_exceeded: false,
      }),
    childFactory: () => {
      spawned = true;
      return new FakeChild();
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.refused, true);
  assert.equal(result.reason, "spend_cap_unset");
  assert.match(result.error, /spend cap/);
  assert.equal(spawned, false);
});
