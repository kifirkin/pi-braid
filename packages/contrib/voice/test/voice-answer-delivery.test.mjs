// Answer delivery: the ask_braid tool result stays open until Braid's answer
// arrives, the answer is spoken by the continuation of that tool call, and a
// response that relays an answer is never read as a promise-without-call. One
// mock Fish WebSocket drives the real voice client through the live event
// order; no network, no audio devices.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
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

/**
 * 0.2 s lead-in silence, then one 0.45 s tone and 0.9 s silence.
 */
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

/**
 * One 0.45 s turn that commits, then a 1.2 s gap and a 0.15 s turn too short
 * to commit: the second turn opens, clears as too short, and leaves a window
 * of silence afterwards.
 */
function makeShortSecondTurnInput(file) {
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
      silence(1.2),
      tone(0.15),
      silence(0.9),
    ]),
  );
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
 * `fillerAfterRelease` delivers a server filler response.created after the
 * tool result release and its zero-token response.done later;
 * `systemConfirmDelayMs` delays the confirmation of a system message item.
 */
async function startHarness({
  mode,
  continuationText = ANSWER_TEXT,
  relayText = ANSWER_TEXT,
  twoTurns = false,
  shortSecondTurn = false,
  ignoreWhileToolPending = false,
  fillerAfterRelease = false,
  systemConfirmDelayMs = 0,
  askHoldMs = null,
  controllerMode = false,
} = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "voice-answer-delivery-"));
  const inputFile = join(tmp, "input.raw");
  if (shortSecondTurn) makeShortSecondTurnInput(inputFile);
  else if (twoTurns) makeTwoTurnInput(inputFile);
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
        const turn = {
          id: `item_turn_${turnCommitCount}`,
          text: turnCommitCount === 1 ? CALLER_TEXT : SECOND_CALLER_TEXT,
        };
        if (controllerMode) {
          // No turn response is requested in controller mode; the server still
          // commits the item and delivers the transcription on its own.
          sendOn(s, {
            type: "input_audio_buffer.committed",
            item_id: turn.id,
          });
          setTimeout(() => {
            sendOn(s, {
              type: "conversation.item.input_audio_transcription.completed",
              item_id: turn.id,
              transcript: turn.text,
            });
          }, 30).unref?.();
        } else {
          pendingTurnItems.push(turn);
          sendOn(s, {
            type: "input_audio_buffer.committed",
            item_id: pendingTurnItems[pendingTurnItems.length - 1].id,
          });
        }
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
          if (fillerAfterRelease) {
            // A server filler response created while the tool result was
            // pending, delivered after the release: its response.created
            // arrives before the continuation and its zero-token response.done
            // finishes after it.
            const fillId = "resp_fill_1";
            sendOn(s, { type: "response.created", response: { id: fillId } });
            sendOn(s, {
              type: "response.output_audio.delta",
              response_id: fillId,
              delta: Buffer.alloc(960).toString("base64"),
            });
            sendSpoken(s, fillId, "Спасибо за терпение, всё ещё обрабатываю.");
            setTimeout(() => {
              sendOn(s, {
                type: "response.done",
                response: {
                  id: fillId,
                  status: "completed",
                  output: [{ type: "message" }],
                  usage: {
                    total_tokens: 0,
                    input_tokens: 0,
                    output_tokens: 0,
                  },
                },
              });
              order.push("filler_response_done");
            }, 1500).unref?.();
          }
          sendItemDone(s, {
            type: "function_call_output",
            call_id: item.call_id,
            output: item.output,
          });
          setTimeout(() => startContinuation(s), 60).unref?.();
        } else if (item.type === "message" && item.role === "system") {
          const confirm = () => {
            order.push("system_item_confirmed");
            sendItemDone(s, {
              type: "message",
              role: "system",
              content: item.content,
            });
          };
          if (systemConfirmDelayMs > 0)
            setTimeout(confirm, systemConfirmDelayMs).unref?.();
          else confirm();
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
  };
  if (askHoldMs == null) delete childEnv.FISH_VOICE_ASK_HOLD_MS;
  else childEnv.FISH_VOICE_ASK_HOLD_MS = String(askHoldMs);
  if (controllerMode) childEnv.FISH_VOICE_CONTROLLER_MODE = "1";
  else delete childEnv.FISH_VOICE_CONTROLLER_MODE;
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
    serverEmit: (event) => {
      if (sock) sendOn(sock, event);
    },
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

