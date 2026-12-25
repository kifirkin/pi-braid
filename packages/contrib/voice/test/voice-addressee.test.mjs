// Addressee gate: pure decisions (rule arm, Jev arm, fail-open branch) and the
// wiring in the voice client driven against a local mock Fish WebSocket and a
// local fake System One endpoint. The fake server emits the live event order:
// commit -> committed -> response.created -> audio delta -> caller transcript
// -> response.done, so the response is already in flight when the transcript
// and the gate decision arrive. No real endpoint, no audio devices.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { test } from "node:test";

import {
  addressCues,
  buildAddresseeRequest,
  classifyAddressee,
  decideJev,
  decideRule,
  failOpenDecision,
  hasAddressCue,
  loadAddresseeConfig,
} from "../addressee.mjs";

const require = createRequire(import.meta.url);
const { WebSocketServer } = require("ws");

const VOICE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLIENT = join(VOICE_DIR, "fish-realtime-voice.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const JEV_KEY = "test-jev-key-DO-NOT-LOG";

function addressedReply(p) {
  return JSON.stringify({
    model: "jev-1.16.0",
    answers: { addressed: { noul: p } },
    usage: { input_tokens: 300, output_tokens: 5 },
  });
}

function needsBraidReply(p) {
  return JSON.stringify({
    model: "jev-1.16.0",
    answers: { needs_braid: { noul: p } },
    usage: { input_tokens: 300, output_tokens: 5 },
  });
}

/** Fake System One endpoint answering both questions by name. */
async function startJevServer({
  addressedP = () => 0.95,
  mode = "ok",
  delayMs = 0,
} = {}) {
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
      const questions = parsed?.questions ?? {};
      if (questions.addressed) {
        if (mode === "hold") return; // never answer: the client timeout fires
        if (mode === "500") {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "boom" }));
          return;
        }
        if (delayMs) await sleep(delayMs);
        const text = String(parsed?.state?.caller_text ?? "");
        const p =
          typeof addressedP === "function"
            ? addressedP(text, parsed)
            : addressedP;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(addressedReply(p));
        return;
      }
      if (questions.needs_braid) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(needsBraidReply(0.95));
        return;
      }
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unknown questions" }));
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

/** 0.2 s lead-in silence, then per turn 0.45 s tone and 0.9 s silence; the
 *  feeder keeps sending silence after EOF, which closes the last turn. */
function makeTurnInput(file, turns) {
  const rate = 24000;
  const silence = (s) => Buffer.alloc(Math.round(rate * 2 * s));
  const tone = (s) => {
    const buf = Buffer.alloc(Math.round(rate * 2 * s));
    for (let i = 0; i < buf.length / 2; i++) buf.writeInt16LE(4000, i * 2);
    return buf;
  };
  const parts = [silence(0.2)];
  for (let i = 0; i < turns; i++) parts.push(tone(0.45), silence(0.9));
  writeFileSync(file, Buffer.concat(parts));
}

