import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_SAFETY_WORDS,
  applyEnvOverrides,
  braidRoot,
  compileSafety,
  defaultConfig,
  defaultConfigPath,
  loadConfig,
  resolveConfigPath,
  validateConfig,
} from "../config.mjs";

const EXAMPLE_PATH = fileURLToPath(
  new URL("../config.example.json", import.meta.url),
);

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "jev-controller-config-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("defaults carry the thresholds, caps, provider order and Cyrillic safety words", () => {
  const config = defaultConfig();
  assert.equal(config.thresholds.stopAt, 0.8);
  assert.equal(config.thresholds.rePerceiveAt, 0.4);
  assert.equal(config.thresholds.confirmBelow, 0.35);
  assert.equal(config.thresholds.escalateSafeBelow, 0.55);
  assert.equal(config.thresholds.minActionProb, 0.25);
  assert.equal(config.thresholds.disagreementLimit, 3);
  assert.equal(config.thresholds.rePerceiveLimit, 5);
  assert.deepEqual(config.loop, { maxSteps: 40, maxConsecutiveRefusals: 4 });
  assert.deepEqual(config.tools, {
    runShell: { enabled: true, timeoutMs: 15000, maxOutputBytes: 8192 },
  });
  assert.deepEqual(config.voice, {
    clientPath: null,
    idleDisconnectMs: 45000,
    speakerMinDurationSec: 0.8,
  });
  assert.equal(config.caps.maxElements, 120);
  assert.equal(config.caps.maxLabelChars, 200);
  assert.equal(config.caps.maxValueChars, 200);
  assert.deepEqual(
    config.providers.map((p) => p.id),
    ["agent-zero", "venice"],
  );
  assert.equal(config.providers[0].baseUrl, "https://llm.agent-zero.ai/v1");
  assert.equal(config.providers[0].model, "jev-latest");
  assert.equal(config.providers[0].keyEnv, "AGENT_ZERO_API_KEY_P0");
  assert.deepEqual(config.providers[0].keyEnvs, [
    "AGENT_ZERO_API_KEY_P0",
    "TYPESAFE_API_KEY",
  ]);
  assert.equal(config.providers[0].timeoutMs, 12000);
  assert.equal(config.providers[1].baseUrl, "https://api.venice.ai/api/v1");
  assert.equal(config.providers[1].keyEnv, "VENICE_API_KEY");
  assert.deepEqual(config.providers[1].keyEnvs, [
    "VENICE_API_KEY",
    "VENICE_API_KEY_P0",
    "VENICE_API_KEY_P1",
  ]);
  assert.equal(config.providers[1].timeoutMs, 12000);
  assert.equal(config.timeouts.interactiveMs, 12000);
  assert.equal(config.timeouts.shadowMs, 20000);
  assert.deepEqual(config.ocr, {
    languages: ["ru-RU", "en-US"],
    mode: "accurate",
    persistent: false,
  });
  assert.deepEqual(config.harness.stageDefaults, {
    stateBuildMs: 8,
    decisionMs: 80,
    actionMs: 6,
  });
  for (const word of [
    "Удалить",
    "Отправить",
    "Оплатить",
    "Установить",
    "Стереть",
  ]) {
    assert.ok(DEFAULT_SAFETY_WORDS.includes(word), `missing ${word}`);
  }
  for (const word of [
    "send",
    "delete",
    "pay",
    "install",
    "password",
    "permission",
  ]) {
    assert.ok(DEFAULT_SAFETY_WORDS.includes(word), `missing ${word}`);
  }
});

test("config.example.json validates cleanly and equals the defaults", () => {
  const example = JSON.parse(readFileSync(EXAMPLE_PATH, "utf8"));
  const { config, warnings } = validateConfig(example);
  assert.deepEqual(warnings, []);
  assert.deepEqual(config, defaultConfig());
});

test("loadConfig uses the BRAID_HOME config path and returns defaults when absent", () => {
  withTempDir((root) => {
    const env = { BRAID_HOME: root };
    assert.equal(
      defaultConfigPath({ env }),
      join(root, "controller", "config.json"),
    );
    const loaded = loadConfig({ env });
    assert.equal(loaded.exists, false);
    assert.equal(loaded.warnings.length, 0);
    assert.deepEqual(loaded.config, defaultConfig());
    assert.equal(loaded.path, join(root, "controller", "config.json"));
    assert.equal(braidRoot({ env }), root);
    assert.equal(braidRoot({ env: { BRAID_HOME: "relative/path" } }), null);
    assert.equal(defaultConfigPath({ env: { BRAID_HOME: "relative" } }), null);
  });
});

