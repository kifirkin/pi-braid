// Mic liveness, stall watchdog, idle session disconnect/wake and handshake
// failure guards for the Fish voice child. Uses executable fake mic scripts, a
// loopback mock WebSocket server and a loopback HTTP 402 responder; no external
// network, no microphone hardware, no paid sessions.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { test } from "node:test";

import {
  ensureMicCaptureBinary,
  micCaptureArgs,
  micCaptureBinaryPath,
} from "../mic-capture.mjs";

const require = createRequire(import.meta.url);
const { WebSocketServer } = require("ws");

const VOICE_SRC = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const CLIENT = join(VOICE_SRC, "fish-realtime-voice.mjs");
const MIC_SOURCE = join(VOICE_SRC, "mic-capture.swift");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, what, timeoutMs = 8000) {
  const started = Date.now();
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for ${what} after ${timeoutMs}ms`);
    }
    await sleep(50);
  }
}

function makeTemp(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const FAKE_MIC_SCRIPT = [
  "const started = Date.now();",
  "const schedule = JSON.parse(process.env.FAKE_MIC_SCHEDULE || '[]');",
  "let sampleIdx = 0;",
  "const frame = Buffer.alloc(960);",
  "function modeNow() {",
  "  if (process.env.FAKE_MIC_MODE !== 'phased') return process.env.FAKE_MIC_MODE || 'silence';",
  "  const elapsed = Date.now() - started;",
  "  let m = 'silence';",
  "  for (const step of schedule) { if (elapsed >= step.atMs) m = step.mode; }",
  "  return m;",
  "}",
  "if (process.env.FAKE_MIC_MODE === 'dead') {",
  "  setInterval(() => {}, 1000);",
  "} else {",
  "  setInterval(() => {",
  "    const mode = modeNow();",
  "    if (mode === 'dead') return;",
  "    if (mode === 'tone') {",
  "      for (let i = 0; i < 480; i++) {",
  "        const v = Math.round(Math.sin(2 * Math.PI * 300 * (sampleIdx + i) / 24000) * 12000);",
  "        frame.writeInt16LE(v, i * 2);",
  "      }",
  "      sampleIdx += 480;",
  "    } else {",
  "      frame.fill(0);",
  "    }",
  "    process.stdout.write(frame);",
  "  }, 20);",
  "}",
].join("\n");

async function startMockWs(t, { replyToTurn = false } = {}) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => wss.once("listening", resolve));
  const url = `ws://127.0.0.1:${wss.address().port}/v1/realtime`;
  const conns = [];

  wss.on("connection", (sock) => {
    const rec = {
      sock,
      appends: 0,
      appendsBeforeUpdated: 0,
      appendsAfterUpdated: 0,
      commits: 0,
      updatedSent: false,
      closed: null,
    };
    conns.push(rec);
    sock.on("message", (raw) => {
      const ev = JSON.parse(raw.toString());
      if (ev.type === "session.update") {
        sock.send(
          JSON.stringify({
            type: "session.created",
            session: { id: `s_${conns.length}` },
          }),
        );
        sock.send(
          JSON.stringify({
            type: "session.updated",
            session: {
              tools: [],
              fish: {},
              audio: { input: { turn_detection: null, transcription: {} } },
            },
          }),
        );
        rec.updatedSent = true;
      } else if (ev.type === "input_audio_buffer.append") {
        rec.appends += 1;
        if (rec.updatedSent) rec.appendsAfterUpdated += 1;
        else rec.appendsBeforeUpdated += 1;
      } else if (ev.type === "input_audio_buffer.commit") {
        rec.commits += 1;
        sock.send(
          JSON.stringify({
            type: "input_audio_buffer.committed",
            item_id: `item_${rec.commits}`,
          }),
        );
        if (replyToTurn) {
          sock.send(
            JSON.stringify({
              type: "conversation.item.input_audio_transcription.completed",
              item_id: `item_${rec.commits}`,
              transcript: "status",
            }),
          );
          sock.send(
            JSON.stringify({
              type: "response.created",
              response: { id: `r_${rec.commits}` },
            }),
          );
          sock.send(
            JSON.stringify({
              type: "response.done",
              response: { id: `r_${rec.commits}`, status: "completed" },
            }),
          );
        }
      }
    });
    sock.on("close", (code, reason) => {
      rec.closed = { code, reason: String(reason ?? "") };
    });
  });

  t.after(async () => {
    for (const c of conns) {
      try {
        c.sock.terminate();
      } catch {}
    }
    await new Promise((resolve) => wss.close(resolve));
  });
  return { wss, url, conns };
}