/** One child process + mock Fish WebSocket + fake Jev endpoint. */
async function startHarness({
  addressee = "off",
  systemone = "off",
  jevUrl = "http://127.0.0.1:1/v1/decisions",
  turns = [{ text: "Бриджет, проверь почту", reply: "Проверяю." }],
  extraEnv = {},
  dropEnv = [],
  transcriptDelayMs = 40,
  doneDelayMs = 300,
  setup = null,
  inputBuilder = null,
} = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "voice-addressee-"));
  const inputFile = join(tmp, "input.raw");
  if (setup) setup(tmp);
  if (inputBuilder) inputBuilder(inputFile);
  else makeTurnInput(inputFile, Math.max(1, turns.length));
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => wss.once("listening", resolve));
  const port = wss.address().port;
  const serverSeen = [];
  const sockets = [];
  const ipcSeen = [];
  const pendingTurnItems = [];
  let sock = null;
  let turnCount = 0;
  let relayCount = 0;

  wss.on("connection", (s) => {
    sock = s;
    sockets.push(s);
    s.on("message", (raw) => {
      const event = JSON.parse(raw.toString());
      serverSeen.push(event);
      if (event.type === "session.update") {
        s.send(
          JSON.stringify({
            type: "session.created",
            session: { id: "s_addressee" },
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
      } else if (event.type === "input_audio_buffer.commit") {
        turnCount += 1;
        const itemId = `item_turn_${turnCount}`;
        s.send(
          JSON.stringify({
            type: "input_audio_buffer.committed",
            item_id: itemId,
          }),
        );
        pendingTurnItems.push(itemId);
      } else if (event.type === "response.create") {
        if (pendingTurnItems.length > 0) {
          const itemId = pendingTurnItems.shift();
          const spec = turns[Number(itemId.split("_").pop()) - 1] ?? {};
          const rid = `resp_${itemId}`;
          // The live order: the response is created before the transcript.
          s.send(
            JSON.stringify({ type: "response.created", response: { id: rid } }),
          );
          s.send(
            JSON.stringify({
              type: "response.output_audio.delta",
              response_id: rid,
              delta: Buffer.alloc(960).toString("base64"),
            }),
          );
          setTimeout(() => {
            s.send(
              JSON.stringify({
                type: "conversation.item.input_audio_transcription.completed",
                item_id: itemId,
                transcript: spec.text ?? "",
              }),
            );
          }, transcriptDelayMs).unref?.();
          setTimeout(() => {
            if (spec.reply) {
              s.send(
                JSON.stringify({
                  type: "response.output_audio_transcript.done",
                  response_id: rid,
                  transcript: spec.reply,
                }),
              );
            }
            s.send(
              JSON.stringify({
                type: "response.done",
                response: { id: rid, status: "completed", output: [] },
              }),
            );
          }, doneDelayMs).unref?.();
        } else {
          const rid = `resp_relay_${++relayCount}`;
          s.send(
            JSON.stringify({ type: "response.created", response: { id: rid } }),
          );
          s.send(
            JSON.stringify({
              type: "response.output_audio.delta",
              response_id: rid,
              delta: Buffer.alloc(960).toString("base64"),
            }),
          );
          s.send(
            JSON.stringify({
              type: "response.output_audio_transcript.done",
              response_id: rid,
              transcript: "Передаю ответ.",
            }),
          );
          s.send(
            JSON.stringify({
              type: "response.done",
              response: { id: rid, status: "completed", output: [] },
            }),
          );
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
    FISH_VOICE_SYSTEMONE: systemone,
    FISH_VOICE_SYSTEMONE_URL: jevUrl,
    FISH_VOICE_SYSTEMONE_MODEL: "jev-latest",
    FISH_VOICE_ADDRESSEE: addressee,
    AGENT_ZERO_API_KEY_P0: JEV_KEY,
    TYPESAFE_API_KEY: "",
    ...extraEnv,
  };
  for (const name of dropEnv) delete childEnv[name];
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
  const readTranscript = () => {
    try {
      return readFileSync(transcriptFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    } catch {
      return [];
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
  const send = (event) => {
    if (!sock) throw new Error("no mock client socket yet");
    sock.send(JSON.stringify(event));
  };
  await waitFor(() => readLog().includes("session_updated"), "session ready");

  const api = {
    tmp,
    ipcSeen,
    serverSeen,
    asks: () => ipcSeen.filter((m) => m.type === "ask"),
    asksFor: (text) =>
      ipcSeen.filter((m) => m.type === "ask" && m.request === text),
    readLog,
    readTranscript,
    stderr: () => stderr,
    waitFor,
    send,
    drop: () => {
      if (sock) sock.terminate();
    },
    modelAsk: (callId, request) =>
      send({
        type: "response.function_call_arguments.done",
        name: "ask_braid",
        call_id: callId,
        arguments: JSON.stringify({ request }),
      }),
    sendParent: (msg) => child.stdin.write(JSON.stringify(msg) + "\n"),
    logLine: (re) =>
      readLog()
        .split("\n")
        .find((line) => re.test(line)),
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

// ---------------------------------------------------------------------------
// Pure decisions
// ---------------------------------------------------------------------------

test("pure: the rule arm treats explicit address cues and direct replies as addressed, and nothing else", () => {
  for (const text of [
    "Бриджет, проверь почту",
    "Так, ну что, погнали проверять, как дела у Бриджет.",
    "Бриджит, проверь, какие задачи у нас в журнале на сегодня.",
    "Бри, ты тут?",
    "Брейд, как дела?",
    "Брейд, проверь почту",
    "Брайд, ты слышишь?",
    "Брейт, проверь, пожалуйста",
    "Брайт, который час?",
    "Брей, ты тут?",
    "Bridget, check the mail please",
  ]) {
    assert.equal(hasAddressCue(text), true, text);
    assert.deepEqual(decideRule({ callerText: text }), {
      addressed: true,
      reason: "address_cue",
    });
  }
  // The old cues and the wake words are gone: nothing matches them, and the
  // short call name does not fire inside a longer word.
  for (const text of [
    "ask braid please",
    "Эй, ты чё засихла?",
    "Милая, привет, как дела?",
    "Бригада пришла на объект",
    "бриллиант блестит",
  ]) {
    assert.equal(hasAddressCue(text), false, text);
  }
  assert.equal(addressCues("Kaže bridget.").name, true);
  assert.deepEqual(addressCues("Да, я сейчас туда пойду, извини"), {
    name: false,
  });
  // A cue list passed in extends or replaces the defaults at call time.
  assert.equal(hasAddressCue("Окей Беатрис, глянь", ["беатрис"]), true);
  assert.equal(hasAddressCue("Бри, ты тут?", ["беатрис"]), false);
  assert.equal(hasAddressCue("Бри, ты тут?", []), true);
  assert.equal(
    decideRule({
      callerText: "Нормально",
      priorTurn: { role: "assistant", text: "Как дела?", endsQuestion: true },
    }).addressed,
    true,
  );
  assert.equal(
    decideRule({
      callerText: "Нормально",
      priorTurn: { role: "assistant", text: "Как дела?" },
    }).reason,
    "direct_reply",
  );
  assert.equal(
    decideRule({
      callerText: "Нормально",
      priorTurn: { role: "braid", text: "Готово?", endsQuestion: true },
    }).addressed,
    true,
  );
  // Unaddressed talk, even with an imperative, is not addressed by this rule:
  // the cue is an address, not a command verb.
  assert.deepEqual(
    decideRule({
      callerText: "Надо сделать и давай дальше",
      priorTurn: { role: "assistant", text: "Хорошо.", endsQuestion: false },
    }),
    { addressed: false, reason: "no_address_cue" },
  );
  assert.equal(
    decideRule({ callerText: "", priorTurn: null }).addressed,
    false,
  );
});

test("pure: classifyAddressee maps the addressed probability to suppress/address with defer in between", () => {
  assert.equal(classifyAddressee(0.05), "suppress");
  assert.equal(classifyAddressee(0.3), "suppress");
  assert.equal(classifyAddressee(0.31), "defer");
  assert.equal(classifyAddressee(0.5), "defer");
  assert.equal(classifyAddressee(0.69), "defer");
  assert.equal(classifyAddressee(0.7), "address");
  assert.equal(classifyAddressee(0.99), "address");
  assert.equal(
    classifyAddressee(0.2, { suppressBelow: 0.1, addressedAt: 0.5 }),
    "defer",
  );
  assert.throws(() => classifyAddressee(Number.NaN));
  assert.throws(() => classifyAddressee(undefined));
});

test("pure: the fail-safe branch is addressed for any failure or timeout", async () => {
  assert.deepEqual(failOpenDecision("jev", "timed out"), {
    arm: "jev",
    addressed: true,
    action: "fail_open",
    reason: "error",
    p: null,
    latencyMs: null,
    error: "timed out",
  });
  assert.equal(failOpenDecision("rule").addressed, true);
  assert.equal(failOpenDecision("rule").error, undefined);

  // decideJev throws on every transport or shape failure; the call site turns
  // every throw into failOpenDecision.
  const okFetch = async () => ({
    ok: true,
    json: async () => JSON.parse(addressedReply(0.05)),
  });
  const timeoutFetch = (_url, opts) =>
    new Promise((_resolve, reject) => {
      opts.signal.addEventListener("abort", () =>
        reject(opts.signal.reason ?? new Error("aborted")),
      );
    });
  const cases = [
    {
      name: "network error",
      fetchImpl: async () => {
        throw new Error("ECONNRESET");
      },
    },
    {
      name: "timeout",
      fetchImpl: timeoutFetch,
      options: { timeoutMs: 40 },
    },
    {
      name: "HTTP 500",
      fetchImpl: async () => ({
        ok: false,
        status: 500,
        json: async () => ({}),
      }),
    },
    {
      name: "missing noul",
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ answers: {} }),
      }),
    },
    {
      name: "no key",
      fetchImpl: okFetch,
      options: { key: undefined },
    },
  ];
  for (const c of cases) {
    await assert.rejects(
      decideJev(
        { callerText: "Бриджет, проверь почту" },
        {
          key: JEV_KEY,
          ...c.options,
          ...(c.fetchImpl ? { fetchImpl: c.fetchImpl } : {}),
        },
      ),
      c.name,
    );
  }
  // A successful low probability is the suppress branch; a middle one defers
  // to addressed; a high one is addressed.
  const low = await decideJev(
    { callerText: "Да, я сейчас туда пойду, извини" },
    { key: JEV_KEY, fetchImpl: okFetch },
  );
  assert.equal(low.action, "suppress");
  assert.equal(low.addressed, false);
  assert.equal(low.p, 0.05);
  const mid = await decideJev(
    { callerText: "Ну ладно" },
    {
      key: JEV_KEY,
      fetchImpl: async () => ({
        ok: true,
        json: async () => JSON.parse(addressedReply(0.5)),
      }),
    },
  );
  assert.equal(mid.action, "defer");
  assert.equal(mid.addressed, true);
});

test("pure: the Jev request carries caller text, prior turn and known speaker only", () => {
  const req = buildAddresseeRequest({
    callerText: "Нет, ты не то сделал",
    priorTurn: {
      role: "assistant",
      text: "Проверь почту?",
      endsQuestion: true,
    },
    speaker: { personId: "owner" },
  });
  assert.deepEqual(Object.keys(req.questions), ["addressed"]);
  assert.equal(req.questions.addressed.type, "noul");
  assert.deepEqual(req.state, {
    caller_text: "Нет, ты не то сделал",
    prior_turn: { role: "assistant", text: "Проверь почту?" },
    speaker_person_id: "owner",
  });
  const unknown = buildAddresseeRequest({
    callerText: "привет",
    speaker: { personId: "unknown" },
  });
  assert.equal("speaker_person_id" in unknown.state, false);
  const bare = buildAddresseeRequest({ callerText: "привет" });
  assert.deepEqual(bare.state, { caller_text: "привет" });
});

test("pure: the addressee switch defaults to off and the Jev arm needs a key", () => {
  const off = loadAddresseeConfig({ env: {}, zshenvText: "" });
  assert.equal(off.mode, "off");
  assert.equal(off.arm, "jev");
  assert.equal(off.key, null);
  assert.equal(off.suppressBelow, 0.3);
  assert.equal(off.addressedAt, 0.7);
  assert.equal(off.timeoutMs, 600);

  const shadow = loadAddresseeConfig({
    env: {
      FISH_VOICE_ADDRESSEE: "shadow",
      AGENT_ZERO_API_KEY_P0: "k1",
    },
    zshenvText: "",
  });
  assert.equal(shadow.mode, "shadow");
  assert.equal(shadow.key, "k1");

  const noKey = loadAddresseeConfig({
    env: { FISH_VOICE_ADDRESSEE: "on" },
    zshenvText: "",
  });
  assert.equal(noKey.mode, "off");
  assert.equal(noKey.reason, "no_key");
  assert.equal(noKey.key, null);

  const rule = loadAddresseeConfig({
    env: { FISH_VOICE_ADDRESSEE: "on", FISH_VOICE_ADDRESSEE_ARM: "rule" },
    zshenvText: "",
  });
  assert.equal(rule.mode, "on");
  assert.equal(rule.arm, "rule");
  assert.equal(rule.key, null);

  const tuned = loadAddresseeConfig({
    env: {
      FISH_VOICE_ADDRESSEE: "on",
      FISH_VOICE_ADDRESSEE_SUPPRESS_BELOW: "0.4",
      FISH_VOICE_ADDRESSEE_ADDRESSED_AT: "0.8",
      FISH_VOICE_SYSTEMONE_URL: "https://api.typesafe.ai/v1/systemone",
      FISH_VOICE_SYSTEMONE_MODEL: "jev-1.16.0",
      FISH_VOICE_SYSTEMONE_TIMEOUT_MS: "450",
      TYPESAFE_API_KEY: "ts-key",
    },
    zshenvText: "",
  });
  assert.equal(tuned.mode, "on");
  assert.equal(tuned.suppressBelow, 0.4);
  assert.equal(tuned.addressedAt, 0.8);
  assert.equal(tuned.model, "jev-1.16.0");
  assert.equal(tuned.timeoutMs, 450);
  assert.equal(tuned.key, "ts-key");
  assert.equal(tuned.url, "https://api.typesafe.ai/v1/systemone");

  const invalid = loadAddresseeConfig({
    env: { FISH_VOICE_ADDRESSEE: "maybe" },
    zshenvText: "",
  });
  assert.equal(invalid.mode, "off");
  assert.equal(invalid.reason, "invalid_switch");

  // The cue list defaults to the name cues and can be extended from the
  // environment (the config file maps onto it).
  assert.deepEqual(off.cues, [
    "bridget",
    "бриджет",
    "бриджит",
    "бри",
    "брейд",
    "брайд",
    "брейт",
    "брайт",
    "брей",
  ]);
  const extended = loadAddresseeConfig({
    env: {
      FISH_VOICE_ADDRESSEE: "shadow",
      FISH_VOICE_ADDRESSEE_CUES: "bridget, Бри, бэтти ,",
    },
    zshenvText: "",
  });
  assert.deepEqual(extended.cues, ["bridget", "бри", "бэтти"]);
});

// ---------------------------------------------------------------------------
// Wiring in the voice client
// ---------------------------------------------------------------------------

const UNADDRESSED = "Да, я сейчас туда пойду, извини";
const ADDRESSED = "Бриджет, проверь почту";

test("on: unaddressed turn is silenced with the response id linked at commit, blocks every ask path, and leaves the addressed turn and the relay response alone", async () => {
  const jev = await startJevServer({
    addressedP: (text) => (text === UNADDRESSED ? 0.05 : 0.95),
  });
  const h = await startHarness({
    addressee: "on",
    systemone: "on",
    jevUrl: jev.url,
    turns: [
      { text: UNADDRESSED, reply: "Сейчас проверю" },
      { text: ADDRESSED, reply: "Проверка завершена." },
    ],
  });
  try {
    // Turn 1: unaddressed. The fake server already created resp_item_turn_1
    // and streamed audio before the transcript arrived.
    await h.waitFor(
      () =>
        /addressee_decision/.test(h.readLog()) &&
        /"item_id":"item_turn_1"/.test(h.readLog()),
      "the addressee decision for turn 1",
    );
    const decision1 = JSON.parse(
      h
        .logLine(/addressee_decision.*item_turn_1/)
        .slice(h.logLine(/addressee_decision.*item_turn_1/).indexOf("{")),
    );
    assert.equal(decision1.addressed, false);
    assert.equal(decision1.action, "suppress");
    assert.equal(decision1.arm, "jev");
    assert.equal(decision1.p, 0.05);

    // The response id was linked from the commit before the transcript.
    const logLines = h.readLog().split("\n");
    const idx = (re) => logLines.findIndex((line) => re.test(line));
    const createdAt = idx(/response_created.*resp_item_turn_1/);
    const transcriptAt = idx(/ caller_transcript /);
    assert.ok(createdAt >= 0, "the turn response was created");
    assert.ok(
      transcriptAt > createdAt,
      "the response was created before the transcript arrived",
    );
    const suppressLine = h.logLine(/addressee_response_suppressed/);
    assert.ok(suppressLine, "the turn response was suppressed");
    const suppress = JSON.parse(suppressLine.slice(suppressLine.indexOf("{")));
    assert.equal(suppress.response_id, "resp_item_turn_1");
    assert.equal(suppress.item_id, "item_turn_1");
    // The transcript row records the addressee decision.
    await h.waitFor(
      () =>
        h
          .readTranscript()
          .some((r) => r.role === "caller" && r.text === UNADDRESSED),
      "turn 1 transcript row",
    );
    const row1 = h
      .readTranscript()
      .find((r) => r.role === "caller" && r.text === UNADDRESSED);
    assert.ok(row1, "turn 1 recorded in the transcript");
    assert.equal(row1.addressee.addressed, false);
    assert.equal(row1.addressee.action, "suppress");
    assert.equal(row1.addressee.mode, "on");

    // Model ask_braid for the same turn is blocked: no ask reaches the seat.
    h.modelAsk("call_blocked", UNADDRESSED);
    await h.waitFor(
      () => /addressee_ask_blocked/.test(h.readLog()),
      "the blocked model ask",
    );
    const blockedLog = h.logLine(/addressee_ask_blocked/);
    const blockedData = JSON.parse(blockedLog.slice(blockedLog.indexOf("{")));
    assert.equal(blockedData.output_sent, true);
    await h.waitFor(
      () =>
        h.serverSeen.some(
          (e) =>
            e.type === "conversation.item.create" &&
            e.item?.type === "function_call_output" &&
            e.item?.call_id === "call_blocked",
        ),
      "the model to receive a tool output",
    );
    const blockedOutput = h.serverSeen.find(
      (e) =>
        e.type === "conversation.item.create" &&
        e.item?.type === "function_call_output" &&
        e.item?.call_id === "call_blocked",
    );
    assert.ok(blockedOutput, "the model received a tool output");
    assert.match(blockedOutput.item.output, /not addressed/);
    assert.equal(
      h.asksFor(UNADDRESSED).length,
      0,
      "no ask forwarded for turn 1",
    );

    // The promise fallback at response.done is skipped, not asked.
    await h.waitFor(
      () =>
        /promise_without_call/.test(h.readLog()) &&
        /"verdict":"not_addressed"/.test(h.readLog()),
      "the skipped promise fallback",
    );
    assert.equal(
      jev.requests.filter(
        (r) =>
          r.body?.questions?.needs_braid &&
          r.body?.state?.caller_text === UNADDRESSED,
      ).length,
      0,
      "maybeSystemOneAsk was not called for the unaddressed turn",
    );
    assert.equal(
      jev.requests.filter((r) => r.body?.questions?.addressed).length,
      1,
      "one addressee request for turn 1",
    );

    // Turn 2: addressed, behaves as today: early-ask fires and asks the seat.
    await h.waitFor(
      () => h.asks().some((m) => m.id === "jev_item_turn_2"),
      "the Jev ask for the addressed turn",
    );
    const ask = h.asks().find((m) => m.id === "jev_item_turn_2");
    assert.equal(ask.request, ADDRESSED);
    assert.ok(ask.speaker && typeof ask.speaker === "object");
    await h.waitFor(
      () =>
        h
          .readTranscript()
          .some((r) => r.role === "caller" && r.text === ADDRESSED),
      "turn 2 transcript row",
    );
    const row2 = h
      .readTranscript()
      .find((r) => r.role === "caller" && r.text === ADDRESSED);
    assert.equal(row2.addressee.addressed, true);
    assert.equal(row2.addressee.action, "address");
    assert.equal(
      h.logLine(/addressee_response_suppressed.*resp_item_turn_2/),
      undefined,
      "the addressed response is not suppressed",
    );
    assert.equal(h.logLine(/addressee_ask_blocked.*call_ok/), undefined);

    // Answering the seat ask makes the client relay Braid's answer in a new
    // response; that relay response is not the turn response and stays heard.
    h.sendParent({ type: "answer", id: ask.id, text: "Проверка завершена." });
    await h.waitFor(
      () => /resp_relay_1/.test(h.readLog()),
      "the relay response for the answer",
    );
    await sleep(150);
    assert.equal(
      h.logLine(/addressee_response_suppressed.*resp_relay/),
      undefined,
      "the relay response is not suppressed",
    );
    const suppressed = h
      .readLog()
      .split("\n")
      .filter((line) => /addressee_response_suppressed/.test(line));
    assert.equal(suppressed.length, 1, "exactly one response was muted");
    assert.match(h.readLog(), /"arm":"jev"/);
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

test("off: no addressee decision, no Jev request, no addressee field; the model ask path behaves as today", async () => {
  const jev = await startJevServer({ addressedP: () => 0.05 });
  const h = await startHarness({
    addressee: "off",
    systemone: "off",
    jevUrl: jev.url,
    turns: [{ text: UNADDRESSED, reply: "Сейчас проверю" }],
  });
  try {
    await h.waitFor(
      () => /caller_transcript/.test(h.readLog()),
      "the caller transcript",
    );
    await sleep(120);
    assert.equal(
      /addressee_decision|addressee_fallback/.test(h.readLog()),
      false,
    );
    assert.equal(/addressee_response_suppressed/.test(h.readLog()), false);
    await h.waitFor(
      () => h.readTranscript().some((r) => r.role === "caller"),
      "the off transcript row",
    );
    const row = h.readTranscript().find((r) => r.role === "caller");
    assert.equal("addressee" in row, false, "no addressee field in off mode");
    h.modelAsk("call_off_1", UNADDRESSED);
    await h.waitFor(
      () => h.asks().some((m) => m.id === "call_off_1"),
      "the model ask",
    );
    assert.equal(jev.requests.length, 0, "off makes no Jev request");
  } finally {
    await h.close();
    await jev.close();
  }
});

test("shadow: logs the addressee decision and changes nothing", async () => {
  const jev = await startJevServer({ addressedP: () => 0.05 });
  const h = await startHarness({
    addressee: "shadow",
    systemone: "off",
    jevUrl: jev.url,
    turns: [{ text: UNADDRESSED, reply: "Сейчас проверю" }],
  });
  try {
    await h.waitFor(
      () => /addressee_decision/.test(h.readLog()),
      "the shadow addressee decision",
    );
    const decision = JSON.parse(
      h
        .logLine(/addressee_decision/)
        .slice(h.logLine(/addressee_decision/).indexOf("{")),
    );
    assert.equal(decision.addressed, false);
    assert.equal(decision.action, "suppress");
    assert.equal(decision.mode, "shadow");
    assert.equal(jev.requests.length, 1, "one addressed request in shadow");
    await sleep(150);
    // Nothing was suppressed or blocked, and the row has no addressee field.
    assert.equal(/addressee_response_suppressed/.test(h.readLog()), false);
    assert.equal(/addressee_ask_blocked/.test(h.readLog()), false);
    await h.waitFor(
      () => h.readTranscript().some((r) => r.role === "caller"),
      "the shadow transcript row",
    );
    const row = h.readTranscript().find((r) => r.role === "caller");
    assert.equal(
      "addressee" in row,
      false,
      "shadow records no addressee field",
    );
    // The promise fallback still fires exactly as it does today.
    await h.waitFor(
      () => h.asks().some((m) => m.id.startsWith("fallback_")),
      "the promise fallback ask in shadow",
    );
    assert.equal(
      h.asks().find((m) => m.id.startsWith("fallback_")).request,
      UNADDRESSED,
    );
  } finally {
    await h.close();
    await jev.close();
  }
});

for (const mode of ["hold", "500"]) {
  test(`on: Jev failure (${mode}) fails open as addressed and leaves the ask path unchanged`, async () => {
    const jev = await startJevServer({ mode });
    const h = await startHarness({
      addressee: "on",
      systemone: "off",
      jevUrl: jev.url,
      turns: [{ text: ADDRESSED, reply: "Готово." }],
      extraEnv: { FISH_VOICE_SYSTEMONE_TIMEOUT_MS: "250" },
    });
    try {
      await h.waitFor(
        () => /addressee_fallback/.test(h.readLog()),
        "the addressee_fallback log",
      );
      await h.waitFor(
        () => /addressee_decision/.test(h.readLog()),
        "the fail-open addressee decision",
      );
      const decision = JSON.parse(
        h
          .logLine(/addressee_decision/)
          .slice(h.logLine(/addressee_decision/).indexOf("{")),
      );
      assert.equal(
        decision.addressed,
        true,
        "fail-open keeps the turn addressed",
      );
      assert.equal(decision.action, "fail_open");
      assert.equal(decision.reason, "error");
      assert.equal(typeof decision.error, "string");
      if (mode === "hold") {
        assert.match(decision.error, /abort|timeout/i);
      }
      await h.waitFor(
        () =>
          h
            .readTranscript()
            .some((r) => r.role === "caller" && r.text === ADDRESSED),
        "the caller row",
      );
      const row = h
        .readTranscript()
        .find((r) => r.role === "caller" && r.text === ADDRESSED);
      assert.ok(row, "the caller row is recorded");
      assert.equal(row.addressee.addressed, true);
      assert.equal(row.addressee.action, "fail_open");
      assert.equal(/addressee_response_suppressed/.test(h.readLog()), false);
      // The model ask path is untouched by the failure.
      h.modelAsk("call_after_fail", ADDRESSED);
      await h.waitFor(
        () => h.asks().some((m) => m.id === "call_after_fail"),
        "the model ask after the addressee failure",
      );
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
}

test("on + rule arm: suppresses only a turn with no address cue and no direct reply, with no Jev request", async () => {
  const jev = await startJevServer({ addressedP: () => 0.05 });
  const h = await startHarness({
    addressee: "on",
    systemone: "off",
    jevUrl: jev.url,
    turns: [
      { text: UNADDRESSED, reply: "Сейчас проверю" },
      { text: ADDRESSED, reply: "Готово." },
    ],
    extraEnv: { FISH_VOICE_ADDRESSEE_ARM: "rule" },
  });
  try {
    await h.waitFor(
      () =>
        /addressee_decision/.test(h.readLog()) &&
        /"arm":"rule"/.test(h.readLog()),
      "the rule-arm decisions",
    );
    const readDecisions = () =>
      h
        .readLog()
        .split("\n")
        .filter((line) => / addressee_decision /.test(line))
        .map((line) => JSON.parse(line.slice(line.indexOf("{"))));
    const turn1 = readDecisions().find((d) => d.item_id === "item_turn_1");
    assert.equal(turn1.addressed, false);
    assert.equal(turn1.action, "suppress");
    assert.equal(turn1.arm, "rule");
    // The suppression is logged after the decision line, with a trace write in
    // between; wait for it instead of reading the file once.
    await h.waitFor(
      () => /addressee_response_suppressed.*resp_item_turn_1/.test(h.readLog()),
      "the turn 1 response suppression",
    );
    await h.waitFor(
      () => readDecisions().some((d) => d.item_id === "item_turn_2"),
      "the turn 2 rule decision",
    );
    const line2 = readDecisions().find((d) => d.item_id === "item_turn_2");
    assert.equal(line2.addressed, true);
    assert.equal(line2.action, "address");
    assert.equal(
      h.logLine(/addressee_response_suppressed.*resp_item_turn_2/),
      undefined,
      "the addressed turn is not suppressed",
    );
    assert.equal(jev.requests.length, 0, "the rule arm makes no Jev request");
  } finally {
    await h.close();
    await jev.close();
  }
});

// ---------------------------------------------------------------------------
// Speaker binding across a later cleared turn
// ---------------------------------------------------------------------------

/** Deterministic fake sherpa addon + an enrolled owner centroid: the loud
 *  owner tone embeds onto the owner axis, the quieter colleague tone onto an
 *  orthogonal one, so the gate commits the first turn and clears the second
 *  as unknown_speaker. */
function ownerSpeakerFixture(tmp) {
  const model = join(
    tmp,
    "models",
    "3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx",
  );
  mkdirSync(dirname(model), { recursive: true });
  writeFileSync(model, "");
  mkdirSync(join(tmp, "node_modules", "sherpa-onnx-node"), {
    recursive: true,
  });
  writeFileSync(
    join(tmp, "node_modules", "sherpa-onnx-node", "index.js"),
    [
      "class SpeakerEmbeddingExtractor {",
      "  constructor(config) {",
      "    if (!config || !config.model) throw new Error('model required');",
      "    this.dim = 4;",
      "  }",
      "  createStream() {",
      "    return {",
      "      samples: null,",
      "      acceptWaveform({ samples, sampleRate }) {",
      "        if (sampleRate !== 16000) throw new Error('expected 16 kHz');",
      "        this.samples = samples;",
      "      },",
      "    };",
      "  }",
      "  compute(stream) {",
      "    let peak = 0;",
      "    for (const s of stream.samples || []) {",
      "      const v = Math.abs(s);",
      "      if (v > peak) peak = v;",
      "    }",
      "    if (peak > 0.15) return Float32Array.from([1, 0, 0, 0]);",
      "    if (peak > 0.03) return Float32Array.from([0, 1, 0, 0]);",
      "    return Float32Array.from([0, 0, 1, 0]);",
      "  }",
      "}",
      "module.exports = { SpeakerEmbeddingExtractor };",
    ].join("\n"),
  );
  writeFileSync(
    join(tmp, "package.json"),
    JSON.stringify({ name: "voice-fixture" }),
  );
  mkdirSync(join(tmp, "memory"), { recursive: true });
  const enrollment = {
    at: "2026-12-22T00:00:00.000Z",
    kind: "enroll",
    personId: "owner",
    name: "Owner",
    centroid: [1, 0, 0, 0],
    dim: 4,
    by: "system",
  };
  writeFileSync(
    join(tmp, "memory", "enrollments.jsonl"),
    JSON.stringify(enrollment) + "\n",
  );
  writeFileSync(
    join(tmp, "memory", "people.json"),
    JSON.stringify({
      owner: {
        id: "owner",
        name: "Owner",
        aliases: [],
        centroid: [1, 0, 0, 0],
        dim: 4,
        enrolledAt: enrollment.at,
        enrolledBy: "system",
      },
    }),
  );
}

/** Two loud turns: owner first, then a colleague whose embedding misses the
 *  owner centroid, long enough to clear as unknown_speaker, not too_short. */
function ownerThenColleagueInput(file) {
  const rate = 24000;
  const silence = (s) => Buffer.alloc(Math.round(rate * 2 * s));
  const tone = (s, amp) => {
    const buf = Buffer.alloc(Math.round(rate * 2 * s));
    for (let i = 0; i < buf.length / 2; i++) buf.writeInt16LE(amp, i * 2);
    return buf;
  };
  writeFileSync(
    file,
    Buffer.concat([
      silence(0.2),
      tone(2.0, 8000),
      silence(0.9),
      tone(2.0, 3000),
      silence(0.9),
    ]),
  );
}

test("manual: an owner commit keeps its speaker for the transcript row and the fallback ask after a later turn is cleared", async () => {
  const OWNER_TEXT = "Бриджет, проверь почту;";
  const h = await startHarness({
    addressee: "off",
    systemone: "off",
    turns: [{ text: OWNER_TEXT, reply: "Спрошу у Бриджета." }],
    transcriptDelayMs: 3000,
    doneDelayMs: 3800,
    setup: ownerSpeakerFixture,
    inputBuilder: ownerThenColleagueInput,
    extraEnv: {
      FISH_VOICE_SPK: "1",
      FISH_VOICE_SPK_OVERRIDE: "",
      FISH_VOICE_CALIBRATION: "1",
    },
  });
  try {
    await h.waitFor(
      () => /"reason":"unknown_speaker"/.test(h.readLog()),
      "the colleague turn cleared after the owner commit",
      15000,
    );
    await h.waitFor(
      () => h.asks().some((m) => m.id.startsWith("fallback_")),
      "the promise fallback ask",
      15000,
    );
    const log = h.readLog();
    const commitAt = log.indexOf("turn_commit");
    const clearAt = log.indexOf('"reason":"unknown_speaker"');
    assert.ok(
      commitAt >= 0 && clearAt > commitAt,
      "the owner commit precedes the cleared colleague turn",
    );
    assert.match(
      log.slice(commitAt, clearAt),
      /"person_id":"owner"/,
      "the committed turn is attributed to the owner",
    );
    const ask = h.asks().find((m) => m.id.startsWith("fallback_"));
    assert.equal(ask.request, OWNER_TEXT);
    assert.equal(
      ask.speaker.personId,
      "owner",
      `fallback ask speaker: ${JSON.stringify(ask.speaker)}`,
    );
    await h.waitFor(
      () =>
        h
          .readTranscript()
          .some((r) => r.role === "caller" && r.text === OWNER_TEXT),
      "the caller transcript row",
      15000,
    );
    const row = h
      .readTranscript()
      .find((r) => r.role === "caller" && r.text === OWNER_TEXT);
    assert.equal(
      row.speaker?.personId,
      "owner",
      `transcript speaker: ${JSON.stringify(row.speaker)}`,
    );
    assert.equal(row.speaker?.name, "Owner");
    assert.match(
      h.logLine(/speaker_calibration/),
      /"decision":"commit"/,
      "the calibration log records the committed turn",
    );
    assert.match(
      h.logLine(/speaker_calibration/),
      /"bestScore"/,
      "the calibration log carries the best score",
    );
    assert.ok(
      h.logLine(/ speaker_decision /),
      "speaker_decision is logged in manual mode",
    );
    assert.match(
      h.readLog(),
      /turn_commit .*"margin":/,
      "turn_commit logs the margin",
    );
    assert.match(
      h.readLog(),
      /turn_cleared .*"margin":/,
      "turn_cleared logs the margin",
    );
  } finally {
    await h.close();
  }
});

test("manual: a model ask_braid call after a later cleared turn keeps the committed owner speaker", async () => {
  const OWNER_TEXT = "Бриджет, проверь почту;";
  const h = await startHarness({
    addressee: "off",
    systemone: "off",
    turns: [{ text: OWNER_TEXT, reply: "Готово." }],
    transcriptDelayMs: 2000,
    doneDelayMs: 800,
    setup: ownerSpeakerFixture,
    inputBuilder: ownerThenColleagueInput,
    extraEnv: {
      FISH_VOICE_SPK: "1",
      FISH_VOICE_SPK_OVERRIDE: "",
      FISH_VOICE_INPUT_SPEED: "2",
    },
  });
  try {
    await h.waitFor(
      () => /"reason":"unknown_speaker"/.test(h.readLog()),
      "the colleague turn cleared after the owner commit",
      12000,
    );
    await h.waitFor(
      () =>
        h
          .readTranscript()
          .some((r) => r.role === "caller" && r.text === OWNER_TEXT),
      "the caller transcript row after the cleared turn",
      12000,
    );
    h.modelAsk("call_owner_1", OWNER_TEXT);
    await h.waitFor(
      () => h.asks().some((m) => m.id === "call_owner_1"),
      "the model ask after the cleared turn",
      12000,
    );
    const ask = h.asks().find((m) => m.id === "call_owner_1");
    assert.equal(ask.request, OWNER_TEXT);
    assert.equal(
      ask.speaker.personId,
      "owner",
      `model ask speaker: ${JSON.stringify(ask.speaker)}`,
    );
    assert.equal(ask.speaker.name, "Owner");
  } finally {
    await h.close();
  }
});

test("the session carries the configured language into speech and caller transcripts", async () => {
  const h = await startHarness({
    extraEnv: { FISH_VOICE_LANGUAGE: "ru" },
    turns: [{ text: "Бриджет, привет", reply: "Привет." }],
  });
  try {
    const update = h.serverSeen.find(
      (event) => event.type === "session.update",
    );
    assert.ok(update, "a session.update reached the server");
    assert.deepEqual(update.session.audio.input.transcription, {
      language: "ru",
    });
    assert.equal(update.session.fish.language, "ru");
  } finally {
    await h.close();
  }
});

/** Rewrite config.json with a strictly later mtime so the client's mtime
 *  check cannot miss the change on a coarse filesystem clock. */
function rewriteConfig(tmp, value) {
  const path = join(tmp, "config.json");
  writeFileSync(path, JSON.stringify(value) + "\n");
  utimesSync(path, new Date(), new Date(Date.now() + 1000));
}

test("a language change in config.json applies at the next connection", async () => {
  const h = await startHarness({
    dropEnv: ["FISH_VOICE_LANGUAGE"],
    setup: (tmp) =>
      writeFileSync(
        join(tmp, "config.json"),
        JSON.stringify({ language: "en" }) + "\n",
      ),
    turns: [{ text: "Бриджет, привет", reply: "Привет." }],
  });
  try {
    const updates = () =>
      h.serverSeen.filter((event) => event.type === "session.update");
    await h.waitFor(() => updates().length >= 1, "the first session.update");
    assert.equal(updates()[0].session.fish.language, "en");
    assert.deepEqual(updates()[0].session.audio.input.transcription, {
      language: "en",
    });

    rewriteConfig(h.tmp, { language: "de" });
    h.drop();
    await h.waitFor(
      () => updates().length >= 2,
      "the session.update of the next connection",
    );
    const next = updates()[1];
    assert.equal(next.session.fish.language, "de");
    assert.deepEqual(next.session.audio.input.transcription, {
      language: "de",
    });
  } finally {
    await h.close();
  }
});

test("the addressee switch in config.json applies on the next turn", async () => {
  // The harness environment sets the addressee switch by default; drop it so
  // the file is the only source, then enable the gate while the client runs.
  const h = await startHarness({
    dropEnv: [
      "FISH_VOICE_ADDRESSEE",
      "FISH_VOICE_ADDRESSEE_ARM",
      "FISH_VOICE_ADDRESSEE_CUES",
    ],
    setup: (tmp) =>
      writeFileSync(
        join(tmp, "config.json"),
        JSON.stringify({ addressee: "off", addresseeArm: "rule" }) + "\n",
      ),
    turns: [
      { text: "Бриджет, привет", reply: "Привет." },
      { text: "Бри, ещё раз", reply: "Ещё." },
    ],
    inputBuilder: (file) => {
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
          silence(0.9),
          silence(1.5),
          tone(0.45),
          silence(0.9),
        ]),
      );
    },
  });
  try {
    await h.waitFor(
      () => / response_done /.test(h.readLog()),
      "the first turn to complete with the gate off",
    );
    assert.equal(
      h.logLine(/ addressee_decision /),
      undefined,
      "no addressee decision while the switch is off",
    );
    rewriteConfig(h.tmp, { addressee: "shadow", addresseeArm: "rule" });
    await h.waitFor(
      () => / addressee_decision .*"mode":"shadow"/.test(h.readLog()),
      "the addressee decision on the turn after the switch",
    );
    assert.match(
      h.logLine(/ addressee_decision .*"mode":"shadow"/),
      /"addressed":true/,
      "the rule arm sees the Бри address cue",
    );
    assert.match(
      h.readLog(),
      /voice_config_reloaded[^\n]*"addressee":"shadow"/,
      "the config reload was logged with the switch",
    );
  } finally {
    await h.close();
  }
});

test("a tool output produced while the socket is down is flushed after reconnect", async () => {
  const h = await startHarness({
    addressee: "off",
    systemone: "off",
    turns: [{ text: "Бриджет, проверь почту", reply: "Проверяю." }],
  });
  try {
    const updates = () =>
      h.serverSeen.filter((event) => event.type === "session.update");
    const receivedOutput = () =>
      h.serverSeen.some(
        (e) =>
          e.type === "conversation.item.create" &&
          e.item?.type === "function_call_output" &&
          e.item?.call_id === "call_queued",
      );
    await h.waitFor(() => updates().length >= 1, "the first session.update");
    h.modelAsk("call_queued", "проверь почту");
    await h.waitFor(
      () => h.asks().some((m) => m.id === "call_queued"),
      "the ask forwarded",
    );
    const ask = h.asks().find((m) => m.id === "call_queued");
    h.drop();
    await h.waitFor(() => /ws_close/.test(h.readLog()), "the socket close");
    h.sendParent({ type: "answer", id: ask.id, text: "Почта проверена." });
    await h.waitFor(
      () => /tool_output_queued[^\n]*"call_id":"call_queued"/.test(h.readLog()),
      "the tool output queued while the socket was down",
    );
    assert.equal(
      receivedOutput(),
      false,
      "the output must not reach the server while the socket is down",
    );
    await h.waitFor(
      () => updates().length >= 2,
      "the reconnected session.update",
      12000,
    );
    await h.waitFor(
      receivedOutput,
      "the queued function_call_output flushed after reconnect",
    );
    assert.match(
      h.readLog(),
      /tool_output_flushed[^\n]*"call_id":"call_queued"[^\n]*"remaining":0/,
    );
  } finally {
    await h.close();
  }
});