test("a user config keyEnvs override is kept and keyEnv follows its first name", () => {
  const kept = validateConfig({
    providers: [
      {
        id: "venice",
        baseUrl: "https://api.venice.ai/api/v1",
        model: "jev-latest",
        keyEnv: "VENICE_API_KEY",
        keyEnvs: ["VENICE_API_KEY_P0", "VENICE_API_KEY_P1"],
      },
    ],
  });
  assert.deepEqual(kept.config.providers[0].keyEnvs, [
    "VENICE_API_KEY_P0",
    "VENICE_API_KEY_P1",
  ]);
  assert.equal(kept.config.providers[0].keyEnv, "VENICE_API_KEY_P0");
});

test("file values merge over defaults, unknown keys warn, and unknown keys are stripped", () => {
  withTempDir((root) => {
    mkdirSync(join(root, "controller"), { recursive: true });
    const file = join(root, "controller", "config.json");
    writeFileSync(
      file,
      JSON.stringify({
        thresholds: { stopAt: 0.9, mystery: 1 },
        ocr: { mode: "fast" },
        extraTop: true,
        providers: [
          {
            id: "agent-zero",
            baseUrl: "https://llm.agent-zero.ai/v1",
            model: "jev-1-16-0",
            keyEnv: "AGENT_ZERO_API_KEY_P0",
            timeoutMs: 700,
            stray: 1,
          },
        ],
      }),
    );
    const loaded = loadConfig({ env: { BRAID_HOME: root } });
    assert.equal(loaded.exists, true);
    assert.equal(loaded.config.thresholds.stopAt, 0.9);
    assert.equal(loaded.config.thresholds.confirmBelow, 0.35);
    assert.equal(loaded.config.ocr.mode, "fast");
    assert.deepEqual(loaded.config.ocr.languages, ["ru-RU", "en-US"]);
    assert.equal(loaded.config.providers.length, 1);
    assert.equal(loaded.config.providers[0].model, "jev-1-16-0");
    assert.equal("stray" in loaded.config.providers[0], false);
    assert.equal("extraTop" in loaded.config, false);
    assert.equal("mystery" in loaded.config.thresholds, false);
    const warnings = loaded.warnings.join("\n");
    assert.match(warnings, /unknown config key "thresholds\.mystery"/);
    assert.match(warnings, /unknown config key "extraTop"/);
    assert.match(warnings, /unknown config key "providers\[0\]\.stray"/);
  });
});

test("wrong types and out-of-range values fail with the key path", () => {
  assert.throws(
    () => validateConfig({ thresholds: { stopAt: "high" } }),
    /thresholds\.stopAt/,
  );
  assert.throws(
    () => validateConfig({ thresholds: { minActionProb: 1.5 } }),
    /thresholds\.minActionProb/,
  );
  assert.throws(
    () => validateConfig({ thresholds: { disagreementLimit: 1.5 } }),
    /thresholds\.disagreementLimit/,
  );
  assert.throws(
    () => validateConfig({ safety: { forbiddenLabelWords: "delete" } }),
    /safety\.forbiddenLabelWords/,
  );
  assert.throws(
    () => validateConfig({ safety: { forbiddenTextPatterns: ["("] } }),
    /safety\.forbiddenTextPatterns\[0\]/,
  );
  assert.throws(
    () => validateConfig({ caps: { maxElements: 0 } }),
    /caps\.maxElements/,
  );
  assert.throws(() => validateConfig({ providers: [] }), /providers/);
  assert.throws(
    () =>
      validateConfig({
        providers: [
          {
            id: "agent-zero",
            baseUrl: "ftp://example.test/v1",
            model: "jev-latest",
            keyEnv: "AGENT_ZERO_API_KEY_P0",
          },
        ],
      }),
    /providers\[0\]\.baseUrl/,
  );
  assert.throws(
    () =>
      validateConfig({
        providers: [
          {
            id: "agent-zero",
            baseUrl: "https://a.test/v1",
            model: "jev-latest",
            keyEnv: "AGENT_ZERO_API_KEY_P0",
          },
          {
            id: "agent-zero",
            baseUrl: "https://b.test/v1",
            model: "jev-latest",
            keyEnv: "OTHER_KEY",
          },
        ],
      }),
    /providers\[1\]\.id/,
  );
  assert.throws(() => validateConfig({ ocr: { mode: "turbo" } }), /ocr\.mode/);
  assert.throws(
    () => validateConfig({ timeouts: { interactiveMs: 0 } }),
    /timeouts\.interactiveMs/,
  );
  assert.throws(() => validateConfig({ provider: "missing" }), /provider/);
});

