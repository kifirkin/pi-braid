// Answer delivery: the ask_braid tool result stays open until Braid's answer
// arrives, the answer is spoken by the continuation of that tool call, and a
// response that relays an answer is never read as a promise-without-call. One
// mock Fish WebSocket drives the real voice client through the live event
// order; no network, no audio devices.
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

const CALLER_TEXT = "Бри, напомни, что мы делали вчера.";
const ASK_REQUEST = "Напомни, что мы делали вчера.";
const ANSWER_TEXT = "Проверила, всё в порядке.";
const SECOND_CALLER_TEXT = "Бри, который час?";
const SECOND_ANSWER_TEXT = "Сейчас полдень.";
const CHECKING_TEXT = "Проверяю у Braid.";

/** 0.2 s lead-in silence, then one 0.45 s tone and 0.9 s silence. */
function makeTurnInput(file) {
  const rate = 24000;
  const silence = (s) => Buffer.alloc(Math.round(rate * 2 * s));
  const tone = (s) => {
    const buf = Buffer.alloc(Math.round(rate * 2 * s));
    for (let i = 0; i < buf.length / 2; i++) buf.writeInt16LE(4000, i * 2);
    return buf;
  };
  writeFileSync(file, Buffer.concat([silence(0.2), tone(0.45), silence(0.9)]));
}

/** The same single tone twice, separated by enough silence for a commit. */
function makeTwoTurnInput(file) {
  const rate = 24000;
  const silence = (s) => Buffer.alloc(Math.round(rate * 2 * s));
  const tone = (s) => {
    const buf = Buffer.alloc(Math.round(rate * 2 * s));
    for (let i = 0; i < buf.length / 2; i++) buf.writeInt16LE(4000, i * 2);
    return buf;
  };
  writeFileSync(
    file,
    Buffer.concat([
      silence(0.2),
      tone(0.45),
      silence(1.0),
      tone(0.45),
      silence(0.9),
    ]),
  );
}

/**
 * One child process and a mock Fish WebSocket. `mode` selects the model's
 * first turn: "tool-ask" calls ask_braid beside a promise line, "promise-only"
 * emits the promise line without any call. The mock answers every system
 * message item with conversation.item.added and .done, as the live server
 * does, and continues after a function_call_output with a new response.
 */
