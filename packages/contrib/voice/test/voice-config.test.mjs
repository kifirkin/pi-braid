// Runtime config precedence: environment over config.json over the module
// defaults. The client starts with an empty directory, reads the voice_config
// line, and a malformed or unknown-key file logs voice_config_invalid and
// falls back to defaults. Validation is per key, so one invalid value is
// logged and ignored while the other keys of the file still apply. No live
// call or audio device is touched.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { loadAddresseeConfig } from "../addressee.mjs";
import { loadVoiceConfig } from "../config.mjs";

const VOICE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLIENT = join(VOICE_DIR, "fish-realtime-voice.mjs");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function emptyEnv(extra = {}) {
  const env = { ...process.env };
  for (const name of [
    "FISH_VOICE_ADDRESSEE",
    "FISH_VOICE_ADDRESSEE_ARM",
    "FISH_VOICE_ADDRESSEE_CUES",
    "FISH_VOICE_CALIBRATION",
    "FISH_VOICE_LANGUAGE",
    "FISH_VOICE_SPK_THRESHOLD",
    "FISH_VOICE_SPK_MARGIN",
  ])
    delete env[name];
  return { ...env, ...extra };
}

function readLog(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function logRecords(file) {
  return readLog(file)
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const match = /^\S+ (\S+)(?: (.*))?$/.exec(line);
      if (!match) return null;
      let data = null;
      try {
        data = match[2] ? JSON.parse(match[2]) : null;
      } catch {
        data = match[2];
      }
      return { kind: match[1], data };
    })
    .filter(Boolean);
}

async function startClient(dir, extraEnv = {}) {
  const logFile = join(dir, "fish-voice.log");
  const child = spawn(process.execPath, [CLIENT], {
    env: emptyEnv({
      FISH_VOICE_DIR: dir,
      FISH_VOICE_URL: "ws://127.0.0.1:1/v1/realtime?model=realtime-1-mini",
      FISH_VOICE_NO_AUDIO: "1",
      FISH_VOICE_UI: "off",
      FISH_VOICE_UI_PORT: "0",
      FISH_API_KEY: "test-key",
      FISH_VOICE_LOG: logFile,
      FISH_VOICE_TRANSCRIPT: join(dir, "transcript.jsonl"),
      ...extraEnv,
    }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d.toString()));
  const exited = new Promise((resolve) => child.once("exit", resolve));
  async function waitForKind(kind, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (logRecords(logFile).some((row) => row.kind === kind)) return;
      await sleep(20);
    }
    throw new Error(
      `timeout waiting for ${kind}\nstderr: ${stderr}\nlog:\n${readLog(logFile)}`,
    );
  }
  async function stop() {
    try {
      child.stdin.write(JSON.stringify({ type: "stop" }) + "\n");
    } catch {
      /* already closed */
    }
    const code = await Promise.race([
      exited,
      sleep(3000).then(() => "timeout"),
    ]);
    if (code === "timeout") child.kill("SIGKILL");
    return code;
  }
  return { child, logFile, waitForKind, stop, stderr: () => stderr };
}