test("provider keyEnvs lists validate, stay normalized and keep keyEnv as the first name", () => {
  const { config, warnings } = validateConfig({
    providers: [
      {
        id: "custom",
        baseUrl: "https://custom.test/v1",
        model: "m",
        keyEnv: "OLD_KEY",
        keyEnvs: ["CUSTOM_KEY_P0", "CUSTOM_KEY_P1"],
        timeoutMs: 5000,
      },
    ],
  });
  assert.deepEqual(warnings, []);
  assert.deepEqual(config.providers[0].keyEnvs, [
    "CUSTOM_KEY_P0",
    "CUSTOM_KEY_P1",
  ]);
  assert.equal(config.providers[0].keyEnv, "CUSTOM_KEY_P0");
  assert.equal(config.providers[0].timeoutMs, 5000);

  const derived = validateConfig({
    providers: [
      {
        id: "only-list",
        baseUrl: "https://only.test/v1",
        model: "m",
        keyEnvs: ["ONLY_A", "ONLY_B"],
      },
    ],
  });
  assert.equal(derived.config.providers[0].keyEnv, "ONLY_A");
  assert.deepEqual(derived.config.providers[0].keyEnvs, ["ONLY_A", "ONLY_B"]);

  for (const bad of ["VENICE_API_KEY", [], ["OK", ""], [1]]) {
    assert.throws(
      () =>
        validateConfig({
          providers: [
            {
              id: "p",
              baseUrl: "https://p.test/v1",
              model: "m",
              keyEnv: "K",
              keyEnvs: bad,
            },
          ],
        }),
      /providers\[0\]\.keyEnvs/,
    );
  }

  const warned = validateConfig({
    providers: [
      {
        id: "p",
        baseUrl: "https://p.test/v1",
        model: "m",
        keyEnv: "K",
        stray: 1,
      },
    ],
  });
  assert.match(warned.warnings.join("\n"), /providers\[0\]\.stray/);
});

test("env overrides apply to thresholds, timeouts, OCR and provider pin", () => {
  const base = defaultConfig();
  const out = applyEnvOverrides(base, {
    env: {
      JEV_CONTROLLER_STOP_AT: "0.9",
      JEV_CONTROLLER_MIN_ACTION_PROB: "0.7",
      JEV_CONTROLLER_DISAGREEMENT_LIMIT: "5",
      JEV_CONTROLLER_INTERACTIVE_TIMEOUT_MS: "450",
      JEV_CONTROLLER_SHADOW_TIMEOUT_MS: "9000",
      JEV_CONTROLLER_OCR_MODE: "fast",
      JEV_CONTROLLER_OCR_LANGUAGES: "en-US, de-DE",
      JEV_CONTROLLER_PROVIDER: "venice",
    },
  });
  assert.equal(out.thresholds.stopAt, 0.9);
  assert.equal(out.thresholds.minActionProb, 0.7);
  assert.equal(out.thresholds.disagreementLimit, 5);
  assert.equal(out.timeouts.interactiveMs, 450);
  assert.equal(out.timeouts.shadowMs, 9000);
  assert.equal(out.ocr.mode, "fast");
  assert.deepEqual(out.ocr.languages, ["en-US", "de-DE"]);
  assert.equal(out.provider, "venice");
  assert.equal(base.thresholds.stopAt, 0.8);
  assert.throws(
    () => applyEnvOverrides(base, { env: { JEV_CONTROLLER_STOP_AT: "nope" } }),
    /JEV_CONTROLLER_STOP_AT/,
  );
  assert.throws(
    () =>
      applyEnvOverrides(base, { env: { JEV_CONTROLLER_PROVIDER: "ghost" } }),
    /JEV_CONTROLLER_PROVIDER/,
  );
  assert.throws(
    () =>
      applyEnvOverrides(base, { env: { JEV_CONTROLLER_OCR_MODE: "turbo" } }),
    /JEV_CONTROLLER_OCR_MODE/,
  );
});

