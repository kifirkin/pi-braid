// Input-file pacing: the feeder that drives a synthesized caller turn through
// the live client must not spend the file on the WebSocket handshake. The mock
// server withholds session.updated for longer than the whole input file, so a
// feeder that paces from process start delivers only trailing silence and the
// turn never commits, while a feeder that arms its clock when the session
// becomes ready sends the file's bytes from offset 0 and commits. A second
// case closes the socket mid-file and reconnects: the resumed stream must keep
// the same byte order and pace, without a burst across the not-ready gap.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { WebSocketServer } = require("ws");

const VOICE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLIENT = join(VOICE_DIR, "fish-realtime-voice.mjs");
const RATE = 24000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function silence(sec) {
  return Buffer.alloc(Math.round(RATE * 2 * sec));
}

function tone(sec) {
  const buf = Buffer.alloc(Math.round(RATE * 2 * sec));
  for (let i = 0; i < buf.length / 2; i++) buf.writeInt16LE(4000, i * 2);
  return buf;
}

/** One 0.2 s lead, then per turn 0.45 s tone and 0.9 s silence. */
function makeInputPcm(turns) {
  const parts = [silence(0.2)];
  for (let i = 0; i < turns; i++) parts.push(tone(0.45), silence(0.9));
  return Buffer.concat(parts);
}

/**
 * One child process against a mock Fish WebSocket. `sessionDelays[i]` withholds
 * session.updated on the i-th connection by that many ms; `onCommit(n, api)`
 * runs when the mock receives the n-th input_audio_buffer.commit.
 */
