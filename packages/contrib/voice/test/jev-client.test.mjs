// Jev early-ask wiring in the voice client, driven against a local mock Fish
// WebSocket and a local fake System One HTTP endpoint: off, shadow and on
// behaviour, the dedupe guards, and every failure mode leaving the existing
// ask paths unchanged. No real endpoint, no audio devices.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
const JEV_KEY = "test-jev-key-DO-NOT-LOG";

function jevReply(p) {
  return JSON.stringify({
    model: "jev-1.16.0",
    answers: { needs_braid: { noul: p } },
    usage: { input_tokens: 100, output_tokens: 5 },
  });
}

/** Fake System One endpoint. `mode` decides how each request is answered. */
async function startJevServer(mode, { p = 0.95, delayMs = 0 } = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      let parsed = null;
      try {
        parsed = JSON.parse(body);
      } catch {}
      requests.push({
        url: req.url,
        auth: req.headers.authorization,
        body: parsed,
      });
      if (mode === "destroy") {
        req.socket.destroy();
        return;
      }
      if (mode === "hold") return; // never answer: the client timeout must fire
      if (delayMs) await sleep(delayMs);
      if (mode === "429") {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "rate limited" }));
        return;
      }
      if (mode === "500") {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "boom" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(jevReply(p));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}/v1/decisions`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/** One child process + mock Fish WebSocket server. */
async function startHarness({
  systemone = "off",
  jevUrl = "http://127.0.0.1:1/v1/decisions",
  extraEnv = {},
} = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "voice-jev-client-"));
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => wss.once("listening", resolve));
  const port = wss.address().port;
  const serverSeen = [];
  const sockets = [];
  const ipcSeen = [];
  let sock = null;

  wss.on("connection", (s) => {
    sock = s;
    sockets.push(s);
    s.on("message", (raw) => {
      const event = JSON.parse(raw.toString());
      serverSeen.push(event);
      if (event.type === "session.update") {
        s.send(
          JSON.stringify({ type: "session.created", session: { id: "s_jev" } }),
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
      } else if (event.type === "response.create") {
        // Follow-up relay responses are acknowledged but nothing is spoken.
        s.send(
          JSON.stringify({
            type: "response.created",
            response: { id: `r_relay_${serverSeen.length}` },
          }),
        );
        s.send(
          JSON.stringify({
            type: "response.done",
            response: {
              id: `r_relay_${serverSeen.length}`,
              status: "cancelled",
              output: [],
            },
          }),
        );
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
      FISH_VOICE_TURN_MODE: "auto",
      FISH_VOICE_SPK: "0",
      FISH_VOICE_UI: "off",
      FISH_VOICE_SYSTEMONE: systemone,
      FISH_VOICE_SYSTEMONE_URL: jevUrl,
      FISH_VOICE_SYSTEMONE_MODEL: "jev-latest",
      AGENT_ZERO_API_KEY_P0: JEV_KEY,
      TYPESAFE_API_KEY: "",
      ...extraEnv,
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
  const send = (event) => {
    if (!sock) throw new Error("no mock client socket yet");
    sock.send(JSON.stringify(event));
  };
  await waitFor(() => readLog().includes("session_updated"), "session ready");

  const api = {
    ipcSeen,
    serverSeen,
    requestsToParent: (type) => ipcSeen.filter((m) => m.type === type),
    asks: () => ipcSeen.filter((m) => m.type === "ask"),
    readLog,
    stderr: () => stderr,
    waitFor,
    send,
    transcript: (itemId, text) =>
      send({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: itemId,
        transcript: text,
      }),
    modelAsk: (callId, request) =>
      send({
        type: "response.function_call_arguments.done",
        name: "ask_braid",
        call_id: callId,
        arguments: JSON.stringify({ request }),
      }),
    spokenResponse: (
      id,
      transcript,
      { status = "completed", withCall = false } = {},
    ) => {
      send({ type: "response.created", response: { id } });
      send({
        type: "response.output_audio_transcript.done",
        response_id: id,
        transcript,
      });
      send({
        type: "response.done",
        response: {
          id,
          status,
          output: withCall
            ? [{ type: "function_call", name: "ask_braid" }]
            : [],
        },
      });
    },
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
  return api;
}

test("off: no Jev request and no ask from Jev; the model ask path still fires", async () => {
  const jev = await startJevServer("ok", { p: 0.95 });
  const h = await startHarness({ systemone: "off", jevUrl: jev.url });
  try {
    h.transcript("item_off_1", "проверь журнал");
    await h.waitFor(
      () => h.readLog().includes("caller_transcript"),
      "transcript logged",
    );
    await sleep(200);
    assert.equal(jev.requests.length, 0, "off makes no Jev request");
    assert.equal(h.asks().length, 0, "off emits no ask");
    assert.equal(
      /jev_decision|jev_error|jev_ask/.test(h.readLog()),
      false,
      "no Jev log lines in off mode",
    );
    h.modelAsk("call_off_1", "проверь журнал");
    await h.waitFor(() => h.asks().length === 1, "the model ask");
    assert.equal(h.asks()[0].id, "call_off_1");
    assert.equal(jev.requests.length, 0);
  } finally {
    await h.close();
    await jev.close();
  }
});

test("shadow: calls Jev and logs the decision, asks nothing; the promise fallback still fires", async () => {
  const jev = await startJevServer("ok", { p: 0.95 });
  const h = await startHarness({ systemone: "shadow", jevUrl: jev.url });
  try {
    h.transcript("item_shadow_1", "проверь статус");
    await h.waitFor(
      () => /jev_decision/.test(h.readLog()),
      "the shadow jev_decision log",
    );
    assert.equal(
      jev.requests.length,
      1,
      "shadow makes exactly one Jev request",
    );
    const body = jev.requests[0].body;
    assert.deepEqual(body.state, { caller_text: "проверь статус" });
    assert.deepEqual(Object.keys(body.questions), ["needs_braid"]);
    assert.equal(jev.requests[0].auth, `Bearer ${JEV_KEY}`);
    assert.match(h.readLog(), /"action":"ask"/);
    await sleep(150);
    assert.equal(h.asks().length, 0, "shadow emits no ask");
    // The fallback still behaves exactly as before: a spoken promise with no
    // tool call and no pending ask asks for the last caller item.
    h.spokenResponse("r_shadow_promise", "Сейчас проверю");
    await h.waitFor(() => h.asks().length === 1, "the promise fallback ask");
    assert.match(h.asks()[0].id, /^fallback_/);
    assert.equal(h.asks()[0].request, "проверь статус");
    assert.equal(
      h.readLog().includes(JEV_KEY),
      false,
      "the key is never logged",
    );
  } finally {
    await h.close();
    await jev.close();
  }
});

test("on: exactly one Jev ask per item; duplicate item and duplicate model ask are suppressed", async () => {
  const jev = await startJevServer("ok", { p: 0.95 });
  const h = await startHarness({ systemone: "on", jevUrl: jev.url });
  try {
    h.transcript("item_on_1", "проверь журнал");
    await h.waitFor(() => h.asks().length === 1, "the Jev ask");
    const ask = h.asks()[0];
    assert.equal(ask.id, "jev_item_on_1");
    assert.equal(ask.request, "проверь журнал");
    assert.equal(typeof ask.context, "string");
    assert.match(ask.context, /Caller: проверь журнал/);
    assert.equal(jev.requests.length, 1);
    assert.match(h.readLog(), /jev_ask/);
    // Same item twice: pending ask guard returns before a second request.
    h.transcript("item_on_1", "проверь журнал");
    // The realtime model asks for the same item: duplicate suppressed.
    h.modelAsk("call_on_dup", "проверь журнал");
    await h.waitFor(
      () => /duplicate_ask_suppressed/.test(h.readLog()),
      "the duplicate model ask to be suppressed",
    );
    // A new caller item while the ask is still pending: Jev is skipped.
    h.transcript("item_on_2", "и ещё проверь почту");
    await h.waitFor(
      () => /jev_skipped/.test(h.readLog()),
      "the pending-ask skip",
    );
    await sleep(200);
    assert.equal(h.asks().length, 1, "the caller sees exactly one ask");
    assert.equal(jev.requests.length, 1, "no further Jev request was made");
  } finally {
    await h.close();
    await jev.close();
  }
});

test("on: a model ask that lands while the Jev decision is in flight wins; Jev drops its ask", async () => {
  const jev = await startJevServer("ok", { p: 0.95, delayMs: 250 });
  const h = await startHarness({ systemone: "on", jevUrl: jev.url });
  try {
    h.transcript("item_race_1", "что там по задачам");
    await h.waitFor(
      () => jev.requests.length === 1,
      "the Jev request in flight",
    );
    h.modelAsk("call_race_model", "что там по задачам");
    await h.waitFor(() => h.asks().length === 1, "the model ask");
    await h.waitFor(
      () => /jev_ask_dropped/.test(h.readLog()),
      "the dropped Jev ask",
    );
    assert.equal(h.asks()[0].id, "call_race_model");
    assert.equal(h.asks().length, 1, "no second ask for the same item");
    assert.match(h.readLog(), /"action":"ask"/);
    assert.match(h.readLog(), /"reason":"pending_ask"/);
    await sleep(150);
    assert.equal(h.asks().length, 1);
  } finally {
    await h.close();
    await jev.close();
  }
});

test("on: no caller item means no Jev request until a transcript exists, then the fallback rescues", async () => {
  const jev = await startJevServer("ok", { p: 0.95 });
  const h = await startHarness({ systemone: "on", jevUrl: jev.url });
  try {
    h.spokenResponse("r_noitem", "Сейчас проверю");
    await h.waitFor(
      () => /promise_without_call/.test(h.readLog()),
      "the promise without a caller item",
    );
    await sleep(150);
    assert.equal(jev.requests.length, 0, "no Jev request without caller text");
    assert.equal(h.asks().length, 0, "the fallback waits for the transcript");
    assert.match(h.readLog(), /"verdict":"wait"/);
    // The transcript lands late, inside the 5 s promise window: the fallback
    // asks first, so the concurrent Jev decision lands on a pending ask and
    // is dropped.
    h.transcript("item_late_1", "проверь статус");
    await h.waitFor(() => h.asks().length === 1, "the fallback ask");
    assert.match(h.asks()[0].id, /^fallback_/);
    await h.waitFor(
      () => /jev_ask_dropped/.test(h.readLog()),
      "the Jev ask dropped against the pending fallback ask",
    );
    await sleep(150);
    assert.equal(h.asks().length, 1, "exactly one ask");
  } finally {
    await h.close();
    await jev.close();
  }
});

for (const mode of ["429", "500", "destroy", "hold"]) {
  test(`on: Jev failure (${mode}) logs jev_error and leaves the ask path unchanged`, async () => {
    const jev = await startJevServer(mode, { p: 0.95 });
    const h = await startHarness({
      systemone: "on",
      jevUrl: jev.url,
      extraEnv: { FISH_VOICE_SYSTEMONE_TIMEOUT_MS: "400" },
    });
    try {
      h.transcript("item_fail_1", "проверь почту");
      await h.waitFor(() => jev.requests.length === 1, "the Jev request");
      await h.waitFor(() => /jev_error/.test(h.readLog()), "the jev_error log");
      assert.equal(jev.requests.length, 1);
      assert.equal(
        h.readLog().includes(JEV_KEY),
        false,
        "the key is never logged",
      );
      await sleep(100);
      assert.equal(h.asks().length, 0, "a failed Jev decision asks nothing");
      assert.equal(/jev_ask"/.test(h.readLog()), false);
      const source =
        mode === "429" || mode === "500"
          ? `"message":"jev: HTTP ${mode}`
          : mode === "hold"
            ? null
            : null;
      if (source) {
        assert.ok(
          h.readLog().includes(source),
          `log names the failure: ${source}`,
        );
      }
      const jevErrorLine = h
        .readLog()
        .split("\n")
        .find((line) => line.includes(" jev_error "));
      assert.ok(jevErrorLine, "a jev_error log line exists");
      const errorData = JSON.parse(
        jevErrorLine.slice(jevErrorLine.indexOf("{")),
      );
      assert.equal(errorData.item_id, "item_fail_1");
      assert.equal(typeof errorData.latency_ms, "number");
      if (mode === "hold") {
        assert.match(
          errorData.message,
          /abort|timeout/i,
          "the timeout failure is named in jev_error",
        );
      } else {
        assert.ok(errorData.message.length > 0, "jev_error carries a message");
      }
      // The existing model ask path is untouched by the failure.
      h.modelAsk("call_fail_ok", "проверь почту");
      await h.waitFor(
        () => h.asks().length === 1,
        "the model ask after the failure",
      );
      assert.equal(h.asks()[0].id, "call_fail_ok");
      assert.match(h.readLog(), /caller_transcript/);
    } finally {
      await h.close();
      await jev.close();
    }
  });
}
