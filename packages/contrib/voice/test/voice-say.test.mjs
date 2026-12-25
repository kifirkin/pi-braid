// Proactive parent speech: a `say` IPC line makes the assistant speak a
// sentence through the same follow-up/relay path Braid answers use, waiting
// for the caller to be quiet and the previous response to finish, logging a
// `say` event, and writing the spoken reply to the transcript once. A
// malformed or empty line is ignored and the queue is bounded. One mock Fish
// WebSocket drives the real voice client; no network, no audio devices.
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startSayHarness({ turnMode = "manual", sayQueue = null } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "voice-say-"));
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => wss.once("listening", resolve));
  const port = wss.address().port;
  const serverSeen = [];
  const sockets = [];
  const spoken = [];
  const ipcSeen = [];
  let sock = null;
  let itemCount = 0;
  let responseCount = 0;

  const sendOn = (s, event) => s.send(JSON.stringify(event));
  const sendItemDone = (s, item) => {
    const id = `item_${++itemCount}`;
    sendOn(s, { type: "conversation.item.added", item: { id, ...item } });
    sendOn(s, { type: "conversation.item.done", item: { id, ...item } });
    return id;
  };

  wss.on("connection", (s) => {
    sock = s;
    sockets.push(s);
    s.on("message", (raw) => {
      const event = JSON.parse(raw.toString());
      serverSeen.push(event);
      if (event.type === "session.update") {
        sendOn(s, { type: "session.created", session: { id: "s_say" } });
        sendOn(s, {
          type: "session.updated",
          session: {
            tools: [],
            fish: {},
            audio: {
              input: {
                turn_detection:
                  event.session?.audio?.input?.turn_detection ?? null,
                transcription: {},
              },
            },
          },
        });
      } else if (event.type === "conversation.item.create") {
        const item = event.item ?? {};
        if (item.type === "message") {
          sendItemDone(s, {
            type: "message",
            role: item.role,
            content: item.content,
          });
        }
      } else if (event.type === "response.create") {
        const instructions = event.response?.instructions ?? "";
        const match =
          /Message: ([\s\S]+)$/.exec(instructions) ??
          /Braid's answer: ([\s\S]+)$/.exec(instructions);
        const text = match ? match[1].trim() : "Здравствуйте.";
        spoken.push(text);
        const rid = `resp_${++responseCount}`;
        sendOn(s, { type: "response.created", response: { id: rid } });
        sendOn(s, {
          type: "response.output_audio.delta",
          response_id: rid,
          delta: Buffer.alloc(960).toString("base64"),
        });
        sendOn(s, {
          type: "response.output_audio_transcript.done",
          response_id: rid,
          transcript: text,
        });
        sendOn(s, {
          type: "response.done",
          response: {
            id: rid,
            status: "completed",
            output: [{ type: "message" }],
          },
        });
      }
    });
  });

  const logFile = join(tmp, "fish-voice.log");
  const transcriptFile = join(tmp, "transcript.jsonl");
  writeFileSync(transcriptFile, "");
  const childEnv = {
    ...process.env,
    HOME: tmp,
    FISH_VOICE_DIR: tmp,
    FISH_VOICE_URL: `ws://127.0.0.1:${port}/v1/realtime?model=realtime-1-mini`,
    FISH_API_KEY: "test-key",
    FISH_VOICE_LOG: logFile,
    FISH_VOICE_TRANSCRIPT: transcriptFile,
    FISH_VOICE_NO_AUDIO: "1",
    FISH_VOICE_UI: "off",
    FISH_VOICE_TURN_MODE: turnMode,
    FISH_VOICE_SPK: "0",
    FISH_VOICE_SPK_OVERRIDE: "owner",
    FISH_VOICE_SYSTEMONE: "off",
    FISH_VOICE_ADDRESSEE: "off",
    AGENT_ZERO_API_KEY_P0: "",
    TYPESAFE_API_KEY: "",
  };
  if (sayQueue !== null) childEnv.FISH_VOICE_SAY_QUEUE = String(sayQueue);
  else delete childEnv.FISH_VOICE_SAY_QUEUE;
  const child = spawn(process.execPath, [CLIENT], {
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d.toString()));
  let out = "";
  child.stdout.on("data", (d) => {
    out += d.toString();
    let idx;
    while ((idx = out.indexOf("\n")) >= 0) {
      const line = out.slice(0, idx);
      out = out.slice(idx + 1);
      try {
        const msg = JSON.parse(line);
        if (msg && typeof msg.type === "string") ipcSeen.push(msg);
      } catch {}
    }
  });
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
  const transcriptRows = () => {
    try {
      return readFileSync(transcriptFile, "utf8")
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  async function waitFor(fn, what, timeoutMs = 8000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (fn()) return;
      await sleep(20);
    }
    throw new Error(
      `timeout waiting for ${what}\nstderr: ${stderr}\nlog:\n${readLog()}`,
    );
  }
  await waitFor(() => readLog().includes("session_updated"), "session ready");

  return {
    ipcSeen,
    serverSeen,
    spoken,
    readLog,
    transcriptRows,
    sendParent: (msg) => child.stdin.write(JSON.stringify(msg) + "\n"),
    sendRawParent: (text) => child.stdin.write(`${text}\n`),
    serverEmit: (event) => {
      if (sock) sendOn(sock, event);
    },
    waitFor,
    logLines: (kind) =>
      readLog()
        .split("\n")
        .filter((line) => new RegExp(` ${kind}\\b`).test(line)),
    systemItems: () =>
      serverSeen.filter(
        (e) =>
          e.type === "conversation.item.create" &&
          e.item?.type === "message" &&
          e.item?.role === "system",
      ),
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

test("a parent say is spoken through the relay path and recorded in the transcript once", async () => {
  const h = await startSayHarness();
  try {
    const text = "Game launched: Dune 2.";
    h.sendParent({ type: "say", id: "say_1", text });
    await h.waitFor(
      () => h.logLines("assistant_transcript").some((l) => l.includes(text)),
      "the spoken say transcript",
    );
    const system = h
      .systemItems()
      .find((e) => JSON.stringify(e.item.content).includes(text));
    assert.ok(system, "the say text enters the conversation as a system item");
    const relay = h.serverSeen.find(
      (e) => e.type === "response.create" && e.response?.instructions,
    );
    assert.ok(relay, "a response is requested to speak the say text");
    assert.match(relay.response.instructions, /Game launched: Dune 2\./);
    assert.equal(h.spoken.length, 1);
    assert.equal(h.logLines("say").length, 1);
    assert.match(h.logLines("say")[0], /"id":"say_1"/);

    await h.waitFor(() => /response_done/.test(h.readLog()), "response done");
    await sleep(150);
    const rows = h.transcriptRows().filter((row) => row.text === text);
    assert.equal(rows.length, 1, "the spoken reply is recorded exactly once");
    assert.equal(rows[0].role, "assistant");
    assert.equal(
      h.transcriptRows().filter((row) => row.role === "braid").length,
      0,
      "a say does not add a separate braid transcript row",
    );
  } finally {
    await h.close();
  }
});

test("a say while the caller speaks is queued and spoken when the caller stops", async () => {
  const h = await startSayHarness({ turnMode: "auto" });
  try {
    const text = "Confirmation needed: delete the draft? Say yes or no.";
    h.serverEmit({ type: "input_audio_buffer.speech_started" });
    await h.waitFor(
      () => h.logLines("speech_started").length === 1,
      "the caller speech started event",
    );
    h.sendParent({ type: "say", id: "say_queued", text });
    await h.waitFor(() => h.logLines("say").length === 1, "the say queued");
    await sleep(200);
    assert.equal(h.spoken.length, 0, "nothing is spoken over the caller");
    assert.equal(
      h.serverSeen.filter((e) => e.type === "response.create").length,
      0,
      "no response request while the caller speaks",
    );
    h.serverEmit({ type: "input_audio_buffer.speech_stopped" });
    await h.waitFor(
      () => h.logLines("assistant_transcript").some((l) => l.includes(text)),
      "the queued say spoken after the caller stops",
    );
    assert.equal(h.spoken.length, 1);
    const rows = h.transcriptRows().filter((row) => row.text === text);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].role, "assistant");
  } finally {
    await h.close();
  }
});

