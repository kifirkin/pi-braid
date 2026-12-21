// Manual turn-taking and relay-item lifetime against a local mock server: the
// session asks for manual turns, a stranger's turn is cleared, the owner's is
// committed and answered, a spoken follow-up item is deleted and a cancelled
// one stays. No audio devices are touched.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { WebSocketServer } = require("ws");

const VOICE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "voice");
const CLIENT = join(VOICE_DIR, "fish-realtime-voice.mjs");

function manualTurnInputFile(file) {
  // 0.2 s of silence, then 0.6 s of a loud tone; the feeder sends silence
  // after the file ends, which is what closes the turn.
  const tone = Buffer.alloc(Math.round(24000 * 2 * 0.6));
  for (let i = 0; i < tone.length / 2; i++) tone.writeInt16LE(4000, i * 2);
  writeFileSync(
    file,
    Buffer.concat([Buffer.alloc(Math.round(24000 * 2 * 0.2)), tone]),
  );
}

test("voice client manual turns: a stranger's turn is cleared, the owner's is committed and answered", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "voice-manual-turns-"));
  const inputFile = join(tmp, "input.raw");
  manualTurnInputFile(inputFile);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function run(override) {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((resolve) => wss.once("listening", resolve));
    const port = wss.address().port;
    const serverSeen = [];
    const sockets = [];
    wss.on("connection", (sock) => {
      sockets.push(sock);
      sock.on("message", (raw) => {
        const event = JSON.parse(raw.toString());
        serverSeen.push(event);
        if (event.type === "session.update") {
          sock.send(
            JSON.stringify({
              type: "session.created",
              session: { id: "s_manual" },
            }),
          );
          sock.send(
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
        } else if (event.type === "input_audio_buffer.commit") {
          sock.send(
            JSON.stringify({
              type: "input_audio_buffer.committed",
              item_id: "item_manual_1",
            }),
          );
        } else if (event.type === "input_audio_buffer.clear") {
          sock.send(JSON.stringify({ type: "input_audio_buffer.cleared" }));
        } else if (event.type === "response.create") {
          sock.send(
            JSON.stringify({
              type: "response.created",
              response: { id: "r_manual" },
            }),
          );
          sock.send(
            JSON.stringify({
              type: "response.output_audio_transcript.done",
              response_id: "r_manual",
              transcript: "Привет!",
            }),
          );
          sock.send(
            JSON.stringify({
              type: "response.done",
              response: { id: "r_manual", status: "completed", output: [] },
            }),
          );
        }
      });
    });
    const logFile = join(tmp, `fish-voice-${override}.log`);
    const child = spawn(process.execPath, [CLIENT], {
      env: {
        ...process.env,
        FISH_VOICE_DIR: tmp,
        FISH_VOICE_URL: `ws://127.0.0.1:${port}/v1/realtime?model=realtime-1-mini`,
        FISH_API_KEY: "test-key",
        FISH_VOICE_LOG: logFile,
        FISH_VOICE_TRANSCRIPT: join(tmp, "transcript.jsonl"),
        FISH_VOICE_TURN_MODE: "manual",
        FISH_VOICE_INPUT_FILE: inputFile,
        FISH_VOICE_INPUT_SPEED: "4",
        FISH_VOICE_SPK: "0",
        FISH_VOICE_SPK_OVERRIDE: override,
        FISH_VOICE_EXIT_AFTER_TURN: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d.toString()));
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
    const close = async () => {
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
      for (const sock of sockets) {
        try {
          sock.terminate();
        } catch {
          /* closed */
        }
      }
      wss.close();
      return code;
    };
    return { serverSeen, readLog, waitFor, close, exited, stderr };
  }

  try {
    const stranger = await run("stranger");
    try {
      await stranger.waitFor(
        () =>
          stranger.serverSeen.some(
            (e) => e.type === "input_audio_buffer.clear",
          ),
        "the stranger's turn to be cleared",
      );
      assert.equal(
        stranger.serverSeen.some((e) => e.type === "input_audio_buffer.commit"),
        false,
        "a stranger's turn is never committed",
      );
      assert.equal(
        stranger.serverSeen.some((e) => e.type === "response.create"),
        false,
        "a stranger's turn never starts a response",
      );
      assert.match(stranger.readLog(), /"kind":"turn_cleared"|turn_cleared/);
      assert.match(stranger.readLog(), /"reason":"unknown_speaker"/);
    } finally {
      await stranger.close();
    }

    const owner = await run("owner");
    try {
      await owner.waitFor(
        () => owner.serverSeen.some((e) => e.type === "response.create"),
        "the owner's turn to be answered",
      );
      const sessionUpdate = owner.serverSeen.find(
        (e) => e.type === "session.update",
      );
      assert.equal(
        sessionUpdate.session.audio.input.turn_detection,
        null,
        "manual mode asks the server for manual turns",
      );
      const commitAt = owner.serverSeen.findIndex(
        (e) => e.type === "input_audio_buffer.commit",
      );
      const createAt = owner.serverSeen.findIndex(
        (e) => e.type === "response.create",
      );
      assert.ok(
        commitAt >= 0 && commitAt < createAt,
        "commit precedes the response",
      );
      assert.ok(
        owner.serverSeen.some((e) => e.type === "input_audio_buffer.append"),
        "the caller's audio is streamed",
      );
      assert.match(owner.readLog(), /"person_id":"owner"/);
      assert.match(owner.readLog(), /"reason":"speaker_permitted"/);
      const code = await Promise.race([
        owner.exited,
        sleep(4000).then(() => "timeout"),
      ]);
      assert.equal(code, 0, "the probe exits cleanly after the answered turn");
    } finally {
      await owner.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("voice client relay items: a spoken follow-up item is deleted, a cancelled one stays", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "voice-relay-items-"));
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => wss.once("listening", resolve));
  const port = wss.address().port;
  const serverSeen = [];
  const sockets = [];
  let systemItems = 0;
  let responses = 0;
  wss.on("connection", (sock) => {
    sockets.push(sock);
    sock.on("message", (raw) => {
      const event = JSON.parse(raw.toString());
      serverSeen.push(event);
      if (event.type === "session.update") {
        sock.send(
          JSON.stringify({
            type: "session.created",
            session: { id: "s_relay" },
          }),
        );
        sock.send(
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
      } else if (
        event.type === "conversation.item.create" &&
        event.item?.role === "system"
      ) {
        systemItems += 1;
        sock.send(
          JSON.stringify({
            type: "conversation.item.added",
            item: { id: `item_sys_${systemItems}`, role: "system" },
          }),
        );
      } else if (event.type === "response.create") {
        responses += 1;
        const id = `r_relay_${responses}`;
        sock.send(
          JSON.stringify({ type: "response.created", response: { id } }),
        );
        if (responses === 1) {
          sock.send(
            JSON.stringify({
              type: "response.output_audio_transcript.done",
              response_id: id,
              transcript: "Готово",
            }),
          );
          sock.send(
            JSON.stringify({
              type: "response.done",
              response: { id, status: "completed", output: [] },
            }),
          );
        } else {
          sock.send(
            JSON.stringify({
              type: "response.done",
              response: { id, status: "cancelled", output: [] },
            }),
          );
        }
      }
    });
  });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let child = null;
  try {
    child = spawn(process.execPath, [CLIENT], {
      env: {
        ...process.env,
        FISH_VOICE_DIR: tmp,
        FISH_VOICE_URL: `ws://127.0.0.1:${port}/v1/realtime?model=realtime-1-mini`,
        FISH_VOICE_NO_AUDIO: "1",
        FISH_VOICE_TURN_MODE: "auto",
        FISH_API_KEY: "test-key",
        FISH_VOICE_LOG: join(tmp, "fish-voice.log"),
        FISH_VOICE_TRANSCRIPT: join(tmp, "transcript.jsonl"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d.toString()));
    const logFile = join(tmp, "fish-voice.log");
    const readLog = () => {
      try {
        return readFileSync(logFile, "utf8");
      } catch {
        return "";
      }
    };
    async function waitFor(fn, what, timeoutMs = 6000) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (fn()) return;
        await sleep(25);
      }
      throw new Error(
        `timeout waiting for ${what}\nstderr: ${stderr}\nlog:\n${readLog()}`,
      );
    }

    await waitFor(() => readLog().includes("session_updated"), "session ready");
    child.stdin.write(
      JSON.stringify({ type: "answer", id: "call_1", text: "Готово" }) + "\n",
    );
    await waitFor(
      () =>
        serverSeen.some(
          (e) =>
            e.type === "conversation.item.delete" && e.item_id === "item_sys_1",
        ),
      "the spoken relay item to be deleted",
    );
    const doneAt = serverSeen.findIndex((e) => e.type === "response.create");
    const deleteAt = serverSeen.findIndex(
      (e) => e.type === "conversation.item.delete",
    );
    assert.ok(
      doneAt >= 0 && doneAt < deleteAt,
      "the item is deleted after the relay",
    );

    child.stdin.write(
      JSON.stringify({ type: "answer", id: "call_2", text: "Не успел" }) + "\n",
    );
    await waitFor(() => responses === 2, "the second relay response");
    await sleep(300);
    assert.equal(
      serverSeen.some(
        (e) =>
          e.type === "conversation.item.delete" && e.item_id === "item_sys_2",
      ),
      false,
      "a relay that was never spoken stays in the conversation",
    );
  } finally {
    try {
      child?.stdin.write(JSON.stringify({ type: "stop" }) + "\n");
    } catch {
      /* closed */
    }
    await sleep(150);
    try {
      child?.kill("SIGKILL");
    } catch {
      /* already exited */
    }
    for (const sock of sockets) {
      try {
        sock.terminate();
      } catch {
        /* closed */
      }
    }
    wss.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