function spawnClient(t, { extraEnv = {} } = {}) {
  const dir = makeTemp(t, "fish-guard-");
  const micPath = join(dir, "fake-mic.cjs");
  writeFileSync(micPath, FAKE_MIC_SCRIPT);
  const env = {
    ...process.env,
    HOME: dir,
    FISH_API_KEY: "test-fish-key",
    FISH_VOICE_DIR: dir,
    FISH_VOICE_LOG: join(dir, "fish-voice.log"),
    FISH_VOICE_TRANSCRIPT: join(dir, "transcript.jsonl"),
    FISH_VOICE_UI: "off",
    FISH_VOICE_TRACE: "off",
    FISH_VOICE_SPK: "0",
    FISH_VOICE_SPK_OVERRIDE: "owner",
    FISH_VOICE_TURN_MODE: "manual",
    FISH_VOICE_MIC_BINARY: micPath,
    FISH_VOICE_IDLE_DISCONNECT_MS: "0",
    FISH_VOICE_MIC_STALL_MS: "5000",
    FISH_VOICE_MIC_MAX_RESTARTS: "3",
    ...extraEnv,
  };
  const proc = spawn(process.execPath, [CLIENT], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const ipc = [];
  const stderr = [];
  let stdoutBuf = "";
  proc.stdout.on("data", (chunk) => {
    stdoutBuf += chunk.toString();
    let idx;
    while ((idx = stdoutBuf.indexOf("\n")) >= 0) {
      const line = stdoutBuf.slice(0, idx);
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line.trim()) continue;
      try {
        ipc.push(JSON.parse(line));
      } catch {}
    }
  });
  proc.stderr.on("data", (chunk) => stderr.push(chunk.toString()));

  const exited = new Promise((resolve) => {
    proc.once("exit", (code, signal) => resolve({ code, signal }));
  });

  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill("SIGKILL");
      } catch {}
    }
    await exited;
  });

  return {
    dir,
    proc,
    ipc,
    stderr,
    exited,
    logText: () => {
      try {
        return readFileSync(join(dir, "fish-voice.log"), "utf8");
      } catch {
        return "";
      }
    },
  };
}

test("mic-capture helpers: cache path hash, args and binary override without invoking swiftc", () => {
  const cacheDir = join(tmpdir(), "mic-capture-unit-nonexistent");
  const p1 = micCaptureBinaryPath({ sourcePath: MIC_SOURCE, cacheDir });
  const p2 = micCaptureBinaryPath({ sourcePath: MIC_SOURCE, cacheDir });
  assert.equal(p1, p2);
  assert.match(p1, /mic-capture-[0-9a-f]{16}$/);

  assert.deepEqual(micCaptureArgs({ device: ":0", stallMs: 0 }), [
    "--stall-ms",
    "0",
  ]);
  assert.deepEqual(micCaptureArgs({ device: "default" }), ["--stall-ms", "0"]);
  assert.deepEqual(micCaptureArgs({ device: "USB Mic" }), [
    "--stall-ms",
    "0",
    "--device",
    "USB Mic",
  ]);

  const res = ensureMicCaptureBinary({
    binaryOverride: "/tmp/fake-mic-bin",
    cacheDir: join(tmpdir(), "mic-capture-should-not-be-created"),
  });
  assert.deepEqual(res, { binary: "/tmp/fake-mic-bin", compiled: false });
});

test(
  "healthy mic flow reports listening:true over IPC and starts custom capture",
  { timeout: 15000 },
  async (t) => {
    const ws = await startMockWs(t);
    const c = spawnClient(t, {
      extraEnv: {
        FISH_VOICE_URL: ws.url,
        FAKE_MIC_MODE: "silence",
      },
    });
    await waitFor(
      () => c.ipc.some((m) => m.type === "listening" && m.listening === true),
      "listening:true IPC from real mic chunks",
    );
    assert.match(c.logText(), /mic_started .*"backend":"custom"/);
    assert.ok(
      c.ipc.some((m) => m.type === "listening" && m.micBackend === "custom"),
    );
    assert.equal(
      c.ipc.filter((m) => m.type === "fatal").length,
      0,
      "healthy mic must not emit fatal",
    );
    c.proc.kill("SIGTERM");
    const exited = await c.exited;
    assert.equal(exited.code, 0);
  },
);

