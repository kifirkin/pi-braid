// Runtime config precedence: environment over config.json over the module
// defaults. The client starts with an empty directory, reads the voice_config
// line, and a malformed or unknown-key file logs voice_config_invalid and
// falls back to defaults. No live call or audio device is touched.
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
    "FISH_VOICE_CALIBRATION",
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
    });
    assert.deepEqual(missing.sources, {
      addressee: "default",
      addresseeArm: "default",
      calibration: "default",
      addresseeCues: "default",
      language: "default",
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
    assert.equal(unknown.values.addressee, "off");
    assert.equal(unknown.sources.addressee, "default");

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
    assert.deepEqual(config.data.source, {
      addressee: "default",
      addresseeArm: "default",
      calibration: "default",
      addresseeCues: "default",
      language: "default",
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
    const malformed = await startClient(badDir);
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
      assert.equal(config.addressee, "off");
      assert.deepEqual(config.source, {
        addressee: "default",
        addresseeArm: "default",
        calibration: "default",
        addresseeCues: "default",
        language: "default",
      });
    } finally {
      await malformed.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