test("config precedence: environment wins over the file, the file over the defaults", () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-config-pure-"));
  try {
    const missing = loadVoiceConfig({ dir, env: {} });
    assert.deepEqual(missing.values, {
      addressee: "off",
      addresseeArm: "jev",
      calibration: false,
      addresseeCues: [],
      language: "auto",
      speakerCosineThreshold: 0.4,
      speakerMarginThreshold: 0.08,
    });
    assert.deepEqual(missing.sources, {
      addressee: "default",
      addresseeArm: "default",
      calibration: "default",
      addresseeCues: "default",
      language: "default",
      speakerCosineThreshold: "default",
      speakerMarginThreshold: "default",
    });
    assert.deepEqual(missing.invalid, []);
    assert.equal(missing.present, false);

    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        addressee: "shadow",
        addresseeArm: "rule",
        calibration: true,
        addresseeCues: ["Bridget", " Бри ", "бэтти", ""],
        language: "RU",
      }),
    );
    const fromFile = loadVoiceConfig({
      dir,
      env: { FISH_VOICE_ADDRESSEE: "on" },
    });
    assert.equal(fromFile.values.addressee, "on");
    assert.equal(fromFile.values.addresseeArm, "rule");
    assert.equal(fromFile.values.calibration, true);
    assert.deepEqual(fromFile.sources, {
      addressee: "env",
      addresseeArm: "file",
      calibration: "file",
      addresseeCues: "file",
      language: "file",
      speakerCosineThreshold: "default",
      speakerMarginThreshold: "default",
    });
    assert.deepEqual(fromFile.values.addresseeCues, [
      "bridget",
      "бри",
      "бэтти",
    ]);
    assert.equal(fromFile.env.FISH_VOICE_ADDRESSEE, "on");
    assert.equal(fromFile.env.FISH_VOICE_ADDRESSEE_ARM, "rule");
    assert.equal(fromFile.env.FISH_VOICE_CALIBRATION, "1");
    assert.equal(fromFile.env.FISH_VOICE_ADDRESSEE_CUES, "bridget,бри,бэтти");
    assert.equal(fromFile.values.language, "ru");
    assert.equal(fromFile.env.FISH_VOICE_LANGUAGE, "ru");
    const addressee = loadAddresseeConfig({
      env: fromFile.env,
      zshenvText: "",
    });
    assert.equal(addressee.mode, "on");
    assert.equal(addressee.arm, "rule");
    assert.deepEqual(addressee.cues, ["bridget", "бри", "бэтти"]);

    const overridden = loadVoiceConfig({
      dir,
      env: {
        FISH_VOICE_CALIBRATION: "0",
        FISH_VOICE_ADDRESSEE_CUES: "betty, беатрис",
      },
    });
    assert.equal(overridden.values.calibration, false);
    assert.equal(overridden.sources.calibration, "env");
    assert.equal(overridden.env.FISH_VOICE_CALIBRATION, "0");
    assert.deepEqual(overridden.values.addresseeCues, ["betty", "беатрис"]);
    assert.equal(overridden.sources.addresseeCues, "env");

    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ language: "klingon" }),
    );
    const badLanguage = loadVoiceConfig({ dir, env: {} });
    assert.deepEqual(badLanguage.invalid, [
      { reason: "invalid_value", key: "language" },
    ]);
    assert.equal(badLanguage.values.language, "auto");
    assert.equal(badLanguage.sources.language, "default");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one invalid file value is reported and ignored while the other keys still apply", () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-config-partial-"));
  try {
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        language: "klingon",
        addressee: "shadow",
        addresseeArm: "rule",
        calibration: true,
        addresseeCues: [" Бри "],
      }),
    );
    const partial = loadVoiceConfig({ dir, env: {} });
    assert.deepEqual(partial.invalid, [
      { reason: "invalid_value", key: "language" },
    ]);
    assert.deepEqual(partial.values, {
      addressee: "shadow",
      addresseeArm: "rule",
      calibration: true,
      addresseeCues: ["бри"],
      language: "auto",
      speakerCosineThreshold: 0.4,
      speakerMarginThreshold: 0.08,
    });
    assert.deepEqual(partial.sources, {
      addressee: "file",
      addresseeArm: "file",
      calibration: "file",
      addresseeCues: "file",
      language: "default",
      speakerCosineThreshold: "default",
      speakerMarginThreshold: "default",
    });
    const addressee = loadAddresseeConfig({
      env: partial.env,
      zshenvText: "",
    });
    assert.equal(addressee.mode, "shadow");
    assert.equal(addressee.arm, "rule");

    // An unknown key beside a valid one is the same: only the unknown key is
    // dropped.
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ addressee: "on", surprise: true }),
    );
    const unknown = loadVoiceConfig({ dir, env: {} });
    assert.deepEqual(unknown.invalid, [
      { reason: "unknown_key", key: "surprise" },
    ]);
    assert.equal(unknown.values.addressee, "on");
    assert.equal(unknown.sources.addressee, "file");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an invalid language or switch in the environment is reported and the file value stands", () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-config-env-"));
  try {
    const fromDefault = loadVoiceConfig({
      dir,
      env: { FISH_VOICE_LANGUAGE: "russian" },
    });
    assert.deepEqual(fromDefault.invalid, [
      { reason: "invalid_value", key: "language", source: "env" },
    ]);
    assert.equal(fromDefault.values.language, "auto");
    assert.equal(fromDefault.sources.language, "default");
    assert.equal(fromDefault.env.FISH_VOICE_LANGUAGE, "auto");

    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ language: "en", addressee: "shadow" }),
    );
    const fromFile = loadVoiceConfig({
      dir,
      env: { FISH_VOICE_LANGUAGE: "russian", FISH_VOICE_ADDRESSEE: "maybe" },
    });
    assert.deepEqual(fromFile.invalid, [
      { reason: "invalid_value", key: "addressee", source: "env" },
      { reason: "invalid_value", key: "language", source: "env" },
    ]);
    assert.equal(fromFile.values.language, "en");
    assert.equal(fromFile.sources.language, "file");
    assert.equal(fromFile.env.FISH_VOICE_LANGUAGE, "en");
    assert.equal(fromFile.values.addressee, "shadow");
    assert.equal(fromFile.sources.addressee, "file");
    assert.equal(fromFile.env.FISH_VOICE_ADDRESSEE, "shadow");

    const explicit = loadVoiceConfig({
      dir,
      env: { FISH_VOICE_LANGUAGE: " AUTO ", FISH_VOICE_ADDRESSEE: " On " },
    });
    assert.deepEqual(explicit.invalid, []);
    assert.equal(explicit.values.language, "auto");
    assert.equal(explicit.sources.language, "env");
    assert.equal(explicit.values.addressee, "on");
    assert.equal(explicit.sources.addressee, "env");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config malformed or unknown keys report invalid and fall back to defaults", () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-config-invalid-"));
  try {
    writeFileSync(join(dir, "config.json"), "{not json");
    const malformed = loadVoiceConfig({ dir, env: {} });
    assert.equal(malformed.present, true);
    assert.equal(malformed.invalid[0].reason, "malformed_json");
    assert.equal(malformed.values.addressee, "off");
    assert.equal(malformed.values.addresseeArm, "jev");
    assert.equal(malformed.values.calibration, false);

    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ addressee: "shadow", surprise: true }),
    );
    const unknown = loadVoiceConfig({ dir, env: {} });
    assert.deepEqual(unknown.invalid, [
      { reason: "unknown_key", key: "surprise" },
    ]);
    assert.equal(unknown.values.addressee, "shadow");
    assert.equal(unknown.sources.addressee, "file");

    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ addresseeArm: "neural" }),
    );
    const badValue = loadVoiceConfig({ dir, env: {} });
    assert.deepEqual(badValue.invalid, [
      { reason: "invalid_value", key: "addresseeArm" },
    ]);
    assert.equal(badValue.values.addresseeArm, "jev");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("speaker thresholds come from config.json and the environment, and invalid values fall back", () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-config-speaker-"));
  try {
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        speakerCosineThreshold: 0.55,
        speakerMarginThreshold: 0.12,
      }),
    );
    const fromFile = loadVoiceConfig({ dir, env: {} });
    assert.deepEqual(fromFile.invalid, []);
    assert.equal(fromFile.values.speakerCosineThreshold, 0.55);
    assert.equal(fromFile.values.speakerMarginThreshold, 0.12);
    assert.equal(fromFile.sources.speakerCosineThreshold, "file");
    assert.equal(fromFile.sources.speakerMarginThreshold, "file");
    assert.equal(fromFile.env.FISH_VOICE_SPK_THRESHOLD, "0.55");
    assert.equal(fromFile.env.FISH_VOICE_SPK_MARGIN, "0.12");

    const overridden = loadVoiceConfig({
      dir,
      env: { FISH_VOICE_SPK_THRESHOLD: "0.35", FISH_VOICE_SPK_MARGIN: "0.2" },
    });
    assert.equal(overridden.values.speakerCosineThreshold, 0.35);
    assert.equal(overridden.values.speakerMarginThreshold, 0.2);
    assert.equal(overridden.sources.speakerCosineThreshold, "env");
    assert.equal(overridden.sources.speakerMarginThreshold, "env");

    const badEnv = loadVoiceConfig({
      dir,
      env: {
        FISH_VOICE_SPK_THRESHOLD: "abc",
        FISH_VOICE_SPK_MARGIN: "-1",
      },
    });
    assert.deepEqual(badEnv.invalid, [
      {
        reason: "invalid_value",
        key: "speakerCosineThreshold",
        source: "env",
      },
      {
        reason: "invalid_value",
        key: "speakerMarginThreshold",
        source: "env",
      },
    ]);
    assert.equal(badEnv.values.speakerCosineThreshold, 0.55);
    assert.equal(badEnv.values.speakerMarginThreshold, 0.12);
    assert.equal(badEnv.sources.speakerCosineThreshold, "file");
    assert.equal(badEnv.sources.speakerMarginThreshold, "file");

    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        speakerCosineThreshold: "low",
        speakerMarginThreshold: 5,
      }),
    );
    const badFile = loadVoiceConfig({ dir, env: {} });
    assert.deepEqual(badFile.invalid, [
      { reason: "invalid_value", key: "speakerCosineThreshold" },
      { reason: "invalid_value", key: "speakerMarginThreshold" },
    ]);
    assert.equal(badFile.values.speakerCosineThreshold, 0.4);
    assert.equal(badFile.values.speakerMarginThreshold, 0.08);
    assert.equal(badFile.sources.speakerCosineThreshold, "default");
    assert.equal(badFile.sources.speakerMarginThreshold, "default");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("client with an empty directory keeps today's defaults in the voice_config line", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-config-default-"));
  const client = await startClient(dir);
  try {
    await client.waitForKind("voice_config");
    const records = logRecords(client.logFile);
    const config = records.find((row) => row.kind === "voice_config");
    assert.ok(config);
    assert.equal(config.data.addressee, "off");
    assert.equal(config.data.addresseeArm, "jev");
    assert.equal(config.data.calibration, false);
    assert.equal(config.data.speakerCosineThreshold, 0.4);
    assert.equal(config.data.speakerMarginThreshold, 0.08);
    assert.deepEqual(config.data.source, {
      addressee: "default",
      addresseeArm: "default",
      calibration: "default",
      addresseeCues: "default",
      language: "default",
      speakerCosineThreshold: "default",
      speakerMarginThreshold: "default",
    });
    assert.equal(config.data.file, null);
    const started = records.find((row) => row.kind === "started");
    assert.equal(started.data.addressee.mode, "off");
    assert.equal(started.data.addressee.arm, "jev");
    assert.equal(
      records.some((row) => row.kind === "voice_config_invalid"),
      false,
    );
  } finally {
    await client.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("client reads the file, an environment variable wins per key, and a malformed file is logged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-config-file-"));
  const badDir = join(dir, "bad");
  try {
    const dirFile = join(dir, "file");
    mkdirSync(dirFile, { recursive: true });
    writeFileSync(
      join(dirFile, "config.json"),
      JSON.stringify({
        addressee: "shadow",
        addresseeArm: "rule",
        calibration: true,
      }),
    );
    const fromFile = await startClient(dirFile, {
      FISH_VOICE_ADDRESSEE: "on",
    });
    try {
      await fromFile.waitForKind("voice_config");
      const config = logRecords(fromFile.logFile).find(
        (row) => row.kind === "voice_config",
      ).data;
      assert.equal(config.addressee, "on");
      assert.equal(config.addresseeArm, "rule");
      assert.equal(config.calibration, true);
      assert.deepEqual(config.source, {
        addressee: "env",
        addresseeArm: "file",
        calibration: "file",
        addresseeCues: "default",
        language: "default",
        speakerCosineThreshold: "default",
        speakerMarginThreshold: "default",
      });
      const started = logRecords(fromFile.logFile).find(
        (row) => row.kind === "started",
      ).data;
      assert.equal(started.addressee.mode, "on");
      assert.equal(started.addressee.arm, "rule");
    } finally {
      await fromFile.stop();
    }

    mkdirSync(badDir, { recursive: true });
    writeFileSync(
      join(badDir, "config.json"),
      JSON.stringify({ addressee: "shadow", mystery: 1 }),
    );
    // The jev arm needs a gateway key before shadow turns on; CI has no ~/.zshenv.
    const malformed = await startClient(badDir, {
      AGENT_ZERO_API_KEY_P0: "test-key",
    });
    try {
      await malformed.waitForKind("voice_config");
      const records = logRecords(malformed.logFile);
      const invalid = records.find(
        (row) => row.kind === "voice_config_invalid",
      );
      assert.ok(invalid);
      assert.equal(invalid.data.reason, "unknown_key");
      assert.equal(invalid.data.key, "mystery");
      const config = records.find((row) => row.kind === "voice_config").data;
      assert.equal(config.addressee, "shadow");
      assert.deepEqual(config.source, {
        addressee: "file",
        addresseeArm: "default",
        calibration: "default",
        addresseeCues: "default",
        language: "default",
        speakerCosineThreshold: "default",
        speakerMarginThreshold: "default",
      });
    } finally {
      await malformed.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("client logs an invalid environment language and ignores it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-config-env-language-"));
  const client = await startClient(dir, { FISH_VOICE_LANGUAGE: "russian" });
  try {
    await client.waitForKind("voice_config");
    const records = logRecords(client.logFile);
    const invalid = records.find((row) => row.kind === "voice_config_invalid");
    assert.ok(invalid, "the invalid environment value was logged");
    assert.equal(invalid.data.key, "language");
    assert.equal(invalid.data.reason, "invalid_value");
    assert.equal(invalid.data.source, "env");
    const config = records.find((row) => row.kind === "voice_config").data;
    assert.equal(config.language, "auto");
    assert.equal(config.source.language, "default");
  } finally {
    await client.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