test("daemon and events blocks validate types, loopback only, ranges and example defaults", () => {
  const defaults = defaultConfig();
  assert.deepEqual(defaults.daemon, {
    enabled: false,
    host: "127.0.0.1",
    port: 8792,
    tokenFile: null,
  });
  assert.deepEqual(defaults.events, {
    ring: 2000,
    maxBytes: 4194304,
    clientQueue: 256,
    heartbeatMs: 15000,
  });

  const accepted = validateConfig({
    daemon: {
      enabled: true,
      host: "::1",
      port: 0,
      tokenFile: "/tmp/custom.token",
    },
    events: { ring: 50, maxBytes: 2048, clientQueue: 4, heartbeatMs: 250 },
  });
  assert.deepEqual(accepted.warnings, []);
  assert.equal(accepted.config.daemon.host, "::1");
  assert.equal(accepted.config.daemon.port, 0);
  assert.equal(accepted.config.daemon.tokenFile, "/tmp/custom.token");
  assert.equal(accepted.config.events.ring, 50);
  assert.equal(accepted.config.events.heartbeatMs, 250);

  const nullToken = validateConfig({ daemon: { tokenFile: null } });
  assert.equal(nullToken.config.daemon.tokenFile, null);

  for (const badHost of ["0.0.0.0", "localhost", "192.168.1.10", "::"]) {
    assert.throws(
      () => validateConfig({ daemon: { host: badHost } }),
      /daemon\.host/,
      badHost,
    );
  }
  assert.throws(
    () => validateConfig({ daemon: { enabled: "yes" } }),
    /daemon\.enabled/,
  );
  assert.throws(
    () => validateConfig({ daemon: { port: 70000 } }),
    /daemon\.port/,
  );
  assert.throws(() => validateConfig({ daemon: { port: -1 } }), /daemon\.port/);
  assert.throws(
    () => validateConfig({ daemon: { port: 1.5 } }),
    /daemon\.port/,
  );
  assert.throws(
    () => validateConfig({ daemon: { tokenFile: "" } }),
    /daemon\.tokenFile/,
  );
  assert.throws(
    () => validateConfig({ daemon: { tokenFile: 5 } }),
    /daemon\.tokenFile/,
  );
  for (const [field, value] of [
    ["ring", 0],
    ["maxBytes", -1],
    ["clientQueue", 0],
    ["heartbeatMs", 1.5],
  ]) {
    assert.throws(
      () => validateConfig({ events: { [field]: value } }),
      new RegExp(`events\\.${field}`),
      `${field}=${value}`,
    );
  }
  const warned = validateConfig({
    daemon: { mystery: true },
    events: { mystery: 1 },
  });
  assert.match(warned.warnings.join("\n"), /daemon\.mystery/);
  assert.match(warned.warnings.join("\n"), /events\.mystery/);
});