test("malformed or empty say lines are ignored", async () => {
  const h = await startSayHarness();
  try {
    h.sendParent({ type: "say", text: "" });
    h.sendParent({ type: "say", text: "   " });
    h.sendParent({ type: "say", text: 42 });
    h.sendParent({ type: "say" });
    h.sendParent({ type: "say", id: "x", text: null });
    h.sendRawParent("not json at all");
    await h.waitFor(
      () => h.logLines("say_ignored").length >= 5,
      "the ignored say lines",
    );
    await sleep(200);
    assert.equal(h.logLines("say").length, 0);
    assert.equal(h.systemItems().length, 0);
    assert.equal(
      h.serverSeen.filter((e) => e.type === "response.create").length,
      0,
    );
    assert.equal(h.transcriptRows().length, 0);
  } finally {
    await h.close();
  }
});

test("the say queue is bounded and drops the oldest queued item", async () => {
  const h = await startSayHarness({ turnMode: "auto", sayQueue: 3 });
  try {
    h.serverEmit({ type: "input_audio_buffer.speech_started" });
    await h.waitFor(
      () => h.logLines("speech_started").length === 1,
      "the caller speech started event",
    );
    for (let i = 1; i <= 5; i++) {
      h.sendParent({
        type: "say",
        id: `say_${i}`,
        text: `Message number ${i}.`,
      });
    }
    await h.waitFor(() => h.logLines("say").length === 5, "five says queued");
    const dropped = h.logLines("say_dropped");
    assert.equal(dropped.length, 2);
    assert.match(dropped[0], /"id":"say_1"/);
    assert.match(dropped[1], /"id":"say_2"/);
    h.serverEmit({ type: "input_audio_buffer.speech_stopped" });
    await h.waitFor(
      () => h.logLines("assistant_transcript").length >= 1,
      "the bounded batch spoken",
    );
    await sleep(100);
    const texts = h.systemItems().map((e) => JSON.stringify(e.item.content));
    assert.equal(texts.length, 3, "only the three newest says are spoken");
    assert.equal(
      texts.some((t) => t.includes("Message number 1.")),
      false,
    );
    assert.equal(
      texts.some((t) => t.includes("Message number 2.")),
      false,
    );
    assert.equal(
      texts.some((t) => t.includes("Message number 5.")),
      true,
    );
  } finally {
    await h.close();
  }
});