async function startHarness({
  turns = 1,
  sessionDelays = [0],
  onCommit = null,
} = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "voice-input-pacing-"));
  const inputFile = join(tmp, "input.raw");
  const pcm = makeInputPcm(turns);
  writeFileSync(inputFile, pcm);
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => wss.once("listening", resolve));
  const port = wss.address().port;
  const logFile = join(tmp, "fish-voice.log");
  const appends = [];
  const commits = [];
  const sessionUpdated = [];
  const sockets = [];
  let connection = 0;

  wss.on("connection", (s) => {
    connection += 1;
    const index = connection - 1;
    sockets.push(s);
    s.on("message", (raw) => {
      const event = JSON.parse(raw.toString());
      if (event.type === "session.update") {
        const announce = () => {
          if (s.readyState !== s.OPEN) return;
          sessionUpdated[index] = Date.now();
          s.send(
            JSON.stringify({
              type: "session.created",
              session: { id: `s_pacing_${index + 1}` },
            }),
          );
          s.send(
            JSON.stringify({
              type: "session.updated",
              session: {
                tools: [],
                fish: {},
                audio: {
                  input: {
                    turn_detection: event.session.audio.input.turn_detection,
                    transcription: {},
                  },
                },
              },
            }),
          );
        };
        const delay = sessionDelays[index] ?? sessionDelays.at(-1) ?? 0;
        if (delay) setTimeout(announce, delay).unref?.();
        else announce();
      } else if (event.type === "input_audio_buffer.append") {
        appends.push({
          at: Date.now(),
          connection: index,
          audio: Buffer.from(event.audio, "base64"),
        });
      } else if (event.type === "input_audio_buffer.commit") {
        commits.push({ at: Date.now(), appendsSoFar: appends.length });
        s.send(
          JSON.stringify({
            type: "input_audio_buffer.committed",
            item_id: `item_turn_${commits.length}`,
          }),
        );
        onCommit?.(commits.length, { sockets, index });
      } else if (event.type === "response.create") {
        s.send(
          JSON.stringify({
            type: "response.created",
            response: { id: "resp_relay_1" },
          }),
        );
        s.send(
          JSON.stringify({
            type: "response.output_audio_transcript.done",
            response_id: "resp_relay_1",
            transcript: "Слушаю.",
          }),
        );
        s.send(
          JSON.stringify({
            type: "response.done",
            response: { id: "resp_relay_1", status: "completed", output: [] },
          }),
        );
      }
    });
  });

  const child = spawn(process.execPath, [CLIENT], {
    env: {
      ...process.env,
      HOME: tmp,
      FISH_VOICE_DIR: tmp,
      FISH_VOICE_URL: `ws://127.0.0.1:${port}/v1/realtime?model=realtime-1-mini`,
      FISH_API_KEY: "test-key",
      FISH_VOICE_LOG: logFile,
      FISH_VOICE_TRANSCRIPT: join(tmp, "transcript.jsonl"),
      FISH_VOICE_NO_AUDIO: "1",
      FISH_VOICE_UI: "off",
      FISH_VOICE_TURN_MODE: "manual",
      FISH_VOICE_INPUT_FILE: inputFile,
      FISH_VOICE_INPUT_SPEED: "1.5",
      FISH_VOICE_SPK: "0",
      FISH_VOICE_SPK_OVERRIDE: "owner",
      FISH_VOICE_VAD_MIN_SPEECH_MS: "300",
      FISH_VOICE_VAD_SILENCE_MS: "700",
      FISH_VOICE_SYSTEMONE: "off",
      FISH_VOICE_ADDRESSEE: "off",
      AGENT_ZERO_API_KEY_P0: "test-jev-key",
      TYPESAFE_API_KEY: "",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d.toString()));
  child.stdout.on("data", () => {});
  const exited = new Promise((resolve) =>
    child.once("exit", (code) => resolve(code)),
  );
  const readLog = () => {
    try {
      return readFileSync(logFile, "utf8");
    } catch {
      return "";
    }
  };
  async function waitFor(fn, what, timeoutMs = 8000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (fn()) return;
      await sleep(25);
    }
    throw new Error(
      `timeout waiting for ${what}\nstderr: ${stderr}\nlog:\n${readLog()}`,
    );
  }
  return {
    pcm,
    appends,
    commits,
    sessionUpdated,
    readLog,
    stderr: () => stderr,
    waitFor,
    close: async () => {
      try {
        child.stdin.write(JSON.stringify({ type: "stop" }) + "\n");
      } catch {}
      const code = await Promise.race([
        exited,
        sleep(2500).then(() => "timeout"),
      ]);
      if (code === "timeout") child.kill("SIGKILL");
      for (const s of sockets) {
        try {
          s.terminate();
        } catch {}
      }
      wss.close();
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}

test("the input file starts when the session becomes ready, not when the process starts", async () => {
  const h = await startHarness({ turns: 1, sessionDelays: [1300] });
  try {
    await h.waitFor(
      () => h.commits.length > 0,
      "the first turn to commit",
      8000,
    );
    const readyAt = h.sessionUpdated[0];
    assert.ok(readyAt, "session.updated was sent");
    const sent = Buffer.concat(
      h.appends.slice(0, h.commits[0].appendsSoFar).map((a) => a.audio),
    );
    // The turn needs 0.2 s lead + 0.45 s tone + 0.7 s silence before it commits;
    // anything shorter means part of the file was spent before the session was
    // ready, and the stream would not match the file's leading bytes.
    assert.ok(
      sent.length >= Math.round(RATE * 2 * 1.3),
      `only ${sent.length} bytes reached the commit; the file's turn was skipped`,
    );
    assert.deepEqual(sent, h.pcm.subarray(0, sent.length));
    assert.equal(
      h.appends.filter((a) => a.at < readyAt).length,
      0,
      "input audio must not reach the session before it is ready",
    );
    const log = h.readLog();
    assert.match(log, / turn_commit /);
    const pacing = log
      .split("\n")
      .find((line) => / input_file_pacing /.test(line));
    assert.ok(pacing, "input_file_pacing line is logged once armed");
    const waited = Number(/"waited_ms":(\d+)/.exec(pacing)?.[1]);
    assert.ok(
      waited >= 1000,
      `pacing waited_ms ${waited} should cover the 1.3 s handshake`,
    );
  } finally {
    await h.close();
  }
});

const CHUNK = 960;
const TONE1_END = Math.round(RATE * 2 * (0.2 + 0.45));
const TONE2_START = Math.round(RATE * 2 * (0.2 + 0.45 + 0.9));

function toneChunk() {
  const buf = Buffer.alloc(CHUNK);
  for (let i = 0; i < buf.length / 2; i++) buf.writeInt16LE(4000, i * 2);
  return buf;
}

test("a reconnect mid-file resumes at the same byte without a burst", async () => {
  // Two turns: the mock drops the socket right after the first turn commits,
  // and the reconnect answers session.update after 400 ms. A feeder that keeps
  // pacing through the not-ready gap spends the second turn there and then
  // bursts the rest of the file on resume.
  const h = await startHarness({
    turns: 2,
    sessionDelays: [0, 400],
    onCommit: (count, { sockets, index }) => {
      if (count === 1 && index === 0) {
        setTimeout(() => sockets[index].terminate(), 50);
      }
    },
  });
  try {
    await h.waitFor(
      () => h.commits.length > 0,
      "the first turn to commit",
      8000,
    );
    await h.waitFor(
      () => h.commits.length > 1,
      "the second turn to commit after the reconnect",
      10000,
    );
    const resumeAt = h.sessionUpdated[1];
    assert.ok(resumeAt, "the second connection answered session.update");
    const afterResume = h.appends.filter(
      (a) => a.connection === 1 && a.at >= resumeAt,
    );
    const burst = afterResume
      .filter((a) => a.at - resumeAt < 60)
      .reduce((sum, a) => sum + a.audio.length, 0);
    const pace = (60 / 1000) * RATE * 2 * 1.5;
    assert.ok(
      burst <= pace * 1.5 + 2 * CHUNK,
      `${burst} bytes arrived in the first 60 ms after resume against a ${pace}-byte pace; the gap was burst through`,
    );
    const conn1 = Buffer.concat(
      h.appends.filter((a) => a.connection === 0).map((a) => a.audio),
    );
    assert.deepEqual(conn1, h.pcm.subarray(0, conn1.length));
    const conn2 = Buffer.concat(
      h.appends
        .slice(0, h.commits[1].appendsSoFar)
        .filter((a) => a.connection === 1 && a.at >= resumeAt)
        .map((a) => a.audio),
    );
    // Locate the resumed stream in the file by the second turn's tone; the
    // socket was cut mid-stream, so allow only a few chunks lost in flight
    // between what the first connection delivered and where the stream resumes.
    assert.ok(
      conn1.length > TONE1_END && conn1.length < TONE2_START,
      `the first connection ended at ${conn1.length}, expected between the two tones`,
    );
    const j = conn2.indexOf(toneChunk());
    assert.ok(
      j >= 0,
      "the second turn's tone never reached the session after resume",
    );
    // The tone is longer than a chunk, so the first all-tone window in `conn2`
    // starts exactly where the second turn's tone starts in the file.
    const resumeOffset = TONE2_START - j;
    assert.ok(resumeOffset >= 0, "the resumed stream starts inside the file");
    assert.ok(
      Math.abs(resumeOffset - conn1.length) <= 5 * CHUNK,
      `stream resumed at byte ${resumeOffset} while the first connection ended at ${conn1.length}; the gap was skipped or repeated`,
    );
    assert.deepEqual(
      conn2,
      h.pcm.subarray(resumeOffset, resumeOffset + conn2.length),
    );
  } finally {
    await h.close();
  }
});
