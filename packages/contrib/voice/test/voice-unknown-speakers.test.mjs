// Unknown-voice clustering, explicit enrolment over IPC, and capability
// invariants. The pure tests drive the store directly; the client tests run
// against an empty/mock Fish socket and a deterministic fake sherpa addon.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { test } from "node:test";

import { createUnknownSpeakers } from "../unknown-speakers.mjs";
import { createVoiceMemory } from "../voice-memory.mjs";

const require = createRequire(import.meta.url);
const { WebSocketServer } = require("ws");

const VOICE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLIENT = join(VOICE_DIR, "fish-realtime-voice.mjs");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function emptyEnv(extra = {}) {
  const env = { ...process.env };
  for (const name of [
    "FISH_VOICE_ADDRESSEE",
    "FISH_VOICE_ADDRESSEE_ARM",
    "FISH_VOICE_CALIBRATION",
    "FISH_VOICE_SPK_OVERRIDE",
    "FISH_VOICE_SPK",
  ])
    delete env[name];
  return { ...env, ...extra };
}

function parseLog(file) {
  try {
    return readFileSync(file, "utf8")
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
  } catch {
    return [];
  }
}

function readLog(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function seedUnknown(dir, clusters) {
  const memoryDir = join(dir, "memory");
  mkdirSync(memoryDir, { recursive: true });
  const lines = [];
  const at = new Date().toISOString();
  for (const { embedding, score = 0.2 } of clusters) {
    lines.push(
      JSON.stringify({
        embedding,
        at,
        speechMs: 900,
        bestScore: score,
        durSec: 1.8,
        rmsDb: -30,
      }),
    );
  }
  writeFileSync(join(memoryDir, "unknown.jsonl"), lines.join("\n") + "\n");
}

function startClient(dir, extraEnv = {}) {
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
  const ipc = [];
  let stdoutBuffer = "";
  child.stdout.on("data", (d) => {
    stdoutBuffer += d.toString();
    let index;
    while ((index = stdoutBuffer.indexOf("\n")) >= 0) {
      const line = stdoutBuffer.slice(0, index);
      stdoutBuffer = stdoutBuffer.slice(index + 1);
      if (line.trim()) {
        try {
          ipc.push(JSON.parse(line));
        } catch {
          /* only JSON IPC lines are expected */
        }
      }
    }
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  async function waitFor(predicate, what, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await sleep(20);
    }
    throw new Error(
      `timeout waiting for ${what}\nstderr: ${stderr}\nlog:\n${readLog(logFile)}\nipc:\n${JSON.stringify(ipc, null, 1)}`,
    );
  }
  function send(message) {
    child.stdin.write(JSON.stringify(message) + "\n");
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
  return { child, ipc, logFile, waitFor, send, stop, stderr: () => stderr };
}

test("unknown clustering: three similar turns make one candidate, a different voice another; bounded, persistent, aged out", () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-unknown-pure-"));
  const now = Date.parse("2026-12-23T00:00:00Z");
  try {
    const store = createUnknownSpeakers({ dir, now: () => now });
    const at = new Date(now).toISOString();
    const first = store.observe({
      embedding: [1, 0, 0, 0],
      at,
      speechMs: 900,
      bestScore: 0.2,
      durSec: 1.8,
      rmsDb: -30,
    });
    assert.equal(first.candidate, null);
    assert.equal(first.becameCandidate, false);
    const second = store.observe({
      embedding: [0.99, 0.05, 0, 0],
      at,
      speechMs: 950,
      bestScore: 0.3,
      durSec: 1.9,
      rmsDb: -28,
    });
    assert.equal(second.candidate, null);
    const third = store.observe({
      embedding: [0.98, -0.05, 0, 0],
      at,
      speechMs: 1000,
      bestScore: 0.4,
      durSec: 2.0,
      rmsDb: -26,
    });
    assert.equal(third.becameCandidate, true);
    assert.equal(third.candidate.candidateId, "cand_1");
    assert.equal(third.candidate.size, 3);
    assert.equal(third.candidate.meanScore, 0.3);
    assert.equal(typeof third.candidate.suggestedLabel, "string");
    assert.equal(third.candidate.firstSeen, at);
    assert.equal(third.candidate.lastSeen, at);
    assert.equal("embedding" in third.candidate, false);
    assert.equal("centroid" in third.candidate, false);

    const fourth = store.observe({
      embedding: [1, 0.01, 0, 0],
      at,
      speechMs: 1000,
      bestScore: 0.5,
      durSec: 2.0,
      rmsDb: -25,
    });
    assert.equal(fourth.grew, true);
    assert.equal(fourth.becameCandidate, false);
    assert.equal(fourth.candidate.candidateId, "cand_1");
    assert.equal(fourth.candidate.size, 4);

    const other1 = store.observe({
      embedding: [0, 1, 0, 0],
      at,
      bestScore: 0.1,
    });
    const other2 = store.observe({
      embedding: [0, 0.99, 0, 0],
      at,
      bestScore: 0.1,
    });
    const other3 = store.observe({
      embedding: [0, 0.98, 0.02, 0],
      at,
      bestScore: 0.1,
    });
    assert.equal(other1.candidate, null);
    assert.equal(other2.candidate, null);
    assert.equal(other3.becameCandidate, true);
    assert.equal(other3.candidate.candidateId, "cand_2");
    assert.equal(other3.candidate.size, 3);
    assert.deepEqual(
      store.candidates().map((candidate) => candidate.candidateId),
      ["cand_1", "cand_2"],
    );

    assert.ok(existsSync(store.file));
    const persisted = readFileSync(store.file, "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(persisted.length, 7);
    assert.ok(Array.isArray(persisted[0].embedding));

    // A candidate never creates a person or a capability by itself.
    assert.equal(existsSync(join(dir, "memory", "people.json")), false);
    assert.equal(existsSync(join(dir, "memory", "permissions.jsonl")), false);

    const centroid = store.centroid("cand_1");
    assert.equal(centroid.length, 4);
    assert.equal(store.centroid("missing"), null);
    assert.equal(store.forget("cand_2"), true);
    assert.equal(store.forget("cand_2"), false);
    assert.deepEqual(
      store.candidates().map((candidate) => candidate.candidateId),
      ["cand_1"],
    );

    const reloaded = createUnknownSpeakers({ dir, now: () => now });
    assert.deepEqual(
      reloaded
        .candidates()
        .map((candidate) => [candidate.candidateId, candidate.size]),
      [
        ["cand_1", 4],
        ["cand_2", 3],
      ],
      "forget is in-memory; the append-only file still replays both clusters",
    );

    for (let i = 0; i < 205; i += 1) {
      store.observe({ embedding: [1, 0, 0, 0], at, bestScore: 0.2 });
    }
    assert.equal(store.observationCount(), 200);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unknown store drops entries older than 14 days on load", () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-unknown-age-"));
  const now = Date.parse("2026-12-23T00:00:00Z");
  try {
    const memoryDir = join(dir, "memory");
    mkdirSync(memoryDir, { recursive: true });
    const old = new Date(now - 15 * 24 * 60 * 60 * 1000).toISOString();
    const recent = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString();
    const entry = (at, embedding) =>
      JSON.stringify({
        embedding,
        at,
        speechMs: 900,
        bestScore: 0.2,
        durSec: 1.8,
        rmsDb: -30,
      });
    writeFileSync(
      join(memoryDir, "unknown.jsonl"),
      [
        entry(old, [0, 0, 1, 0]),
        entry(recent, [1, 0, 0, 0]),
        entry(recent, [0.99, 0.02, 0, 0]),
      ].join("\n") + "\n",
    );
    const store = createUnknownSpeakers({ dir, now: () => now });
    assert.deepEqual(store.candidates(), []);
    assert.equal(store.observationCount(), 2);
    const third = store.observe({
      embedding: [0.98, -0.02, 0, 0],
      at: new Date(now).toISOString(),
      bestScore: 0.3,
    });
    assert.equal(third.becameCandidate, true);
    assert.equal(third.candidate.size, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("IPC commands: malformed enrolments change nothing, enrolments and capabilities follow the invariants", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-unknown-ipc-"));
  seedUnknown(dir, [
    ...Array.from({ length: 3 }, () => ({ embedding: [1, 0, 0, 0] })),
    ...Array.from({ length: 3 }, () => ({ embedding: [0, 1, 0, 0] })),
    ...Array.from({ length: 3 }, () => ({ embedding: [0, 0, 1, 0] })),
  ]);
  const client = startClient(dir, { FISH_VOICE_SPK: "0" });
  try {
    await client.waitFor(
      () =>
        client.ipc.some(
          (message) =>
            message.type === "speaker_candidates" &&
            message.candidates?.length === 3,
        ),
      "initial speaker_candidates",
    );
    const initial = client.ipc.find(
      (message) =>
        message.type === "speaker_candidates" &&
        message.candidates.length === 3,
    );
    assert.deepEqual(
      initial.candidates.map((candidate) => [
        candidate.candidateId,
        candidate.size,
      ]),
      [
        ["cand_1", 3],
        ["cand_2", 3],
        ["cand_3", 3],
      ],
    );
    assert.doesNotMatch(JSON.stringify(initial), /embedding|centroid/);

    async function command(message, type) {
      const before = client.ipc.length;
      client.send(message);
      await client.waitFor(
        () => client.ipc.slice(before).some((entry) => entry.type === type),
        `${type} for ${JSON.stringify(message)}`,
      );
      return client.ipc.slice(before).find((entry) => entry.type === type);
    }

    const unknownCandidate = await command(
      {
        type: "enroll_speaker",
        candidateId: "cand_missing",
        personId: "alice",
        name: "Alice",
      },
      "enroll_result",
    );
    assert.equal(unknownCandidate.ok, false);
    assert.equal(unknownCandidate.error, "unknown_candidate");
    const badPerson = await command(
      {
        type: "enroll_speaker",
        candidateId: "cand_1",
        personId: "bad id",
        name: "Alice",
      },
      "enroll_result",
    );
    assert.equal(badPerson.ok, false);
    assert.equal(badPerson.error, "invalid_person_id");
    const unknownPerson = await command(
      {
        type: "enroll_speaker",
        candidateId: "cand_1",
        personId: "unknown",
        name: "Alice",
      },
      "enroll_result",
    );
    assert.equal(unknownPerson.ok, false);
    assert.equal(unknownPerson.error, "invalid_person_id");
    const emptyName = await command(
      {
        type: "enroll_speaker",
        candidateId: "cand_1",
        personId: "alice",
        name: "   ",
      },
      "enroll_result",
    );
    assert.equal(emptyName.ok, false);
    assert.equal(emptyName.error, "invalid_name");
    assert.equal(existsSync(join(dir, "memory", "people.json")), false);
    assert.equal(existsSync(join(dir, "memory", "permissions.jsonl")), false);

    const alice = await command(
      {
        type: "enroll_speaker",
        candidateId: "cand_1",
        personId: "alice",
        name: "Alice",
      },
      "enroll_result",
    );
    assert.deepEqual(alice, {
      type: "enroll_result",
      ok: true,
      personId: "alice",
      name: "Alice",
    });
    let memory = createVoiceMemory(dir);
    assert.equal(memory.people().alice.name, "Alice");
    assert.equal(memory.people().alice.enrolledBy, "owner");
    assert.equal(memory.can("alice", "read_status"), false);
    assert.deepEqual(memory.permissionsFor("alice"), []);
    const enrollRows = readFileSync(
      join(dir, "memory", "enrollments.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(enrollRows[enrollRows.length - 1].by, "owner");

    const bob = await command(
      {
        type: "enroll_speaker",
        candidateId: "cand_2",
        personId: "bob",
        name: "Bob",
        readStatus: true,
      },
      "enroll_result",
    );
    assert.equal(bob.ok, true);
    memory = createVoiceMemory(dir);
    assert.equal(memory.can("bob", "read_status"), true);
    assert.deepEqual(memory.permissionsFor("bob"), ["read_status"]);
    assert.equal(memory.can("bob", "act"), false);
    const permissionRows = readFileSync(
      join(dir, "memory", "permissions.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(permissionRows.length, 1);
    assert.equal(permissionRows[0].capability, "read_status");
    assert.equal(permissionRows[0].by, "owner");

    for (const capability of ["act", "voice_control", "grant", "enroll"]) {
      const refused = await command(
        { type: "grant_capability", personId: "bob", capability },
        "capability_result",
      );
      assert.equal(refused.ok, false, capability);
      assert.equal(refused.reason, "owner_only", capability);
      assert.equal(refused.error, "owner_only", capability);
    }
    const afterRefusals = readFileSync(
      join(dir, "memory", "permissions.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(afterRefusals.length, 1);

    const ownerGrant = await command(
      { type: "grant_capability", personId: "owner", capability: "act" },
      "capability_result",
    );
    assert.equal(ownerGrant.ok, true);
    const unknownCapability = await command(
      { type: "grant_capability", personId: "bob", capability: "teleport" },
      "capability_result",
    );
    assert.equal(unknownCapability.ok, false);
    assert.equal(unknownCapability.error, "unknown_capability");
    const badGrant = await command(
      { type: "grant_capability", personId: "", capability: "read_status" },
      "capability_result",
    );
    assert.equal(badGrant.ok, false);
    assert.equal(badGrant.error, "invalid_person_id");

    const revoked = await command(
      { type: "revoke_capability", personId: "bob", capability: "read_status" },
      "capability_result",
    );
    assert.equal(revoked.ok, true);
    assert.equal(revoked.action, "revoke");
    assert.equal(createVoiceMemory(dir).can("bob", "read_status"), false);

    const forgotten = await command(
      { type: "forget_candidate", candidateId: "cand_3" },
      "forget_result",
    );
    assert.deepEqual(forgotten, {
      type: "forget_result",
      ok: true,
      candidateId: "cand_3",
    });
    const forgottenAgain = await command(
      { type: "forget_candidate", candidateId: "cand_3" },
      "forget_result",
    );
    assert.equal(forgottenAgain.ok, false);
    assert.equal(forgottenAgain.error, "unknown_candidate");
    await client.waitFor(
      () =>
        client.ipc.some(
          (message) =>
            message.type === "speaker_candidates" &&
            message.candidates.length === 0,
        ),
      "empty candidate list after forget",
    );
  } finally {
    const code = await client.stop();
    assert.equal(code, 0, `clean exit\nstderr: ${client.stderr()}`);
    rmSync(dir, { recursive: true, force: true });
  }
});

function fakeSherpa(dir) {
  const moduleDir = join(dir, "node_modules", "sherpa-onnx-node");
  mkdirSync(moduleDir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "voice-test" }),
  );
  writeFileSync(
    join(moduleDir, "package.json"),
    JSON.stringify({
      name: "sherpa-onnx-node",
      version: "0.0.0",
      main: "index.cjs",
    }),
  );
  writeFileSync(
    join(moduleDir, "index.cjs"),
    `class SpeakerEmbeddingExtractor {\n` +
      `  constructor(config) { if (!config || !config.model) throw new Error("model required"); this.dim = 4; }\n` +
      `  createStream() { return { samples: null, acceptWaveform({ samples }) { this.samples = samples; } }; }\n` +
      `  compute(stream) {\n` +
      `    let peak = 0;\n` +
      `    const samples = stream.samples || [];\n` +
      `    for (let i = 0; i < samples.length; i += 1) peak = Math.max(peak, Math.abs(samples[i]));\n` +
      `    return peak > 0.18 ? Float32Array.from([0, 1, 0, 0]) : Float32Array.from([1, 0, 0, 0]);\n` +
      `  }\n` +
      `}\n` +
      `module.exports = { SpeakerEmbeddingExtractor };\n`,
  );
  writeFileSync(join(dir, "model.bin"), "");
}

function voiceInputFile(file, turns = 10) {
  // 1.6 s of speech clears the 1.5 s speaker-match floor on speech-span PCM alone.
  const tone = Buffer.alloc(Math.round(24000 * 2 * 1.6));
  for (let i = 0; i < tone.length / 2; i += 1) tone.writeInt16LE(4000, i * 2);
  const silence = Buffer.alloc(Math.round(24000 * 2 * 1.05));
  const chunks = [Buffer.alloc(Math.round(24000 * 2 * 0.2))];
  for (let i = 0; i < turns; i += 1) chunks.push(tone, silence);
  writeFileSync(file, Buffer.concat(chunks));
}

async function freePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

test("unknown voice stays cleared until enrolled and granted read_status; enrolment reaches the resolver at once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-unknown-client-"));
  const inputFile = join(dir, "input.raw");
  voiceInputFile(inputFile);
  fakeSherpa(dir);
  const seeded = createVoiceMemory(dir);
  seeded.enrollPerson("owner", "Owner", [0, 0, 1, 0], { by: "owner" });
  const observePort = await freePort();
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => wss.once("listening", resolve));
  const port = wss.address().port;
  const sockets = [];
  const serverSeen = [];
  let itemSeq = 0;
  let responseSeq = 0;
  wss.on("connection", (sock) => {
    sockets.push(sock);
    sock.on("message", (raw) => {
      const event = JSON.parse(raw.toString());
      serverSeen.push(event);
      if (event.type === "session.update") {
        sock.send(
          JSON.stringify({
            type: "session.created",
            session: { id: "s_unknown" },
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
        itemSeq += 1;
        sock.send(
          JSON.stringify({
            type: "input_audio_buffer.committed",
            item_id: `item_${itemSeq}`,
          }),
        );
      } else if (event.type === "input_audio_buffer.clear") {
        sock.send(JSON.stringify({ type: "input_audio_buffer.cleared" }));
      } else if (event.type === "response.create") {
        responseSeq += 1;
        const id = `r_${responseSeq}`;
        sock.send(
          JSON.stringify({ type: "response.created", response: { id } }),
        );
        sock.send(
          JSON.stringify({
            type: "response.done",
            response: { id, status: "completed", output: [] },
          }),
        );
      }
    });
  });

  const client = startClient(dir, {
    FISH_VOICE_URL: `ws://127.0.0.1:${port}/v1/realtime?model=realtime-1-mini`,
    FISH_VOICE_TURN_MODE: "manual",
    FISH_VOICE_INPUT_FILE: inputFile,
    FISH_VOICE_INPUT_SPEED: "4",
    FISH_VOICE_SPK_MODEL: join(dir, "model.bin"),
    FISH_VOICE_UI: "on",
    FISH_VOICE_UI_PORT: String(observePort),
    FISH_VOICE_TRACE: "off",
  });
  try {
    await client.waitFor(
      () =>
        client.ipc.some(
          (message) =>
            message.type === "speaker_candidates" &&
            message.candidates.some(
              (candidate) =>
                candidate.candidateId === "cand_1" && candidate.size >= 3,
            ),
        ),
      "unknown cluster candidate",
      10000,
    );
    const candidateMessage = client.ipc
      .filter((message) => message.type === "speaker_candidates")
      .pop();
    assert.doesNotMatch(JSON.stringify(candidateMessage), /embedding|centroid/);
    const beforePeople = createVoiceMemory(dir).people();
    assert.deepEqual(
      Object.keys(beforePeople),
      ["owner"],
      "a candidate is never a person by itself",
    );
    const firstLog = parseLog(client.logFile);
    assert.ok(
      firstLog.some(
        (row) =>
          row.kind === "turn_cleared" && row.data.reason === "unknown_speaker",
      ),
      "the unknown voice was cleared before enrolment",
    );
    assert.equal(
      serverSeen.some((event) => event.type === "input_audio_buffer.commit"),
      false,
      "no unknown turn is committed",
    );

    const observeDeadline = Date.now() + 3000;
    let candidateEvent = null;
    while (Date.now() < observeDeadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${observePort}/state`);
        if (response.ok) {
          const state = await response.json();
          candidateEvent = state.find(
            (record) => record.type === "speaker_candidate",
          );
          if (candidateEvent) break;
        }
      } catch {
        /* server still starting */
      }
      await sleep(25);
    }
    assert.ok(candidateEvent, "speaker_candidate observe event was emitted");
    assert.equal(candidateEvent.candidateId, "cand_1");
    assert.ok(candidateEvent.size >= 3);
    assert.doesNotMatch(JSON.stringify(candidateEvent), /embedding|centroid/);

    client.send({
      type: "enroll_speaker",
      candidateId: "cand_1",
      personId: "alice",
      name: "Alice",
    });
    await client.waitFor(
      () =>
        client.ipc.some(
          (message) => message.type === "enroll_result" && message.ok === true,
        ),
      "enrol_result",
    );
    await client.waitFor(
      () =>
        parseLog(client.logFile).some(
          (row) =>
            row.kind === "turn_cleared" &&
            row.data.person_id === "alice" &&
            row.data.reason === "not_permitted",
        ),
      "the resolver to recognise alice immediately and still clear her without read_status",
      10000,
    );
    assert.equal(
      parseLog(client.logFile).some(
        (row) => row.kind === "turn_commit" && row.data.person_id === "alice",
      ),
      false,
      "enrolment without read_status never commits",
    );

    client.send({
      type: "grant_capability",
      personId: "alice",
      capability: "read_status",
    });
    await client.waitFor(
      () =>
        client.ipc.some(
          (message) =>
            message.type === "capability_result" &&
            message.ok === true &&
            message.capability === "read_status",
        ),
      "read_status grant",
    );
    await client.waitFor(
      () =>
        parseLog(client.logFile).some(
          (row) =>
            row.kind === "turn_commit" &&
            row.data.person_id === "alice" &&
            row.data.reason === "speaker_permitted",
        ),
      "alice's turn to commit after the read_status grant",
      10000,
    );
    const memory = createVoiceMemory(dir);
    assert.equal(memory.people().alice.name, "Alice");
    assert.equal(memory.people().alice.enrolledBy, "owner");
    assert.equal(memory.can("alice", "read_status"), true);
    assert.equal(memory.can("alice", "act"), false);
    const unknownLines = readFileSync(
      join(dir, "memory", "unknown.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.ok(unknownLines.length >= 3);
    assert.ok(Array.isArray(unknownLines[0].embedding));
    assert.doesNotMatch(readLog(client.logFile), /embedding/);
  } finally {
    const code = await client.stop();
    assert.equal(code, 0, `clean exit\nstderr: ${client.stderr()}`);
    for (const sock of sockets) {
      try {
        sock.terminate();
      } catch {
        /* closed */
      }
    }
    wss.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