test("the default ask hold clears the plugin's 12 s notice step", async () => {
  const h = await startHarness({ mode: "tool-ask" });
  try {
    await h.waitFor(
      () => h.asks().some((m) => m.id === "call_ask_1"),
      "the ask forwarded for the tool call",
    );
    const heldLine = h.readLog().match(/ask_tool_output_held[^\n]*/)?.[0];
    assert.ok(heldLine, "the tool result was held");
    const held = JSON.parse(heldLine.slice(heldLine.indexOf("{")));
    assert.ok(
      held.hold_ms > 12000,
      `the hold cap ${held.hold_ms} ms must leave room for the 12 s notice`,
    );
  } finally {
    await h.close();
  }
});

test("a notice releases the held tool result before a shorter hold cap fires", async () => {
  const h = await startHarness({ mode: "tool-ask", askHoldMs: 600 });
  try {
    await h.waitFor(
      () => h.asks().some((m) => m.id === "call_ask_1"),
      "the ask forwarded for the tool call",
    );
    assert.match(h.readLog(), /"hold_ms":600/);
    await sleep(250);
    assert.doesNotMatch(
      h.readLog(),
      /ask_tool_output_released/,
      "the hold is still open before its timeout",
    );
    h.sendParent({ type: "notice", id: "call_ask_1" });
    await h.waitFor(
      () => /ask_tool_output_released/.test(h.readLog()),
      "the notice release",
    );
    await sleep(600);
    const releases = h.readLog().match(/ask_tool_output_released[^\n]*/g) ?? [];
    assert.equal(releases.length, 1, "exactly one release");
    assert.match(releases[0], /"reason":"notice"/);
    assert.doesNotMatch(releases[0], /"reason":"timeout"/);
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

test("a filler response delivered after the release does not take the held-relay mark", async () => {
  const h = await startHarness({ mode: "tool-ask", fillerAfterRelease: true });
  try {
    await h.waitFor(
      () => h.asks().some((m) => m.id === "call_ask_1"),
      "the ask forwarded for the tool call",
    );
    h.sendParent({ type: "answer", id: "call_ask_1", text: ANSWER_TEXT });
    await h.waitFor(
      () =>
        / reply_priority_release /.test(h.readLog()) &&
        / response_done .*"response_id":"resp_fill_1"/.test(h.readLog()),
      "the reply hold release and the filler finishing",
    );
    const lines = h.readLog().split("\n");
    const indexOf = (re) => lines.findIndex((line) => re.test(line));
    const continuationDone = indexOf(
      / response_done .*"response_id":"resp_cont_1"/,
    );
    const releasedAt = indexOf(/ reply_priority_release /);
    const fillerDone = indexOf(/ response_done .*"response_id":"resp_fill_1"/);
    assert.ok(continuationDone >= 0, "the continuation finished");
    assert.ok(releasedAt >= 0, "the reply hold was released");
    assert.ok(fillerDone >= 0, "the filler finished");
    assert.ok(
      continuationDone < releasedAt,
      "the reply hold was released after the continuation, not before it",
    );
    assert.ok(
      releasedAt < fillerDone,
      "the reply hold was released before the late filler finished",
    );
    assert.equal(
      /held_relay_matched .*"response_id":"resp_fill_1"/.test(h.readLog()),
      false,
      "the zero-token filler is not matched as the continuation",
    );
    assert.match(
      h.readLog(),
      /held_relay_matched\s+\{"response_id":"resp_cont_1"\}/,
      "the continuation is matched to the released tool result",
    );
    await sleep(150);
    assert.equal(h.asks().length, 1, "no second ask after the answer");
    assert.equal(h.logLines("promise_without_call").length, 0);
    assert.equal(h.logLines("fallback_ask").length, 0);
  } finally {
    await h.close();
  }
});

test("a follow-up queued while the caller speaks starts once the turn clears", async () => {
  const h = await startHarness({
    mode: "plain",
    shortSecondTurn: true,
    systemConfirmDelayMs: 500,
  });
  try {
    await h.waitFor(
      () => h.logLines("response_done").length >= 1,
      "the first turn's answer",
    );
    assert.equal(h.logLines("followup_requested").length, 0);
    h.sendParent({ type: "notice", id: "call_note_1" });
    await h.waitFor(
      () => h.logLines("turn_start").length >= 2,
      "the short second turn to open",
    );
    await h.waitFor(
      () => h.order.includes("system_item_confirmed"),
      "the status item confirmed while the caller is speaking",
    );
    assert.equal(
      h.logLines("followup_requested").length,
      0,
      "no follow-up response while the caller is speaking",
    );
    await h.waitFor(
      () => h.logLines("turn_cleared").length >= 1,
      "the short turn to clear",
    );
    // The clear itself starts the follow-up; the relay item grace timer is
    // 1.5 s away, so a follow-up that waited for it would miss this window.
    await h.waitFor(
      () => h.logLines("followup_requested").length >= 1,
      "the follow-up requested right after the turn cleared",
      400,
    );
    const creates = h.serverSeen.filter(
      (e) => e.type === "response.create" && e.response?.instructions,
    );
    assert.match(
      creates[creates.length - 1].response.instructions,
      /still working on the answer/,
    );
    await sleep(150);
    assert.equal(
      h.logLines("turn_response_requested").length,
      1,
      "only the committed caller turn requested a reply",
    );
  } finally {
    await h.close();
  }
});

test("an ask_braid call is mapped to its turn item when the caller transcript lands after it", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "voice-late-transcript-"));
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => wss.once("listening", resolve));
  const port = wss.address().port;
  const sockets = [];
  const serverSeen = [];
  wss.on("connection", (s) => {
    sockets.push(s);
    const send = (event) => s.send(JSON.stringify(event));
    s.on("message", (raw) => {
      const event = JSON.parse(raw.toString());
      serverSeen.push(event);
      if (event.type === "session.update") {
        send({ type: "session.created", session: { id: "s_late" } });
        send({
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
      } else if (event.type === "conversation.item.create") {
        const item = event.item ?? {};
        if (item.type === "function_call_output") {
          const itemId = `item_out_${item.call_id}`;
          send({
            type: "conversation.item.added",
            item: {
              id: itemId,
              type: "function_call_output",
              call_id: item.call_id,
              output: item.output,
            },
          });
          send({
            type: "conversation.item.done",
            item: {
              id: itemId,
              type: "function_call_output",
              call_id: item.call_id,
              output: item.output,
            },
          });
          const rid = "resp_cont_late";
          send({ type: "response.created", response: { id: rid } });
          send({
            type: "response.output_audio.delta",
            response_id: rid,
            delta: Buffer.alloc(960).toString("base64"),
          });
          send({
            type: "response.output_audio_transcript.done",
            response_id: rid,
            transcript: ANSWER_TEXT,
          });
          send({
            type: "response.done",
            response: {
              id: rid,
              status: "completed",
              output: [{ type: "message" }],
              usage: { total_tokens: 900 },
            },
          });
        }
      }
    });
  });
  const logFile = join(tmp, "fish-voice.log");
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
      FISH_VOICE_TURN_MODE: "auto",
      FISH_VOICE_SPK: "0",
      FISH_VOICE_ADDRESSEE: "off",
      FISH_VOICE_SYSTEMONE: "off",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const ipc = [];
  let stdoutBuf = "";
  child.stdout.on("data", (d) => {
    stdoutBuf += d.toString();
    let idx;
    while ((idx = stdoutBuf.indexOf("\n")) >= 0) {
      const line = stdoutBuf.slice(0, idx);
      stdoutBuf = stdoutBuf.slice(idx + 1);
      try {
        const msg = JSON.parse(line);
        if (msg && typeof msg.type === "string") ipc.push(msg);
      } catch {}
    }
  });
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
    throw new Error(`timeout waiting for ${what}\nlog:\n${readLog()}`);
  }
  try {
    await waitFor(() => readLog().includes("session_updated"), "session ready");
    const sock = sockets[0];
    const send = (event) => sock.send(JSON.stringify(event));
    send({ type: "input_audio_buffer.committed", item_id: "item_turn_a" });
    send({ type: "response.created", response: { id: "resp_turn_a" } });
    send({
      type: "response.output_audio.delta",
      response_id: "resp_turn_a",
      delta: Buffer.alloc(960).toString("base64"),
    });
    send({
      type: "response.function_call_arguments.done",
      response_id: "resp_turn_a",
      call_id: "call_late",
      name: "ask_braid",
      arguments: JSON.stringify({ request: ASK_REQUEST }),
    });
    send({
      type: "response.done",
      response: {
        id: "resp_turn_a",
        status: "completed",
        output: [
          { type: "message" },
          { type: "function_call", name: "ask_braid", call_id: "call_late" },
        ],
      },
    });
    await waitFor(
      () => ipc.some((m) => m.type === "ask" && m.id === "call_late"),
      "the ask forwarded for the tool call",
    );
    // The caller transcript lands after the function call, the live automatic
    // VAD order.
    send({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item_turn_a",
      transcript: CALLER_TEXT,
    });
    child.stdin.write(
      JSON.stringify({ type: "answer", id: "call_late", text: ANSWER_TEXT }) +
        "\n",
    );
    await waitFor(
      () => / answer_received /.test(readLog()),
      "the answer recorded",
    );
    const answerLine = readLog()
      .split("\n")
      .find((line) => / answer_received /.test(line));
    const answerData = JSON.parse(answerLine.slice(answerLine.indexOf("{")));
    assert.equal(
      answerData.item_id,
      "item_turn_a",
      "the answer is tied to the call's own turn item",
    );
    await waitFor(
      () => / response_done .*"response_id":"resp_cont_late"/.test(readLog()),
      "the continuation finished",
    );
    await sleep(200);
    assert.equal(
      ipc.filter((m) => m.type === "ask").length,
      1,
      "no second ask after the answer",
    );
    assert.equal(/ promise_without_call /.test(readLog()), false);
    assert.equal(/ fallback_ask /.test(readLog()), false);
    assert.equal(
      serverSeen.filter((e) => e.type === "response.create").length,
      0,
      "automatic VAD sends no turn response.create",
    );
  } finally {
    try {
      child.kill("SIGKILL");
    } catch {}
    for (const s of sockets) {
      try {
        s.terminate();
      } catch {}
    }
    wss.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ── Controller mode: single brain, verbatim replies, durable followups ──────

const SAY_TEXT = "Готово: отчёт сохранён.";

/**
 * Scripted mock Fish WebSocket for controller-mode tests: multiple
 * connections across reconnects, relay responses answered automatically by
 * echoing the quoted text from the instruction, or held when autoComplete is
 * off so a test can drop the socket mid-delivery. No audio, no network.
 */
async function startControllerHarness(
  t,
  { turnMode = "manual", envExtra = {}, autoComplete = true } = {},
) {
  const tmp = mkdtempSync(join(tmpdir(), "voice-controller-mode-"));
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => wss.once("listening", resolve));
  const port = wss.address().port;
  const conns = [];
  const sockets = [];
  const ipcSeen = [];
  let sock = null;
  let itemCount = 0;
  let responseCount = 0;
  let autoCompleteResponses = autoComplete;

  const sendOn = (s, event) => {
    try {
      s.send(JSON.stringify(event));
    } catch {}
  };
  const sendItemDone = (s, item) => {
    const id = `item_${++itemCount}`;
    sendOn(s, { type: "conversation.item.added", item: { id, ...item } });
    sendOn(s, { type: "conversation.item.done", item: { id, ...item } });
    return id;
  };
  const quotedTexts = (instructions) =>
    [...String(instructions ?? "").matchAll(/«([^»]*)»/g)].map((m) => m[1]);

  wss.on("connection", (s) => {
    sock = s;
    const conn = {
      index: conns.length,
      sock: s,
      openedAt: Date.now(),
      closed: null,
      events: [],
      responseCreates: [],
      sessionUpdate: null,
      responseDoneCount: 0,
    };
    conns.push(conn);
    sockets.push(s);
    s.on("close", (code, reasonBuf) => {
      conn.closed = {
        code,
        reason: reasonBuf?.toString?.() ?? "",
        at: Date.now(),
      };
    });
    s.on("message", (raw) => {
      const event = JSON.parse(raw.toString());
      conn.events.push(event);
      if (event.type === "session.update") {
        conn.sessionUpdate = event.session;
        sendOn(s, {
          type: "session.created",
          session: { id: `s_ctrl_${conn.index}` },
        });
        sendOn(s, {
          type: "session.updated",
          session: {
            tools: event.session?.tools ?? [],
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
        } else if (item.type === "function_call_output") {
          sendItemDone(s, {
            type: "function_call_output",
            call_id: item.call_id,
            output: item.output,
          });
        }
      } else if (event.type === "response.create") {
        conn.responseCreates.push(event);
        if (!autoCompleteResponses) return;
        const instructions = event.response?.instructions ?? "";
        const texts = quotedTexts(instructions);
        const transcript = texts.length ? texts.join(" ") : "Здравствуйте.";
        const rid = `resp_ctrl_${++responseCount}`;
        sendOn(s, { type: "response.created", response: { id: rid } });
        sendOn(s, {
          type: "response.output_audio.delta",
          response_id: rid,
          delta: Buffer.alloc(960).toString("base64"),
        });
        sendOn(s, {
          type: "response.output_audio_transcript.done",
          response_id: rid,
          transcript,
        });
        sendOn(s, {
          type: "response.done",
          response: {
            id: rid,
            status: "completed",
            output: [{ type: "message" }],
            usage: { total_tokens: 400 },
          },
        });
        conn.responseDoneCount += 1;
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
    FISH_VOICE_TRACE: "off",
    FISH_VOICE_TURN_MODE: turnMode,
    FISH_VOICE_SPK: "0",
    FISH_VOICE_SPK_OVERRIDE: "owner",
    FISH_VOICE_SYSTEMONE: "off",
    FISH_VOICE_ADDRESSEE: "off",
    FISH_VOICE_ADDRESSEE_ARM: "rule",
    FISH_VOICE_CONTROLLER_MODE: "1",
    FISH_VOICE_CREDIT_GUARD: "off",
    AGENT_ZERO_API_KEY_P0: "",
    TYPESAFE_API_KEY: "",
    ...envExtra,
  };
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
    tmp,
    child,
    childEnv,
    conns,
    ipcSeen,
    sendParent: (msg) => child.stdin.write(JSON.stringify(msg) + "\n"),
    asks: () => ipcSeen.filter((m) => m.type === "ask"),
    logLines: (kind) =>
      readLog()
        .split("\n")
        .filter((line) => new RegExp(` ${kind}\\b`).test(line)),
    readLog,
    transcriptRows,
    waitFor,
    serverEmit: (event) => {
      const target = sock ?? conns.at(-1)?.sock;
      if (target) sendOn(target, event);
    },
    closeSocket: (code = 1006, reason = "network_drop") => {
      const target = sock ?? conns.at(-1)?.sock;
      if (!target) return;
      if (code === 1006) {
        try {
          target.terminate();
        } catch {}
      } else {
        try {
          target.close(code, reason);
        } catch {
          try {
            target.terminate();
          } catch {}
        }
      }
    },
    setAutoComplete: (value) => {
      autoCompleteResponses = value;
    },
    systemItems: (conn = conns.at(-1)) =>
      conn
        ? conn.events.filter(
            (e) =>
              e.type === "conversation.item.create" &&
              e.item?.type === "message" &&
              e.item?.role === "system",
          )
        : [],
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
      try {
        wss.close();
      } catch {}
      rmSync(tmp, { recursive: true, force: true });
      void t;
    },
  };
}

async function startFakeWallet(t) {
  const wallet = { credit: 2.0, hits: 0, userId: "controller-user" };
  const server = http.createServer((req, res) => {
    if (req.url === "/apikey/self") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ team_id: wallet.userId }));
      return;
    }
    if (req.url === `/wallet/${wallet.userId}/api-credit`) {
      wallet.hits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ available_credit: wallet.credit }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return {
    wallet,
    base: `http://127.0.0.1:${server.address().port}`,
    userId: wallet.userId,
  };
}

test("controller mode: one caller turn asks once, creates no persona response, and the parent answer is spoken verbatim", async () => {
  const h = await startHarness({
    mode: "plain",
    controllerMode: true,
    relayText: ANSWER_TEXT,
  });
  try {
    await h.waitFor(() => h.asks().length === 1, "the single controller ask");
    const ask = h.asks()[0];
    assert.equal(ask.id, "controller_item_turn_1");
    assert.equal(ask.request, CALLER_TEXT);
    const sessionUpdate = h.serverSeen.find((e) => e.type === "session.update");
    assert.deepEqual(
      sessionUpdate.session.tools,
      [],
      "no tools in controller mode",
    );
    assert.match(sessionUpdate.session.instructions, /voice relay/i);
    assert.doesNotMatch(
      sessionUpdate.session.instructions,
      /Bridget|ask_braid/,
    );
    await sleep(150);
    assert.equal(
      h.serverSeen.filter((e) => e.type === "response.create").length,
      0,
      "no persona response is requested before the parent answers",
    );
    assert.equal(h.logLines("assistant_transcript").length, 0);
    assert.equal(h.logLines("fallback_ask").length, 0);

    h.sendParent({ type: "answer", id: ask.id, text: ANSWER_TEXT });
    await h.waitFor(
      () => h.serverSeen.some((e) => e.type === "response.create"),
      "the verbatim relay response request",
    );
    const relay = h.serverSeen.find((e) => e.type === "response.create");
    const instructions = relay.response.instructions;
    assert.match(instructions, /«Проверила, всё в порядке\.»/);
    assert.match(instructions, /word for word/);
    assert.doesNotMatch(instructions, /one to three short spoken sentences/);
    assert.doesNotMatch(
      instructions,
      /Braid's answer to the caller's request:/,
    );
    const systemItems = h.serverSeen
      .filter(
        (e) =>
          e.type === "conversation.item.create" &&
          e.item?.type === "message" &&
          e.item?.role === "system",
      )
      .map((e) => JSON.stringify(e.item.content));
    assert.ok(
      systemItems.some(
        (text) => text.includes(ANSWER_TEXT) && /verbatim/i.test(text),
      ),
      "the system item asks for the exact quoted answer",
    );
    await h.waitFor(
      () =>
        h.logLines("assistant_transcript").some((l) => l.includes(ANSWER_TEXT)),
      "the relayed answer transcript",
    );
    await sleep(150);
    assert.equal(h.asks().length, 1, "one ask for the caller turn");
    assert.equal(h.logLines("fallback_ask").length, 0);
    assert.equal(h.logLines("promise_without_call").length, 0);
    assert.equal(
      h.serverSeen.filter((e) => e.type === "response.create").length,
      1,
      "exactly one relay response request",
    );
  } finally {
    await h.close();
  }
});

test("controller mode: a relay line matching the promise pattern never asks again, and a stray ask_braid call is ignored", async () => {
  const h = await startHarness({
    mode: "plain",
    controllerMode: true,
    relayText: "Сейчас проверю у Braid.",
  });
  try {
    await h.waitFor(() => h.asks().length === 1, "controller ask");
    const ask = h.asks()[0];
    h.sendParent({ type: "answer", id: ask.id, text: ANSWER_TEXT });
    await h.waitFor(
      () =>
        h
          .logLines("assistant_transcript")
          .some((l) => l.includes("Сейчас проверю у Braid.")),
      "the promise-shaped relay transcript",
    );
    await sleep(150);
    assert.equal(h.asks().length, 1, "no fallback ask from relay speech");
    assert.equal(h.logLines("fallback_ask").length, 0);
    assert.equal(h.logLines("promise_without_call").length, 0);

    h.serverEmit({
      type: "response.function_call_arguments.done",
      response_id: "resp_stray",
      call_id: "call_stray",
      name: "ask_braid",
      arguments: JSON.stringify({ request: "echo" }),
    });
    await h.waitFor(
      () => h.logLines("function_call_ignored").length === 1,
      "the stray ask_braid call ignored",
    );
    await sleep(100);
    assert.equal(h.asks().length, 1, "the model cannot emit a new ask");
    const toolOutput = h.serverSeen.find(
      (e) =>
        e.type === "conversation.item.create" &&
        e.item?.type === "function_call_output" &&
        e.item?.call_id === "call_stray",
    );
    assert.ok(toolOutput, "the stray call gets a refusal tool result");
    assert.match(toolOutput.item.output, /Tools are disabled/);
  } finally {
    await h.close();
  }
});

test("controller mode: undelivered answer and say are requeued on socket close and spoken exactly once after reconnect", async () => {
  const h = await startControllerHarness(undefined, {
    turnMode: "manual",
    autoComplete: true,
  });
  try {
    h.serverEmit({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item_r1",
      transcript: "Бри, который час?",
    });
    await h.waitFor(() => h.asks().length === 1, "controller ask");
    const ask = h.asks()[0];
    assert.equal(ask.id, "controller_item_r1");

    h.setAutoComplete(false);
    h.sendParent({ type: "answer", id: ask.id, text: ANSWER_TEXT });
    h.sendParent({ type: "say", id: "say_r1", text: SAY_TEXT });
    await h.waitFor(
      () => h.conns[0].responseCreates.length === 1,
      "first relay response create before the drop",
    );
    h.setAutoComplete(true);
    h.closeSocket(1006, "network_drop");

    await h.waitFor(
      () => h.conns.length >= 2 && h.conns[1].sessionUpdate !== null,
      "second connection ready",
      10000,
    );
    await h.waitFor(
      () =>
        h
          .logLines("assistant_transcript")
          .some((l) => l.includes(ANSWER_TEXT)) &&
        h.logLines("assistant_transcript").some((l) => l.includes(SAY_TEXT)),
      "both texts spoken after reconnect",
      8000,
    );
    await sleep(200);
    const requeued = h
      .logLines("followup_requeued")
      .map((line) => JSON.parse(line.slice(line.indexOf("{"))));
    assert.ok(
      requeued.some((entry) => entry.ids.includes(ask.id)),
      "the unfinished answer was requeued",
    );
    assert.equal(h.conns[1].responseCreates.length, 1);
    const instructions = h.conns[1].responseCreates[0].response.instructions;
    assert.ok(instructions.includes(ANSWER_TEXT));
    assert.ok(instructions.includes(SAY_TEXT));
    assert.match(instructions, /word for word/);
    const rows = h.transcriptRows();
    assert.equal(
      rows.filter(
        (row) => row.role === "assistant" && row.text.includes(ANSWER_TEXT),
      ).length,
      1,
      "the answer is spoken exactly once",
    );
    assert.equal(
      rows.filter(
        (row) => row.role === "assistant" && row.text.includes(SAY_TEXT),
      ).length,
      1,
      "the say is spoken exactly once",
    );

    // A later reconnect after the completed delivery must not re-speak either.
    h.closeSocket(1006, "second_drop");
    await h.waitFor(
      () => h.conns.length >= 3 && h.conns[2].sessionUpdate !== null,
      "third connection ready",
      10000,
    );
    await sleep(350);
    assert.equal(
      h.conns[2].responseCreates.length,
      0,
      "completed followups are not requeued on a later reconnect",
    );
    assert.equal(
      h
        .transcriptRows()
        .filter(
          (row) => row.role === "assistant" && row.text.includes(ANSWER_TEXT),
        ).length,
      1,
    );
    assert.equal(h.asks().length, 1);
  } finally {
    await h.close();
  }
});

test(
  "controller mode: a say queued during the max-session cooldown is spoken once after resume",
  { timeout: 25000 },
  async (t) => {
    const wallet = await startFakeWallet(t);
    const h = await startControllerHarness(t, {
      turnMode: "manual",
      envExtra: {
        FISH_VOICE_CREDIT_GUARD: "on",
        FISH_VOICE_CREDIT_API_BASE: wallet.base,
        FISH_VOICE_CREDIT_USER_ID: wallet.userId,
        FISH_VOICE_CREDIT_POLL_MS: "150",
        FISH_VOICE_CREDIT_RECHECK_MS: "10000",
        FISH_VOICE_CREDIT_FAIL_LIMIT: "6",
        FISH_VOICE_MIN_CREDIT_USD: "0.5",
        FISH_VOICE_DAILY_MAX_SPEND_USD: "10",
        FISH_VOICE_MAX_SESSION_SEC: "1",
        FISH_VOICE_SESSION_COOLDOWN_SEC: "1",
      },
    });
    try {
      await h.waitFor(
        () => h.conns[0].closed !== null,
        "max session close",
        6000,
      );
      assert.equal(h.conns[0].closed.code, 1000);
      assert.equal(h.conns[0].closed.reason, "max_session");
      assert.ok(h.logLines("max_session_close").length >= 1);
      await h.waitFor(
        () =>
          h.ipcSeen.some((m) => m.type === "guard" && m.phase === "blocked"),
        "guard blocked IPC",
      );

      h.sendParent({ type: "say", id: "say_cool", text: SAY_TEXT });
      await h.waitFor(
        () => h.logLines("say").some((l) => l.includes("say_cool")),
        "say queued while blocked",
      );
      await sleep(250);
      assert.equal(h.conns.length, 1, "no reconnect during the cooldown");
      assert.equal(
        h.logLines("assistant_transcript").length,
        0,
        "nothing is spoken while blocked",
      );

      await h.waitFor(
        () => h.conns.length >= 2 && h.conns[1].responseCreates.length >= 1,
        "the queued say flushed after resume",
        8000,
      );
      await h.waitFor(
        () =>
          h.logLines("assistant_transcript").some((l) => l.includes(SAY_TEXT)),
        "the say spoken after cooldown",
      );
      await sleep(200);
      const instructions = h.conns[1].responseCreates[0].response.instructions;
      assert.ok(instructions.includes(SAY_TEXT));
      assert.match(instructions, /word for word/);
      assert.equal(
        h
          .transcriptRows()
          .filter(
            (row) => row.role === "assistant" && row.text.includes(SAY_TEXT),
          ).length,
        1,
      );
    } finally {
      await h.close();
    }
  },
);

test(
  "controller mode: an answer arriving while idle wakes the socket and is spoken once",
  { timeout: 20000 },
  async (t) => {
    const h = await startControllerHarness(t, {
      turnMode: "manual",
      envExtra: { FISH_VOICE_IDLE_DISCONNECT_MS: "1200" },
    });
    try {
      await h.waitFor(
        () => h.logLines("idle_disconnect").length >= 1,
        "idle disconnect log",
        6000,
      );
      await h.waitFor(
        () => h.conns[0].closed !== null,
        "idle socket closed",
        3000,
      );
      assert.equal(h.conns[0].closed.code, 1000);
      assert.equal(h.conns[0].closed.reason, "idle_timeout");

      h.sendParent({ type: "answer", id: "late_1", text: ANSWER_TEXT });
      await h.waitFor(
        () => h.conns.length >= 2 && h.conns[1].responseCreates.length >= 1,
        "answer wakes the idle socket",
        6000,
      );
      await h.waitFor(
        () =>
          h
            .logLines("assistant_transcript")
            .some((l) => l.includes(ANSWER_TEXT)),
        "answer spoken after idle wake",
      );
      assert.match(h.logLines("idle_wake")[0], /"reason":"parent_answer"/);
      await sleep(150);
      assert.equal(
        h
          .transcriptRows()
          .filter(
            (row) => row.role === "assistant" && row.text.includes(ANSWER_TEXT),
          ).length,
        1,
      );
    } finally {
      await h.close();
    }
  },
);

test("controller mode: session update offers no tools, disables auto responses and asks once per turn in auto VAD", async () => {
  const h = await startControllerHarness(undefined, { turnMode: "auto" });
  try {
    const update = h.conns[0].sessionUpdate;
    assert.deepEqual(update.tools, []);
    assert.equal(update.audio.input.turn_detection.create_response, false);
    assert.match(update.instructions, /voice relay/i);
    assert.doesNotMatch(update.instructions, /Bridget|ask_braid/);
    h.serverEmit({
      type: "input_audio_buffer.committed",
      item_id: "item_auto",
    });
    h.serverEmit({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item_auto",
      transcript: "Как дела?",
    });
    await h.waitFor(() => h.asks().length === 1, "auto-mode controller ask");
    assert.equal(h.asks()[0].id, "controller_item_auto");
    await sleep(150);
    assert.equal(h.conns[0].responseCreates.length, 0);
    assert.equal(h.logLines("assistant_transcript").length, 0);
  } finally {
    await h.close();
  }
});

test("controller mode: the explicit addressee gate is respected and un-cued turns ask nothing", async () => {
  const h = await startControllerHarness(undefined, {
    turnMode: "manual",
    envExtra: {
      FISH_VOICE_ADDRESSEE: "on",
      FISH_VOICE_ADDRESSEE_ARM: "rule",
    },
  });
  try {
    h.serverEmit({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item_g1",
      transcript: "открой калькулятор",
    });
    await h.waitFor(
      () => h.readLog().includes("addressee_decision"),
      "the un-cued addressee decision",
    );
    await sleep(150);
    assert.equal(h.asks().length, 0);
    h.serverEmit({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item_g2",
      transcript: "Бри, открой калькулятор",
    });
    await h.waitFor(() => h.asks().length === 1, "addressed turn asked");
    assert.equal(h.asks()[0].request, "Бри, открой калькулятор");
  } finally {
    await h.close();
  }
});