test("daemon and events env overrides apply with the JEV_CONTROLLER prefix", () => {
  const base = defaultConfig();
  const out = applyEnvOverrides(base, {
    env: {
      JEV_CONTROLLER_DAEMON_ENABLED: "true",
      JEV_CONTROLLER_DAEMON_HOST: "127.0.0.1",
      JEV_CONTROLLER_DAEMON_PORT: "0",
      JEV_CONTROLLER_DAEMON_TOKEN_FILE: "/tmp/token",
      JEV_CONTROLLER_EVENTS_RING: "10",
      JEV_CONTROLLER_EVENTS_MAX_BYTES: "4096",
      JEV_CONTROLLER_EVENTS_CLIENT_QUEUE: "8",
      JEV_CONTROLLER_EVENTS_HEARTBEAT_MS: "200",
    },
  });
  assert.equal(out.daemon.enabled, true);
  assert.equal(out.daemon.host, "127.0.0.1");
  assert.equal(out.daemon.port, 0);
  assert.equal(out.daemon.tokenFile, "/tmp/token");
  assert.equal(out.events.ring, 10);
  assert.equal(out.events.maxBytes, 4096);
  assert.equal(out.events.clientQueue, 8);
  assert.equal(out.events.heartbeatMs, 200);
  assert.equal(base.daemon.enabled, false);

  const disabled = applyEnvOverrides(base, {
    env: { JEV_CONTROLLER_DAEMON_ENABLED: "0" },
  });
  assert.equal(disabled.daemon.enabled, false);
  assert.throws(
    () =>
      applyEnvOverrides(base, {
        env: { JEV_CONTROLLER_DAEMON_HOST: "0.0.0.0" },
      }),
    /JEV_CONTROLLER_DAEMON_HOST/,
  );
  assert.throws(
    () =>
      applyEnvOverrides(base, {
        env: { JEV_CONTROLLER_DAEMON_ENABLED: "maybe" },
      }),
    /JEV_CONTROLLER_DAEMON_ENABLED/,
  );
  assert.throws(
    () =>
      applyEnvOverrides(base, {
        env: { JEV_CONTROLLER_DAEMON_PORT: "99999" },
      }),
    /JEV_CONTROLLER_DAEMON_PORT/,
  );
});

test("explicit config paths fail clearly when missing or unparsable", () => {
  withTempDir((root) => {
    assert.throws(
      () => loadConfig({ env: {}, configPath: join(root, "missing.json") }),
      /file not found/,
    );
    const bad = join(root, "bad.json");
    writeFileSync(bad, "{not json");
    assert.throws(
      () => loadConfig({ env: {}, configPath: bad }),
      /not valid JSON/,
    );
    const envFile = join(root, "env.json");
    writeFileSync(envFile, JSON.stringify({ thresholds: { stopAt: 0.85 } }));
    const loaded = loadConfig({ env: { JEV_CONTROLLER_CONFIG: envFile } });
    assert.equal(loaded.config.thresholds.stopAt, 0.85);
    assert.equal(
      resolveConfigPath({ env: { JEV_CONTROLLER_CONFIG: envFile } }),
      envFile,
    );
  });
});

test("legacy games config key is stripped silently without throwing or warning", () => {
  const validated = validateConfig({
    games: { dir: "/old/dosbox", maxSteps: 120 },
    thresholds: { stopAt: 0.85 },
  });
  assert.deepEqual(validated.warnings, []);
  assert.equal("games" in validated.config, false);
  assert.equal(validated.config.thresholds.stopAt, 0.85);

  withTempDir((root) => {
    mkdirSync(join(root, "controller"), { recursive: true });
    writeFileSync(
      join(root, "controller", "config.json"),
      JSON.stringify({
        games: { dir: "~/projects/dosbox", cycles: 3000 },
        loop: { maxSteps: 12 },
      }),
    );
    const loaded = loadConfig({ env: { BRAID_HOME: root } });
    assert.equal(loaded.exists, true);
    assert.deepEqual(loaded.warnings, []);
    assert.equal(loaded.config.loop.maxSteps, 12);
    assert.equal("games" in loaded.config, false);
    assert.deepEqual(loaded.config.loop, {
      maxSteps: 12,
      maxConsecutiveRefusals: 4,
    });
  });
});