test(
  "silent hung mic never reports listening:true, restarts then emits fatal and exits non-zero",
  { timeout: 20000 },
  async (t) => {
    const ws = await startMockWs(t);
    const c = spawnClient(t, {
      extraEnv: {
        FISH_VOICE_URL: ws.url,
        FAKE_MIC_MODE: "dead",
        FISH_VOICE_MIC_STALL_MS: "1200",
        FISH_VOICE_MIC_MAX_RESTARTS: "2",
      },
    });
    const exited = await c.exited;
    assert.equal(exited.code, 4, "stalled mic exhaustion exits with code 4");
    assert.equal(
      c.ipc.filter((m) => m.type === "listening" && m.listening === true)
        .length,
      0,
      "deaf mic must never report listening:true",
    );
    assert.ok(
      c.ipc.some(
        (m) =>
          m.type === "listening" &&
          m.listening === false &&
          m.reason === "mic_stall",
      ),
      "mic_stall listening:false emitted",
    );
    const fatal = c.ipc.find((m) => m.type === "fatal");
    assert.ok(fatal && /microphone/.test(fatal.message));
    const log = c.logText();
    assert.equal(
      (log.match(/mic_started /g) ?? []).length,
      3,
      "initial mic plus 2 restarts",
    );
    assert.equal(
      (log.match(/mic_failure /g) ?? []).length,
      3,
      "3 stall failures recorded",
    );
  },
);

test(
  "idle silence closes paid WS session without reconnect; local speech wakes it and flushes audio",
  { timeout: 25000 },
  async (t) => {
    const ws = await startMockWs(t);
    const t0 = Date.now();
    const c = spawnClient(t, {
      extraEnv: {
        FISH_VOICE_URL: ws.url,
        FAKE_MIC_MODE: "phased",
        FISH_VOICE_IDLE_DISCONNECT_MS: "1200",
        FAKE_MIC_SCHEDULE: JSON.stringify([
          { atMs: 0, mode: "silence" },
          { atMs: 3200, mode: "tone" },
          { atMs: 6400, mode: "silence" },
        ]),
      },
    });

    await waitFor(() => ws.conns.length >= 1, "first WS connection");
    await waitFor(
      () => ws.conns[0].closed !== null,
      "first WS closed by idle guard",
    );
    assert.equal(ws.conns[0].closed.code, 1000);
    assert.equal(ws.conns[0].closed.reason, "idle_timeout");

    // At 2.9s after start we are well past the 1.2s idle close and before the
    // 3.2s tone phase: silence must not reopen a paid session.
    const remainingTo29 = 2900 - (Date.now() - t0);
    if (remainingTo29 > 0) await sleep(remainingTo29);
    assert.equal(ws.conns.length, 1, "no reconnect while local room is silent");
    assert.ok(
      c.ipc.some(
        (m) =>
          m.type === "listening" &&
          m.listening === true &&
          m.connection === "idle",
      ),
      "local mic stays listening while remote session sleeps",
    );

    await waitFor(
      () => ws.conns.length >= 2,
      "second WS connection on local speech",
      8000,
    );
    await waitFor(() => c.logText().includes("idle_wake"), "idle_wake logged");
    await waitFor(
      () => ws.conns[1].appendsAfterUpdated > 0,
      "audio appended to server after wake session.updated",
    );
    assert.ok(
      ws.conns[1].appendsAfterUpdated >= 5,
      "buffered pre-roll + live speech replayed, not dropped",
    );

    await waitFor(
      () =>
        ws.conns.some((conn) => conn.commits > 0) ||
        c.logText().includes("turn_commit"),
      "utterance committed after wake",
      10000,
    );
    c.proc.kill("SIGTERM");
    const exited = await c.exited;
    assert.equal(exited.code, 0);
  },
);

test(
  "HTTP 402 insufficient_balance emits specific fatal and exits code 3 (not clean 0)",
  { timeout: 15000 },
  async (t) => {
    const server = http.createServer();
    server.on("upgrade", (_req, socket) => {
      const body = JSON.stringify({
        status: 402,
        message: "Insufficient API credit for this model",
      });
      socket.write(
        [
          "HTTP/1.1 402 Payment Required",
          "Content-Type: application/json",
          "X-Fish-Error-Code: insufficient_balance",
          `Content-Length: ${Buffer.byteLength(body)}`,
          "Connection: close",
          "",
          body,
        ].join("\r\n"),
        () => socket.destroy(),
      );
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const url = `ws://127.0.0.1:${server.address().port}/v1/realtime`;

    const c = spawnClient(t, {
      extraEnv: {
        FISH_VOICE_URL: url,
        FAKE_MIC_MODE: "silence",
      },
    });
    const exited = await c.exited;
    assert.equal(exited.code, 3, "handshake refusal exits non-zero, never 0");
    const fatal = c.ipc.find((m) => m.type === "fatal");
    assert.ok(fatal, "fatal IPC emitted");
    assert.match(fatal.message, /402/);
    assert.match(fatal.message, /credit/i);
    assert.equal(
      /refused the key/.test(fatal.message),
      false,
      "402 is not misreported as bad key",
    );
    const log = c.logText();
    assert.match(
      log,
      /ws_unexpected_response .*"errorCode":"insufficient_balance"/,
    );
  },
);