async function startHarness({
  mode,
  continuationText = ANSWER_TEXT,
  relayText = ANSWER_TEXT,
  twoTurns = false,
  ignoreWhileToolPending = false,
} = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "voice-answer-delivery-"));
  const inputFile = join(tmp, "input.raw");
  if (twoTurns) makeTwoTurnInput(inputFile);
  else makeTurnInput(inputFile);
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => wss.once("listening", resolve));
  const port = wss.address().port;
  const serverSeen = [];
  const sockets = [];
  const ipcSeen = [];
  // Order of the mock's item confirmations and the client's relay requests.
  const order = [];
  const pendingTurnItems = [];
  let sock = null;
  let itemCount = 0;
  let relayCount = 0;
  let continuationCount = 0;
  let toolResultPending = false;
  let turnCommitCount = 0;
  const ignoredResponseCreates = [];

  const sendOn = (s, event) => s.send(JSON.stringify(event));

  const sendItemDone = (s, item) => {
    const id = `item_${++itemCount}`;
    sendOn(s, {
      type: "conversation.item.added",
      item: { id, ...item },
    });
    sendOn(s, { type: "conversation.item.done", item: { id, ...item } });
    return id;
  };

  const sendSpoken = (s, rid, transcript) => {
    sendOn(s, {
      type: "response.output_audio_transcript.done",
      response_id: rid,
      transcript,
    });
  };

  const startContinuation = (s) => {
    const rid = `resp_cont_${++continuationCount}`;
    sendOn(s, { type: "response.created", response: { id: rid } });
    sendOn(s, {
      type: "response.output_audio.delta",
      response_id: rid,
      delta: Buffer.alloc(960).toString("base64"),
    });
    sendSpoken(s, rid, continuationText);
    sendOn(s, {
      type: "response.done",
      response: { id: rid, status: "completed", output: [{ type: "message" }] },
    });
  };

  wss.on("connection", (s) => {
    sock = s;
    sockets.push(s);
    s.on("message", (raw) => {
      const event = JSON.parse(raw.toString());
      serverSeen.push(event);
      if (event.type === "session.update") {
        sendOn(s, {
          type: "session.created",
          session: { id: "s_delivery" },
        });
        sendOn(s, {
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
        });
      } else if (event.type === "input_audio_buffer.commit") {
        turnCommitCount += 1;
        pendingTurnItems.push({
          id: `item_turn_${turnCommitCount}`,
          text: turnCommitCount === 1 ? CALLER_TEXT : SECOND_CALLER_TEXT,
        });
        sendOn(s, {
          type: "input_audio_buffer.committed",
          item_id: pendingTurnItems[pendingTurnItems.length - 1].id,
        });
      } else if (event.type === "response.create") {
        if (pendingTurnItems.length > 0) {
          if (ignoreWhileToolPending && toolResultPending) {
            // Fish ignores a reply request while a tool call's result is
            // still pending; the committed item stays in the conversation.
            ignoredResponseCreates.push(event);
            order.push("ignored_response_create");
            return;
          }
          const turn = pendingTurnItems.shift();
          const itemId = turn.id;
          const firstTurn = itemId === "item_turn_1";
          const rid = `resp_${itemId}`;
          sendOn(s, {
            type: "response.created",
            response: { id: rid },
          });
          sendOn(s, {
            type: "response.output_audio.delta",
            response_id: rid,
            delta: Buffer.alloc(960).toString("base64"),
          });
          setTimeout(() => {
            sendOn(s, {
              type: "conversation.item.input_audio_transcription.completed",
              item_id: itemId,
              transcript: turn.text,
            });
          }, 40).unref?.();
          setTimeout(() => {
            let spoken = mode === "plain" ? "Здравствуйте." : CHECKING_TEXT;
            if (!firstTurn) spoken = SECOND_ANSWER_TEXT;
            let hasCall = false;
            if (mode === "tool-ask" && firstTurn) {
              hasCall = true;
              toolResultPending = true;
              sendOn(s, {
                type: "response.function_call_arguments.done",
                response_id: rid,
                call_id: "call_ask_1",
                name: "ask_braid",
                arguments: JSON.stringify({ request: ASK_REQUEST }),
              });
            }
            sendSpoken(s, rid, spoken);
            sendOn(s, {
              type: "response.done",
              response: {
                id: rid,
                status: "completed",
                output: hasCall
                  ? [
                      { type: "message" },
                      {
                        type: "function_call",
                        name: "ask_braid",
                        call_id: "call_ask_1",
                      },
                    ]
                  : [{ type: "message" }],
              },
            });
          }, 120).unref?.();
        } else {
          order.push("relay_response_create");
          const rid = `resp_relay_${++relayCount}`;
          sendOn(s, {
            type: "response.created",
            response: { id: rid },
          });
          sendOn(s, {
            type: "response.output_audio.delta",
            response_id: rid,
            delta: Buffer.alloc(960).toString("base64"),
          });
          sendSpoken(s, rid, relayText);
          sendOn(s, {
            type: "response.done",
            response: {
              id: rid,
              status: "completed",
              output: [{ type: "message" }],
            },
          });
        }
      } else if (event.type === "conversation.item.create") {
        const item = event.item ?? {};
        if (item.type === "function_call_output") {
          if (item.call_id === "call_ask_1") toolResultPending = false;
          sendItemDone(s, {
            type: "function_call_output",
            call_id: item.call_id,
            output: item.output,
          });
          setTimeout(() => startContinuation(s), 60).unref?.();
        } else if (item.type === "message" && item.role === "system") {
          order.push("system_item_confirmed");
          sendItemDone(s, {
            type: "message",
            role: "system",
            content: item.content,
          });
        } else if (item.type === "message") {
          sendItemDone(s, {
            type: "message",
            role: item.role,
            content: item.content,
          });
        }
      }
    });
  });

  const logFile = join(tmp, "fish-voice.log");
  const transcriptFile = join(tmp, "transcript.jsonl");
  const child = spawn(process.execPath, [CLIENT], {
    env: {
      ...process.env,
      HOME: tmp,
      FISH_VOICE_DIR: tmp,
      FISH_VOICE_URL: `ws://127.0.0.1:${port}/v1/realtime?model=realtime-1-mini`,
      FISH_API_KEY: "test-key",
      FISH_VOICE_LOG: logFile,
      FISH_VOICE_TRANSCRIPT: transcriptFile,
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
      AGENT_ZERO_API_KEY_P0: "",
      TYPESAFE_API_KEY: "",
    },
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
  await waitFor(() => readLog().includes("session_updated"), "session ready");

  return {
    ipcSeen,
    serverSeen,
    ignoredResponseCreates,
    order,
    readLog,
    asks: () => ipcSeen.filter((m) => m.type === "ask"),
    sendParent: (msg) => child.stdin.write(JSON.stringify(msg) + "\n"),
    waitFor,
    logLines: (kind) =>
      readLog()
        .split("\n")
        .filter((line) => new RegExp(` ${kind}\\b`).test(line)),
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

test("the ask_braid tool result waits for Braid's answer, and the continuation speaks it", async () => {
  const h = await startHarness({ mode: "tool-ask" });
  try {
    await h.waitFor(
      () => h.asks().some((m) => m.id === "call_ask_1"),
      "the ask forwarded for the tool call",
    );
    const heldLine = h.readLog().match(/ask_tool_output_held/);
    assert.ok(heldLine, "the tool result was held, not returned at once");
    assert.equal(
      h.serverSeen.filter(
        (e) =>
          e.type === "conversation.item.create" &&
          e.item?.type === "function_call_output",
      ).length,
      0,
      "no tool result reaches the server before the answer",
    );

    h.sendParent({ type: "answer", id: "call_ask_1", text: ANSWER_TEXT });
    await h.waitFor(
      () =>
        h.serverSeen.some(
          (e) =>
            e.type === "conversation.item.create" &&
            e.item?.type === "function_call_output" &&
            e.item?.call_id === "call_ask_1",
        ),
      "the tool result carrying the answer",
    );
    const toolOutput = h.serverSeen.find(
      (e) =>
        e.type === "conversation.item.create" &&
        e.item?.type === "function_call_output" &&
        e.item?.call_id === "call_ask_1",
    );
    assert.match(
      toolOutput.item.output,
      /Проверила, всё в порядке\./,
      "the tool result carries Braid's answer text",
    );
    assert.match(
      toolOutput.item.output,
      /word for word/,
      "the tool result asks for the answer to be said as it is",
    );

    // The continuation of the tool call is the answer, and the answer text
    // matches the promise pattern: with the guard it must not ask again.
    await h.waitFor(
      () =>
        h
          .logLines("assistant_transcript")
          .some((line) => line.includes(ANSWER_TEXT)) &&
        /resp_cont_1/.test(h.readLog()),
      "the relayed answer",
    );
    await sleep(150);
    assert.equal(
      h.asks().length,
      1,
      "one ask for the turn and no second ask after the answer",
    );
    assert.equal(h.logLines("fallback_ask").length, 0, "no fallback ask");
    assert.equal(
      h.logLines("promise_without_call").length,
      0,
      "the answer relay is not read as a promise without a call",
    );
    const released = h.readLog().match(/ask_tool_output_released[^\n]*/)?.[0];
    assert.ok(released, "the held tool result was released");
    assert.match(released, /"reason":"answer"/);
  } finally {
    await h.close();
  }
});

test("a status notice releases the held tool result as still working, and a late answer takes the follow-up path", async () => {
  const h = await startHarness({ mode: "tool-ask" });
  try {
    await h.waitFor(
      () => h.asks().some((m) => m.id === "call_ask_1"),
      "the ask forwarded for the tool call",
    );
    h.sendParent({ type: "notice", id: "call_ask_1" });
    await h.waitFor(
      () =>
        h.serverSeen.some(
          (e) =>
            e.type === "conversation.item.create" &&
            e.item?.type === "function_call_output" &&
            e.item?.call_id === "call_ask_1",
        ),
      "the still-working tool result released by the notice",
    );
    const released = h.serverSeen.find(
      (e) =>
        e.type === "conversation.item.create" &&
        e.item?.type === "function_call_output" &&
        e.item?.call_id === "call_ask_1",
    );
    assert.match(released.item.output, /still working on the answer/);
    const releasedLine = h
      .readLog()
      .match(/ask_tool_output_released[^\n]*/)?.[0];
    assert.ok(releasedLine, "the release was logged");
    assert.match(releasedLine, /"reason":"notice"/);
    assert.match(releasedLine, /"with_answer":false/);
    // The notice was consumed as the tool result, not queued as a status
    // follow-up.
    assert.equal(
      h.serverSeen.filter(
        (e) =>
          e.type === "conversation.item.create" &&
          e.item?.type === "message" &&
          e.item?.role === "system",
      ).length,
      0,
      "no separate notice item while the tool result is released",
    );

    // The answer arrives after the turn was released: it takes the follow-up
    // path, and its item is confirmed before the response is requested.
    h.sendParent({ type: "answer", id: "call_ask_1", text: ANSWER_TEXT });
    await h.waitFor(
      () => h.logLines("followup_requested").length > 0,
      "the follow-up response request for the late answer",
    );
    assert.deepEqual(
      h.order.slice(0, 2),
      ["system_item_confirmed", "relay_response_create"],
      "the response is requested only after the answer item entered the conversation",
    );
    const relayCreate = h.serverSeen.find(
      (e) => e.type === "response.create" && e.response?.instructions,
    );
    assert.match(
      relayCreate.response.instructions,
      new RegExp(ANSWER_TEXT.replace(/\./g, "\\.")),
    );
    await h.waitFor(
      () => /resp_relay_1/.test(h.readLog()),
      "the relayed answer response",
    );
    await sleep(150);
    assert.equal(h.asks().length, 1, "no second ask after the answer");
    assert.equal(h.logLines("fallback_ask").length, 0, "no fallback ask");
  } finally {
    await h.close();
  }
});

test("a first-turn promise with no tool call still asks once, and the answer relay is requested only after its item lands", async () => {
  const h = await startHarness({
    mode: "promise-only",
    relayText: "Проверю и скажу.",
  });
  try {
    await h.waitFor(
      () =>
        h.asks().some((m) => m.id.startsWith("fallback_")) &&
        h
          .logLines("promise_without_call")
          .some((line) => line.includes('"verdict":"asked"')),
      "the fallback ask for the promise without a call",
    );
    const fallbackAsk = h.asks().find((m) => m.id.startsWith("fallback_"));
    assert.equal(fallbackAsk.request, CALLER_TEXT);
    assert.equal(h.asks().length, 1, "exactly one ask for the first turn");

    h.sendParent({ type: "answer", id: fallbackAsk.id, text: ANSWER_TEXT });
    await h.waitFor(
      () => (h.logLines("followup_requested").length ?? 0) > 0,
      "the follow-up response request after the answer",
    );
    assert.deepEqual(
      h.order.slice(0, 2),
      ["system_item_confirmed", "relay_response_create"],
      "the response is requested only after the answer item entered the conversation",
    );
    const relayCreate = h.serverSeen.find(
      (e) => e.type === "response.create" && e.response?.instructions,
    );
    assert.match(
      relayCreate.response.instructions,
      /Проверила, всё в порядке\./,
      "the relay instruction carries the answer text",
    );

    // The relay line matches the promise pattern; it is an answer relay, so
    // it must not be read as a promise without a call.
    await h.waitFor(
      () =>
        /resp_relay_1/.test(h.readLog()) && /response_done/.test(h.readLog()),
      "the relay response",
    );
    await sleep(200);
    assert.equal(
      h.logLines("promise_without_call").length,
      1,
      "only the first-turn promise is checked, not the answer relay",
    );
    assert.equal(h.asks().length, 1, "no second ask after the answer");
  } finally {
    await h.close();
  }
});

test("a second caller turn committed while ask_braid's tool result is held is answered after the release", async () => {
  const h = await startHarness({
    mode: "tool-ask",
    twoTurns: true,
    ignoreWhileToolPending: true,
  });
  try {
    await h.waitFor(
      () => h.asks().some((m) => m.id === "call_ask_1"),
      "the ask forwarded for the first tool call",
    );
    await h.waitFor(
      () =>
        h.serverSeen.filter((e) => e.type === "input_audio_buffer.commit")
          .length === 2,
      "the second caller turn committed inside the hold",
    );
    assert.match(h.readLog(), /ask_tool_output_held/);
    h.sendParent({ type: "answer", id: "call_ask_1", text: ANSWER_TEXT });
    await h.waitFor(
      () =>
        h
          .logLines("assistant_transcript")
          .some((line) => line.includes(SECOND_ANSWER_TEXT)),
      "the second caller turn's answer",
      4000,
    );
    await sleep(200);
    const transcripts = h
      .logLines("assistant_transcript")
      .map((line) => JSON.parse(line.slice(line.indexOf("{"))).text);
    assert.ok(
      transcripts.some((text) => text.includes(ANSWER_TEXT)),
      "the continuation spoke the held answer",
    );
    assert.equal(
      transcripts.filter((text) => text === SECOND_ANSWER_TEXT).length,
      1,
      "the second caller turn was answered exactly once",
    );
    assert.equal(
      h.ignoredResponseCreates.length,
      0,
      "no reply request was sent while the tool result was held",
    );
    assert.equal(
      h.logLines("turn_response_requested").length,
      2,
      "one reply request per caller turn",
    );
    assert.equal(h.asks().length, 1, "no extra ask for the second turn");
  } finally {
    await h.close();
  }
});

test("two caller turns answered normally each request one response and none is duplicated", async () => {
  const h = await startHarness({ mode: "plain", twoTurns: true });
  try {
    await h.waitFor(
      () =>
        h
          .logLines("assistant_transcript")
          .some((line) => line.includes(SECOND_ANSWER_TEXT)),
      "the second caller turn's answer",
    );
    await sleep(200);
    assert.equal(
      h.serverSeen.filter((e) => e.type === "response.create").length,
      2,
      "one response.create per committed caller turn",
    );
    assert.equal(
      h.logLines("turn_response_requested").length,
      2,
      "one reply request per caller turn",
    );
    assert.equal(
      h.logLines("turn_response_deferred").length,
      0,
      "nothing was deferred when no tool result was held",
    );
    assert.equal(h.asks().length, 0, "no ask for plain answers");
  } finally {
    await h.close();
  }
});