test("tools.runShell and voice blocks validate types, ranges and unknown keys", () => {
  const accepted = validateConfig({
    tools: {
      runShell: { enabled: false, timeoutMs: 20000, maxOutputBytes: 4096 },
    },
    voice: {
      clientPath: "/opt/local-voice.mjs",
      idleDisconnectMs: 0,
      speakerMinDurationSec: 1.5,
    },
  });
  assert.deepEqual(accepted.warnings, []);
  assert.deepEqual(accepted.config.tools.runShell, {
    enabled: false,
    timeoutMs: 20000,
    maxOutputBytes: 4096,
  });
  assert.deepEqual(accepted.config.voice, {
    clientPath: "/opt/local-voice.mjs",
    idleDisconnectMs: 0,
    speakerMinDurationSec: 1.5,
  });
  assert.equal(
    validateConfig({ voice: { clientPath: null } }).config.voice.clientPath,
    null,
  );

  assert.throws(
    () => validateConfig({ tools: { runShell: { enabled: "yes" } } }),
    /tools\.runShell\.enabled/,
  );
  assert.throws(
    () => validateConfig({ tools: { runShell: { timeoutMs: 500 } } }),
    /tools\.runShell\.timeoutMs/,
  );
  assert.throws(
    () => validateConfig({ tools: { runShell: { timeoutMs: 120001 } } }),
    /tools\.runShell\.timeoutMs/,
  );
  assert.throws(
    () => validateConfig({ tools: { runShell: { maxOutputBytes: 512 } } }),
    /tools\.runShell\.maxOutputBytes/,
  );
  assert.throws(
    () => validateConfig({ tools: { runShell: { maxOutputBytes: 70000 } } }),
    /tools\.runShell\.maxOutputBytes/,
  );
  assert.throws(
    () => validateConfig({ tools: { runShell: "on" } }),
    /tools\.runShell/,
  );
  assert.throws(
    () => validateConfig({ voice: { clientPath: "" } }),
    /voice\.clientPath/,
  );
  assert.throws(
    () => validateConfig({ voice: { clientPath: 5 } }),
    /voice\.clientPath/,
  );
  assert.throws(
    () => validateConfig({ voice: { idleDisconnectMs: -1 } }),
    /voice\.idleDisconnectMs/,
  );
  assert.throws(
    () => validateConfig({ voice: { idleDisconnectMs: 600001 } }),
    /voice\.idleDisconnectMs/,
  );
  assert.throws(
    () => validateConfig({ voice: { speakerMinDurationSec: 0.05 } }),
    /voice\.speakerMinDurationSec/,
  );
  assert.throws(
    () => validateConfig({ voice: { speakerMinDurationSec: 11 } }),
    /voice\.speakerMinDurationSec/,
  );
  const warned = validateConfig({
    tools: { runShell: { mystery: 1 }, extra: true },
    voice: { mystery: 2 },
  });
  const warnings = warned.warnings.join("\n");
  assert.match(warnings, /tools\.runShell\.mystery/);
  assert.match(warnings, /tools\.extra/);
  assert.match(warnings, /voice\.mystery/);
  assert.equal("mystery" in warned.config.tools.runShell, false);
  assert.equal("mystery" in warned.config.voice, false);
});

test("compiled safety patterns match English and Cyrillic destructive words", () => {
  const safety = compileSafety(defaultConfig().safety);
  for (const label of [
    "Send",
    "Delete all files",
    "Move to Trash",
    "Pay now",
    "Удалить",
    "Удалить файл",
    "Отправить",
    "Отправить сообщение",
    "Оплатить заказ",
    "Установить приложение",
    "Стереть данные",
    "удалить",
  ]) {
    assert.equal(
      safety.forbiddenLabelPattern.test(label),
      true,
      `expected forbidden: ${label}`,
    );
  }
  for (const label of [
    "Settings",
    "Настройки",
    "Dark mode",
    "Сохранить",
    "Close",
  ]) {
    assert.equal(
      safety.forbiddenLabelPattern.test(label),
      false,
      `expected allowed: ${label}`,
    );
  }
  for (const text of ["sudo rm -rf /", "rm -rf ./tmp", "password: hunter2"]) {
    assert.equal(safety.forbiddenTextPattern.test(text), true, text);
  }
  assert.equal(safety.forbiddenTextPattern.test("hello world"), false);
});

test("config file under BRAID_HOME is read through loadConfig", () => {
  withTempDir((root) => {
    mkdirSync(join(root, "controller"), { recursive: true });
    writeFileSync(
      join(root, "controller", "config.json"),
      JSON.stringify({ thresholds: { confirmBelow: 0.65 } }),
    );
    const loaded = loadConfig({ env: { BRAID_HOME: root } });
    assert.equal(loaded.exists, true);
    assert.equal(loaded.config.thresholds.confirmBelow, 0.65);
    assert.equal(loaded.config.thresholds.stopAt, 0.8);
  });
});

