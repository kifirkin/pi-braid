// Deterministic test of the Fish Realtime voice client against a local mock
// server: session.update shape, ask_braid ack, an active-response queue, a
// notice follow-up, fallback ask and duplicate suppression, transcript
// recording and replay on reconnect, and clean SIGTERM exit. No audio devices
// are touched.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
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

test("voice client protocol: session update, ask ack, follow-up queue, notice, fallback and duplicate suppression, replay, transcript, clean exit", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "voice-client-test-"));
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => wss.once("listening", resolve));
  const port = wss.address().port;

  const connections = [];
  const received = [];
  wss.on("connection", (sock) => {
    const conn = { sock, events: [], serverSent: [] };
    connections.push(conn);
    const send = (obj) => {
      conn.serverSent.push(obj);
      sock.send(JSON.stringify(obj));
    };
    sock.on("message", (raw) => {
      const ev = JSON.parse(raw.toString());
      conn.events.push(ev);
      received.push(ev);
      if (ev.type === "session.update") {
        send({
          type: "session.created",
          session: { id: `sess_test_${connections.length}` },
        });
        send({
          type: "session.updated",
          session: {
            tools: (ev.session.tools ?? []).map((t) => ({
              type: "function",
              name: t.name,
            })),
            fish: {
              thinking: true,
              language: "auto",
              clock: "wall",
              audio_lead_ms: 100,
              include_reasoning: false,
              no_backchannel: true,
              backchannel_strength: 0,
            },
            audio: {
              input: {
                turn_detection: ev.session.audio.input.turn_detection,
                transcription: { model: "transcribe-2-pro" },
              },
            },
          },
        });
      }
    });
  });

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
    const ipcLines = [];
    let stdoutBuf = "";
    child.stdout.on("data", (d) => {
      stdoutBuf += d.toString();
      let idx;
      while ((idx = stdoutBuf.indexOf("\n")) >= 0) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (line.trim()) ipcLines.push(JSON.parse(line));
      }
    });

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    function safeLog() {
      try {
        return readFileSync(join(tmp, "fish-voice.log"), "utf8");
      } catch {
        return "(no log)";
      }
    }
    async function waitFor(fn, what, timeoutMs = 6000) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (fn()) return;
        await sleep(25);
      }
      throw new Error(
        `timeout waiting for ${what}\nstderr: ${stderr}\nlog:\n${safeLog()}`,
      );
    }

    await waitFor(() => connections.length === 1, "first connection");
    await waitFor(
      () => received.some((e) => e.type === "session.update"),
      "session.update",
    );
    const first = connections[0];
    const sessionUpdate = first.events.find((e) => e.type === "session.update");
    assert.deepEqual(
      sessionUpdate.session.tools.map((t) => t.name),
      ["ask_braid", "get_time", "stop_voice"],
    );
    assert.equal(sessionUpdate.session.audio.input.format.rate, 24000);
    assert.equal(
      sessionUpdate.session.audio.input.turn_detection.type,
      "semantic_vad",
    );
    assert.equal(
      sessionUpdate.session.audio.input.turn_detection.create_response,
      true,
    );
    assert.ok(
      sessionUpdate.session.audio.input.transcription !== undefined,
      "caller transcription enabled",
    );
    assert.match(
      sessionUpdate.session.instructions,
      /MUST call the ask_braid function in that same response/,
    );

    await waitFor(
      () => first.serverSent.some((e) => e.type === "session.updated"),
      "session.updated",
    );
    await sleep(100);

    // Caller transcript + one completed assistant response are recorded.
    first.sock.send(
      JSON.stringify({
        type: "conversation.item.input_audio_transcription.completed",
        transcript: "привет, как дела",
      }),
    );
    first.sock.send(
      JSON.stringify({
        type: "response.output_audio_transcript.delta",
        response_id: "resp_1",
        delta: "Привет! Всё хорошо.",
      }),
    );
    first.sock.send(
      JSON.stringify({
        type: "response.done",
        response: {
          id: "resp_1",
          status: "completed",
          output: [],
          usage: { total_tokens: 1 },
        },
      }),
    );

    // Tool call from the voice model.
    first.sock.send(
      JSON.stringify({
        type: "response.function_call_arguments.done",
        name: "ask_braid",
        call_id: "call_1",
        arguments: JSON.stringify({ request: "что там по сборке" }),
      }),
    );

    await waitFor(
      () => ipcLines.some((m) => m.type === "ask" && m.id === "call_1"),
      "ipc ask",
    );
    const askMsg = ipcLines.find((m) => m.type === "ask" && m.id === "call_1");
    assert.equal(askMsg.request, "что там по сборке");
    assert.match(askMsg.context, /Caller: привет, как дела/);
    assert.match(askMsg.context, /Voice: Привет! Всё хорошо\./);

    // The ask_braid tool result is held: nothing goes back for call_1 until
    // Braid's answer arrives, so the answer is spoken by the continuation of
    // the model's own tool call.
    assert.equal(
      received.some(
        (e) =>
          e.type === "conversation.item.create" &&
          e.item?.type === "function_call_output" &&
          e.item.call_id === "call_1",
      ),
      false,
      "no tool result before the answer",
    );
    assert.match(safeLog(), /ask_tool_output_held/);

    // Seat answer arrives from the extension over stdin while a response is
    // active: the held tool result is released with the answer text, and the
    // server's continuation of the tool turn speaks it without any new
    // response.create from the client.
    first.sock.send(
      JSON.stringify({ type: "response.created", response: { id: "resp_2" } }),
    );
    await sleep(80);
    child.stdin.write(
      JSON.stringify({
        type: "answer",
        id: "call_1",
        text: "Сборка проходит, 168 тестов зелёные.",
      }) + "\n",
    );
    await waitFor(
      () =>
        received.some(
          (e) =>
            e.type === "conversation.item.create" &&
            e.item?.type === "function_call_output" &&
            e.item.call_id === "call_1",
        ),
      "the answer tool output",
    );
    const answerOutput = received.find(
      (e) =>
        e.type === "conversation.item.create" &&
        e.item?.type === "function_call_output" &&
        e.item.call_id === "call_1",
    );
    assert.match(
      answerOutput.item.output,
      /Сборка проходит, 168 тестов зелёные\./,
    );
    assert.match(answerOutput.item.output, /word for word/);
    first.sock.send(
      JSON.stringify({
        type: "response.done",
        response: {
          id: "resp_2",
          status: "completed",
          output: [],
          usage: { total_tokens: 1 },
        },
      }),
    );
    first.sock.send(
      JSON.stringify({
        type: "response.created",
        response: { id: "resp_cont" },
      }),
    );
    first.sock.send(
      JSON.stringify({
        type: "response.output_audio_transcript.delta",
        response_id: "resp_cont",
        delta: "Сборка проходит, 168 тестов зелёные.",
      }),
    );
    first.sock.send(
      JSON.stringify({
        type: "response.done",
        response: {
          id: "resp_cont",
          status: "completed",
          output: [{ type: "message" }],
          usage: { total_tokens: 1 },
        },
      }),
    );
    await sleep(200);
    assert.equal(
      received.some((e) => e.type === "response.create"),
      false,
      "the answer rides the tool continuation, not a new response.create",
    );

    // A progress notice becomes its own spoken status follow-up.
    first.sock.send(
      JSON.stringify({
        type: "response.done",
        response: {
          id: "resp_3",
          status: "completed",
          output: [],
          usage: { total_tokens: 1 },
        },
      }),
    );
    const createsBefore = received.filter(
      (e) => e.type === "response.create",
    ).length;
    child.stdin.write(JSON.stringify({ type: "notice", id: "call_1" }) + "\n");
    await waitFor(
      () =>
        received.filter((e) => e.type === "response.create").length >
        createsBefore,
      "notice response.create",
    );
    const creates = received.filter((e) => e.type === "response.create");
    assert.match(
      creates[creates.length - 1].response.instructions,
      /still working on the answer/,
    );
    await sleep(80);
    first.sock.send(
      JSON.stringify({
        type: "response.done",
        response: {
          id: "resp_4",
          status: "completed",
          output: [],
          usage: { total_tokens: 1 },
        },
      }),
    );

    // A spoken promise without a function call is converted into a real ask
    // for the caller's last transcript, and a second promise for the same turn
    // does not repeat it.
    first.sock.send(
      JSON.stringify({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_2",
        transcript: "как дела у Braid",
      }),
    );
    first.sock.send(
      JSON.stringify({
        type: "response.created",
        response: { id: "resp_fb" },
      }),
    );
    first.sock.send(
      JSON.stringify({
        type: "response.output_audio_transcript.delta",
        response_id: "resp_fb",
        delta: "Сейчас спрошу у Braid, как у него дела.",
      }),
    );
    first.sock.send(
      JSON.stringify({
        type: "response.done",
        response: {
          id: "resp_fb",
          status: "completed",
          output: [{ type: "message" }],
          usage: { total_tokens: 1 },
        },
      }),
    );
    await waitFor(
      () =>
        ipcLines.some(
          (m) => m.type === "ask" && String(m.id).startsWith("fallback_"),
        ),
      "fallback ask",
    );
    const fbAsk = ipcLines
      .filter((m) => m.type === "ask" && String(m.id).startsWith("fallback_"))
      .pop();
    assert.equal(fbAsk.request, "как дела у Braid");
    assert.match(fbAsk.context, /Caller: как дела у Braid/);
    // A real ask_braid call for the same caller turn while the fallback ask is
    // pending is a duplicate.
    first.sock.send(
      JSON.stringify({
        type: "response.function_call_arguments.done",
        name: "ask_braid",
        call_id: "call_dup",
        arguments: JSON.stringify({ request: "как дела у Braid" }),
      }),
    );
    await waitFor(
      () =>
        received.some(
          (e) =>
            e.type === "conversation.item.create" &&
            e.item?.type === "function_call_output" &&
            e.item.call_id === "call_dup",
        ),
      "duplicate ack",
    );
    await sleep(120);
    assert.equal(
      ipcLines.filter(
        (m) => m.type === "ask" && String(m.id).startsWith("fallback_"),
      ).length,
      1,
      "duplicate real ask suppressed",
    );
    first.sock.send(
      JSON.stringify({
        type: "response.created",
        response: { id: "resp_fb2" },
      }),
    );
    first.sock.send(
      JSON.stringify({
        type: "response.output_audio_transcript.delta",
        response_id: "resp_fb2",
        delta: "Жду ответ от Braid.",
      }),
    );
    first.sock.send(
      JSON.stringify({
        type: "response.done",
        response: {
          id: "resp_fb2",
          status: "completed",
          output: [{ type: "message" }],
          usage: { total_tokens: 1 },
        },
      }),
    );
    await sleep(200);
    assert.equal(
      ipcLines.filter(
        (m) => m.type === "ask" && String(m.id).startsWith("fallback_"),
      ).length,
      1,
      "no duplicate fallback ask for the same caller turn",
    );
    child.stdin.write(
      JSON.stringify({ type: "answer", id: fbAsk.id, text: "Всё в порядке." }) +
        "\n",
    );
    await waitFor(
      () =>
        received.filter((e) => e.type === "response.create").length >=
        creates.length + 1,
      "fallback answer follow-up",
    );

    // Reconnect on a dropped socket: the second connection receives
    // session.update and a transcript replay.
    first.sock.terminate();
    await waitFor(
      () => connections.length === 2,
      "reconnect after terminate",
      8000,
    );
    const second = connections[1];
    await waitFor(
      () => second.events.some((e) => e.type === "session.update"),
      "second session.update",
    );
    const replayItems = () =>
      second.events.filter(
        (e) =>
          e.type === "conversation.item.create" && e.item?.type === "message",
      );
    // The replay frames arrive as separate messages: wait for both replayed
    // turns instead of reading the list after the first one lands.
    await waitFor(
      () =>
        replayItems().some(
          (e) =>
            e.item.role === "user" &&
            e.item.content[0].text === "привет, как дела",
        ) &&
        replayItems().some(
          (e) =>
            e.item.role === "assistant" &&
            e.item.content[0].text === "Привет! Всё хорошо.",
        ),
      "transcript replay items",
      4000,
    );
    const replay = replayItems();
    assert.ok(
      replay.length >= 2,
      `transcript replay items (got ${replay.length})`,
    );
    assert.ok(
      replay.some(
        (e) =>
          e.item.role === "user" &&
          e.item.content[0].text === "привет, как дела",
      ),
      "caller turn replayed",
    );
    assert.ok(
      replay.some(
        (e) =>
          e.item.role === "assistant" &&
          e.item.content[0].text === "Привет! Всё хорошо.",
      ),
      "assistant turn replayed",
    );

    // Transcript file persisted.
    const transcriptLines = readFileSync(join(tmp, "transcript.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.ok(
      transcriptLines.some(
        (e) => e.role === "braid" && e.text.includes("168 тестов"),
      ),
    );
    assert.ok(
      transcriptLines.some(
        (e) => e.role === "caller" && e.text === "привет, как дела",
      ),
    );

    // SIGTERM sends the stop frame and exits cleanly.
    child.kill("SIGTERM");
    const code = await new Promise((resolve) =>
      child.once("exit", (c) => resolve(c)),
    );
    assert.equal(code, 0, "clean exit on SIGTERM");
  } finally {
    try {
      child?.kill("SIGKILL");
    } catch {
      /* the child may already have exited */
    }
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        /* the socket may already be closed */
      }
    }
    wss.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("voice client ignores a late Fish session when stop arrives while connecting", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "voice-client-stop-race-"));
  const httpServer = createServer();
  const wss = new WebSocketServer({ noServer: true });
  let releaseUpgrade = () => {};
  let upgraded = false;
  const serverMessages = [];

  const upgradeSeen = new Promise((resolve) => {
    httpServer.on("upgrade", (req, socket, head) => {
      socket.on("error", () => {});
      releaseUpgrade = () => {
        wss.handleUpgrade(req, socket, head, (ws) => {
          upgraded = true;
          ws.send(
            JSON.stringify({
              type: "session.created",
              session: { id: "late" },
            }),
          );
          ws.send(
            JSON.stringify({ type: "session.updated", session: { tools: [] } }),
          );
          ws.send(
            JSON.stringify({
              type: "response.function_call_arguments.done",
              name: "ask_braid",
              call_id: "late_call",
              arguments: JSON.stringify({ request: "must not reach Braid" }),
            }),
          );
          ws.on("message", (raw) =>
            serverMessages.push(JSON.parse(raw.toString())),
          );
        });
      };
      resolve();
    });
  });

  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = httpServer.address().port;
  const logFile = join(tmp, "fish-voice.log");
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
        FISH_VOICE_LOG: logFile,
        FISH_VOICE_TRANSCRIPT: join(tmp, "transcript.jsonl"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d.toString()));
    const ipcLines = [];
    let stdoutBuf = "";
    child.stdout.on("data", (d) => {
      stdoutBuf += d.toString();
      let idx;
      while ((idx = stdoutBuf.indexOf("\n")) >= 0) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (line.trim()) ipcLines.push(JSON.parse(line));
      }
    });

    await upgradeSeen;
    child.stdin.write(JSON.stringify({ type: "stop" }) + "\n");

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const deadline = Date.now() + 2000;
    let stoppedLogged = false;
    while (Date.now() < deadline) {
      try {
        if (readFileSync(logFile, "utf8").includes("shutdown")) {
          stoppedLogged = true;
          break;
        }
      } catch {
        /* the log file may not exist yet */
      }
      await sleep(1);
    }
    assert.ok(
      stoppedLogged,
      `client logged shutdown before the upgrade completed\nstderr: ${stderr}`,
    );
    releaseUpgrade();

    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timeout waiting for exit\nstderr: ${stderr}`)),
        4000,
      );
      child.once("exit", (c) => {
        clearTimeout(timer);
        resolve(c);
      });
    });
    await sleep(80);

    assert.equal(code, 0, "clean exit after stop during connect");
    assert.equal(
      upgraded,
      true,
      "delayed Fish upgrade completed during shutdown",
    );
    const log = readFileSync(logFile, "utf8");
    assert.match(log, /shutdown/);
    assert.doesNotMatch(
      log,
      /ws_open|session_update_sent|session_updated|function_call|answer_received/,
    );
    assert.equal(
      serverMessages.some((e) => e.type === "session.update"),
      false,
      "no session.update sent after shutdown",
    );
    assert.equal(
      ipcLines.some((m) => m.type === "ask"),
      false,
      "no ask_braid forwarded after shutdown",
    );
  } finally {
    try {
      child?.kill("SIGKILL");
    } catch {
      /* the child may already have exited */
    }
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        /* the socket may already be closed */
      }
    }
    wss.close();
    httpServer.closeAllConnections?.();
    await new Promise((resolve) => httpServer.close(resolve));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("voice client reply priority: answer holds the mic and ignores caller speech until the follow-up finishes", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "voice-reply-priority-"));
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
            session: { id: "s_prio" },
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
      }
    });
  });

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
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    function readLog() {
      try {
        return readFileSync(logFile, "utf8");
      } catch {
        return "";
      }
    }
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

    await waitFor(() => sockets.length === 1, "connection");
    await waitFor(() => readLog().includes("session_updated"), "session ready");
    assert.equal(sockets.length, 1);

    child.stdin.write(
      JSON.stringify({ type: "answer", id: "call_1", text: "Готово" }) + "\n",
    );
    await waitFor(
      () => serverSeen.some((e) => e.type === "response.create"),
      "followup response.create",
    );
    await waitFor(
      () =>
        readLog().includes('"kind":"reply_priority_hold"') ||
        readLog().includes("reply_priority_hold"),
      "reply hold",
    );
    assert.match(readLog(), /reply_priority_hold/);

    sockets[0].send(
      JSON.stringify({
        type: "input_audio_buffer.speech_started",
        audio_start_ms: 10,
      }),
    );
    await waitFor(
      () => readLog().includes("speech_ignored_during_reply"),
      "ignored caller speech",
    );
    assert.doesNotMatch(readLog(), /barge_in/);

    sockets[0].send(
      JSON.stringify({ type: "response.created", response: { id: "r_fu" } }),
    );
    sockets[0].send(
      JSON.stringify({
        type: "response.output_audio_transcript.done",
        response_id: "r_fu",
        transcript: "Готово",
      }),
    );
    sockets[0].send(
      JSON.stringify({
        type: "response.done",
        response: { id: "r_fu", status: "completed", output: [] },
      }),
    );
    await waitFor(
      () => readLog().includes("reply_priority_release"),
      "reply release",
      3000,
    );

    const log = readLog();
    const holdAt = log.indexOf("reply_priority_hold");
    const ignoredAt = log.indexOf("speech_ignored_during_reply");
    const releaseAt = log.indexOf("reply_priority_release");
    assert.ok(holdAt >= 0 && holdAt < ignoredAt && ignoredAt < releaseAt, log);
  } finally {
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