test("stringHelper and live safety defaults are present and partial overrides merge", () => {
  const config = defaultConfig();
  assert.deepEqual(config.stringHelper, {
    enabled: true,
    baseUrl: "https://llm.agent-zero.ai/v1",
    model: "deepseek-v4-1-flash-1214",
    fallbackModels: ["mistral-5-flash"],
    keyEnvs: ["AGENT_ZERO_API_KEY_P0"],
    maxTokens: 240,
    timeoutMs: 12000,
    temperature: 0,
  });
  assert.equal(config.live.userTakeover, true);
  assert.equal(config.live.userTakeoverPx, 15);
  assert.equal(config.live.escStop, true);

  const merged = validateConfig({
    stringHelper: { model: "custom-vl", maxTokens: 300 },
  });
  assert.deepEqual(merged.warnings, []);
  assert.equal(merged.config.stringHelper.model, "custom-vl");
  assert.equal(merged.config.stringHelper.maxTokens, 300);
  assert.equal(merged.config.stringHelper.enabled, true);
  assert.deepEqual(merged.config.stringHelper.fallbackModels, [
    "mistral-5-flash",
  ]);
  assert.deepEqual(merged.config.stringHelper.keyEnvs, [
    "AGENT_ZERO_API_KEY_P0",
  ]);

  const liveToggled = validateConfig({
    live: { userTakeover: false, userTakeoverPx: 24, escStop: false },
  });
  assert.deepEqual(liveToggled.warnings, []);
  assert.equal(liveToggled.config.live.userTakeover, false);
  assert.equal(liveToggled.config.live.userTakeoverPx, 24);
  assert.equal(liveToggled.config.live.escStop, false);

  const example = JSON.parse(readFileSync(EXAMPLE_PATH, "utf8"));
  const loaded = loadConfig({
    env: { BRAID_HOME: "/nonexistent-braid-home" },
    configPath: EXAMPLE_PATH,
  });
  assert.equal(loaded.exists, true);
  assert.deepEqual(loaded.warnings, []);
  assert.deepEqual(loaded.config, example);
});

test("stringHelper and live safety validation rejects wrong types and warn on unknown keys", () => {
  assert.throws(
    () => validateConfig({ stringHelper: { maxTokens: 0 } }),
    /stringHelper\.maxTokens/,
  );
  assert.throws(
    () => validateConfig({ stringHelper: { maxTokens: 1.5 } }),
    /stringHelper\.maxTokens/,
  );
  assert.throws(
    () => validateConfig({ stringHelper: { timeoutMs: -5 } }),
    /stringHelper\.timeoutMs/,
  );
  assert.throws(
    () => validateConfig({ stringHelper: { model: "" } }),
    /stringHelper\.model/,
  );
  assert.throws(
    () => validateConfig({ stringHelper: { baseUrl: "ftp://example.test" } }),
    /stringHelper\.baseUrl/,
  );
  assert.throws(
    () => validateConfig({ stringHelper: { fallbackModels: [] } }),
    /stringHelper\.fallbackModels/,
  );
  assert.throws(
    () => validateConfig({ stringHelper: { keyEnvs: [""] } }),
    /stringHelper\.keyEnvs\[0\]/,
  );
  assert.throws(
    () => validateConfig({ stringHelper: { enabled: "yes" } }),
    /stringHelper\.enabled/,
  );
  assert.throws(
    () => validateConfig({ stringHelper: { temperature: 3 } }),
    /stringHelper\.temperature/,
  );
  assert.throws(
    () => validateConfig({ live: { userTakeover: "yes" } }),
    /live\.userTakeover/,
  );
  assert.throws(
    () => validateConfig({ live: { escStop: 1 } }),
    /live\.escStop/,
  );
  assert.throws(
    () => validateConfig({ live: { userTakeoverPx: 201 } }),
    /live\.userTakeoverPx/,
  );
  assert.throws(
    () => validateConfig({ live: { userTakeoverPx: -1 } }),
    /live\.userTakeoverPx/,
  );

  const warned = validateConfig({
    stringHelper: { mystery: true },
    live: { mystery: true },
  });
  const warnings = warned.warnings.join("\n");
  assert.match(warnings, /stringHelper\.mystery/);
  assert.match(warnings, /live\.mystery/);
  assert.equal("mystery" in warned.config.stringHelper, false);
  assert.equal("mystery" in warned.config.live, false);
});
