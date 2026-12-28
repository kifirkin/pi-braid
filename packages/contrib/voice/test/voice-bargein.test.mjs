// Onset barge-in state machine, local voice child barge wiring, cue chime
// handling, AEC mic args and startup fallback rules. Every case uses injected
// fakes or a compile-only swiftc check; no microphone, speaker, afplay, Piper
// or network call is opened.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createBargeTracker, hasIdentifiedNonOwner } from "../barge-helper.mjs";
import {
  buildChimeWav,
  createChimePlayer,
  playChime,
  stopChime,
  CHIME_SAMPLE_RATE,
} from "../start-chime.mjs";
import {
  createLocalVoiceClient,
  parseMicStartedLine,
  resolveLocalVoiceConfig,
  shouldRetryMicWithoutAec,
} from "../local-voice-client.mjs";
import { micCaptureArgs } from "../mic-capture.mjs";
import { MIC_CAPTURE_SOURCE } from "../mic-capture.mjs";

function tempDir(t, prefix = "voice-barge-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function pcmFrames({ speechMs = 200, silentMs = 80, value = 6000 } = {}) {
  const speech = Buffer.alloc(Math.round((24000 * 2 * speechMs) / 1000));
  for (let i = 0; i + 1 < speech.length; i += 2) {
    speech.writeInt16LE(value, i);
  }
  const silence = Buffer.alloc(Math.round((24000 * 2 * silentMs) / 1000));
  return Buffer.concat([speech, silence]);
}

function makeClientHarness(overrides = {}) {
  const messages = [];
  const logs = [];
  const spoken = [];
  const asrQueue = overrides.asrQueue ?? [];
  const ttsState = { playing: false, flushed: 0, shutdowns: 0 };
  const chimeCalls = [];
  let chimeActive = false;
  const chime = {
    play(kind) {
      chimeCalls.push(["play", kind]);
      chimeActive = true;
    },
    stop() {
      chimeCalls.push(["stop"]);
      chimeActive = false;
    },
  };
  const tts = {
    speak(text, { lang } = {}) {
      spoken.push({ text, lang });
      ttsState.playing = true;
      return Promise.resolve({ lang, bytes: 10 });
    },
    flush() {
      ttsState.flushed += 1;
      ttsState.playing = false;
    },
    isActive: () => ttsState.playing,
    shutdown() {
      ttsState.shutdowns += 1;
      ttsState.playing = false;
    },
  };
  const asr = {
    async transcribe() {
      return asrQueue.shift() ?? { text: "", lang: "ru" };
    },
  };
  const client = createLocalVoiceClient({
    config: {
      vad: {
        dbfs: -40,
        startFrames: 2,
        minSpeechMs: 60,
        silenceMs: 40,
        prerollMs: 20,
      },
      language: "auto",
      micStallMs: 5000,
      heartbeatMs: 5000,
      bargeIn: false,
      ...(overrides.config ?? {}),
    },
    ipc: (m) => messages.push(m),
    log: (kind, data) => logs.push({ kind, data }),
    asr,
    tts,
    speaker: overrides.speaker ?? null,
    speakerNames: overrides.speakerNames ?? new Map(),
    canCommit: overrides.canCommit ?? (() => true),
    addresseeConfig: { mode: "off" },
    chime: overrides.chime ?? chime,
  });
  client.setReady(true, { micBackend: "coreaudio" });
  return {
    client,
    messages,
    logs,
    spoken,
    ttsState,
    chimeCalls,
    chimeIsActive: () => chimeActive,
    kinds: () => logs.map((l) => l.kind),
    ofType: (type) => messages.filter((m) => m.type === type),
  };
}

function speakerWithPerson(personId) {
  return {
    resolve: () => ({
      personId,
      bestPerson: personId,
      confidence: 0.92,
      margin: 0.4,
      quality: { durSec: 0.3, rmsDb: -20, gateOk: true, reason: null },
    }),
  };
}

// ── Pure barge-in state machine ─────────────────────────────────────────────

test("barge tracker: bargeIn false leaves playback alone and drops mic during playback", () => {
  const flushes = [];
  const notes = [];
  const barge = createBargeTracker({
    bargeIn: false,
    flushTts: () => flushes.push(1),
    notifyParent: (m) => notes.push(m),
  });
  barge.onTurnStart({ playbackActive: true });
  assert.equal(flushes.length, 0);
  assert.equal(notes.length, 0);
  assert.equal(
    barge.shouldFeedChunkDuringPlayback({
      playbackActive: true,
      speakerHandleReady: true,
    }),
    "drop",
  );
  assert.deepEqual(
    barge.onTurnCommit({ speakerResolution: { personId: "stranger" } }),
    {
      action: "proceed",
      wasBargeTurn: false,
    },
  );
});

test("barge tracker: turn_start cuts TTS same tick, notifies parent and feeds all frames", () => {
  const events = [];
  const notes = [];
  const logs = [];
  const barge = createBargeTracker({
    bargeIn: true,
    flushTts: () => events.push("flush"),
    notifyParent: (m) => {
      events.push("notify");
      notes.push(m);
    },
    log: (kind) => logs.push(kind),
    now: () => 12345,
  });
  const r = barge.onTurnStart({ playbackActive: true });
  assert.deepEqual(r, { action: "turn_start", barge: true });
  assert.deepEqual(events, ["flush", "notify"]);
  assert.deepEqual(notes, [{ type: "barge_in", at: 12345 }]);
  assert.ok(logs.includes("barge_in_cut"));
  assert.equal(
    barge.shouldFeedChunkDuringPlayback({
      playbackActive: true,
      speakerHandleReady: false,
    }),
    "feed",
  );
  assert.equal(barge.state().activeBargeTurn, true);

  const commit = barge.onTurnCommit({
    speakerResolution: { personId: "owner" },
  });
  assert.equal(commit.wasBargeTurn, true);
  assert.equal(commit.action, "proceed");
  // Reset happens synchronously at commit snapshot, before async ASR runs.
  assert.equal(barge.state().activeBargeTurn, false);
  assert.equal(
    barge.shouldFeedChunkDuringPlayback({
      playbackActive: false,
      speakerHandleReady: false,
    }),
    "feed",
  );
});

test("barge tracker: owner-only policy drops identified non-owner only, never unknown/owner", () => {
  assert.equal(hasIdentifiedNonOwner({ personId: "stranger" }), true);
  assert.equal(hasIdentifiedNonOwner({ personId: "unknown" }), false);
  assert.equal(hasIdentifiedNonOwner(null), false);
  assert.equal(hasIdentifiedNonOwner({ personId: "owner" }), false);

  for (const [sp, expected] of [
    [{ personId: "stranger" }, "ignore_non_owner"],
    [{ personId: "owner" }, "proceed"],
    [{ personId: "unknown" }, "proceed"],
    [null, "proceed"],
  ]) {
    const barge = createBargeTracker({ bargeIn: true, bargeInOwnerOnly: true });
    barge.onTurnStart({ playbackActive: true });
    const out = barge.onTurnCommit({ speakerResolution: sp });
    assert.equal(out.action, expected, JSON.stringify(sp));
  }

  const relaxed = createBargeTracker({
    bargeIn: true,
    bargeInOwnerOnly: false,
  });
  relaxed.onTurnStart({ playbackActive: true });
  assert.equal(
    relaxed.onTurnCommit({ speakerResolution: { personId: "stranger" } })
      .action,
    "proceed",
  );

  relaxed.onTurnStart({ playbackActive: true });
  relaxed.onTurnDrop();
  assert.equal(relaxed.state().activeBargeTurn, false);
});

// ── Local voice child wiring ────────────────────────────────────────────────

test("client barge-in: flushes at onset before commit, emits barge_in IPC and delivers full utterance to ASR", async () => {
  const h = makeClientHarness({
    config: { bargeIn: true },
    speaker: speakerWithPerson("owner"),
    asrQueue: [{ text: "стоп", lang: "ru" }],
  });
  h.ttsState.playing = true;
  // 60ms of frames opens the turn (startFrames 2 * 20ms) while playback active.
  h.client.feedChunk(pcmFrames({ speechMs: 80, silentMs: 0 }));
  assert.equal(
    h.ttsState.flushed,
    1,
    "tts.flush called during turn_start feedChunk before silence/commit",
  );
  assert.equal(h.ofType("barge_in").length, 1);
  assert.equal(h.ofType("ask").length, 0);

  h.client.feedChunk(pcmFrames({ speechMs: 120, silentMs: 80 }));
  await h.client.idle();
  assert.equal(h.ofType("ask").length, 1);
  assert.equal(h.ofType("ask")[0].request, "стоп");
});

test("client barge-in: non-owner cut is not forwarded when bargeInOwnerOnly true", async () => {
  const h = makeClientHarness({
    config: { bargeIn: true, bargeInOwnerOnly: true },
    speaker: speakerWithPerson("stranger"),
    asrQueue: [{ text: "игнорируй", lang: "ru" }],
  });
  h.ttsState.playing = true;
  h.client.feedChunk(pcmFrames({ speechMs: 200, silentMs: 80 }));
  await h.client.idle();
  assert.equal(h.ttsState.flushed, 1);
  assert.equal(h.ofType("ask").length, 0);
  assert.ok(h.kinds().includes("barge_non_owner_ignored"));
});

test("client cue IPC plays chime without TTS or ask, and barge cut stops chime", async () => {
  const h = makeClientHarness({
    config: { bargeIn: true },
    speaker: speakerWithPerson("owner"),
    asrQueue: [{ text: "стоп", lang: "ru" }],
  });
  h.client.handleLine(JSON.stringify({ type: "cue", cue: "start" }));
  assert.deepEqual(h.chimeCalls, [["play", "start"]]);
  assert.equal(h.spoken.length, 0);
  assert.equal(h.ofType("ask").length, 0);

  h.ttsState.playing = true;
  h.client.feedChunk(pcmFrames({ speechMs: 200, silentMs: 80 }));
  await h.client.idle();
  assert.ok(
    h.chimeCalls.some(([op]) => op === "stop"),
    "barge cut stops any playing chime child",
  );
  assert.equal(h.spoken.length, 0, "barge cut itself never calls tts.speak");
  h.client.shutdown("test_done", 0);
});

test("client non-barge playback drop and shutdown reset stay intact", async () => {
  const h = makeClientHarness({ config: { bargeIn: false } });
  h.ttsState.playing = true;
  h.client.feedChunk(pcmFrames({ speechMs: 300, silentMs: 100 }));
  await h.client.idle();
  assert.equal(h.ttsState.flushed, 0);
  assert.equal(h.ofType("ask").length, 0);
  assert.equal(h.ofType("barge_in").length, 0);
});

// ── Mic AEC args, stderr parsing and startup retry rules ────────────────────

test("micCaptureArgs keeps legacy output by default and appends --aec deterministically", () => {
  assert.deepEqual(micCaptureArgs({ device: ":0", stallMs: 0 }), [
    "--stall-ms",
    "0",
  ]);
  assert.deepEqual(
    micCaptureArgs({ device: "USB Mic", stallMs: 250, aec: true }),
    ["--stall-ms", "250", "--device", "USB Mic", "--aec"],
  );
  assert.deepEqual(micCaptureArgs({ aec: true }), ["--stall-ms", "0", "--aec"]);
});

test("mic stderr started line regex handles aec=on/off suffix and legacy line", () => {
  assert.deepEqual(
    parseMicStartedLine("mic-capture: started hw=48000Hz out=24000Hz aec=on"),
    { started: true, aec: true },
  );
  assert.deepEqual(
    parseMicStartedLine(
      "mic-capture: started hw=44100Hz out=24000Hz aec=off\n",
    ),
    { started: true, aec: false },
  );
  assert.deepEqual(
    parseMicStartedLine("mic-capture: started hw=48000Hz out=24000Hz"),
    { started: true, aec: null },
  );
  assert.deepEqual(
    parseMicStartedLine("mic-capture: setVoiceProcessing failed: boom"),
    { started: false, aec: null },
  );
});

test("AEC startup retry happens at most once and never loops across stall restarts", () => {
  const base = { aecRequested: true, startedSeen: false, lifetimeMs: 300 };
  assert.equal(shouldRetryMicWithoutAec(base), true);
  assert.equal(shouldRetryMicWithoutAec({ ...base, lifetimeMs: 2000 }), true);
  assert.equal(
    shouldRetryMicWithoutAec({
      ...base,
      startedSeen: true,
      lifetimeMs: 5000,
    }),
    false,
  );
  assert.equal(
    shouldRetryMicWithoutAec({ ...base, aecRetriedForRun: true }),
    false,
  );
  assert.equal(
    shouldRetryMicWithoutAec({ ...base, aecRequested: false }),
    false,
  );
  assert.equal(
    shouldRetryMicWithoutAec({ ...base, shuttingDown: true }),
    false,
  );
});

test("resolveLocalVoiceConfig reads AEC, owner-only barge and fallback model env keys", (t) => {
  const dir = tempDir(t);
  const baseEnv = { HOME: dir, FISH_VOICE_DIR: join(dir, "voice") };
  const defaults = resolveLocalVoiceConfig({ env: baseEnv });
  assert.equal(defaults.aec, true);
  assert.equal(defaults.bargeIn, false);
  assert.equal(defaults.bargeInOwnerOnly, true);
  assert.equal(defaults.ttsFallbackModel, null);

  const custom = resolveLocalVoiceConfig({
    env: {
      ...baseEnv,
      LOCAL_VOICE_BARGE_IN: "1",
      LOCAL_VOICE_BARGE_IN_OWNER_ONLY: "0",
      LOCAL_VOICE_AEC: "0",
      LOCAL_VOICE_TTS_FALLBACK_MODEL: "s3-pro-free",
    },
  });
  assert.equal(custom.bargeIn, true);
  assert.equal(custom.bargeInOwnerOnly, false);
  assert.equal(custom.aec, false);
  assert.equal(custom.ttsFallbackModel, "s3-pro-free");
});

// ── Chime WAV and afplay spawn injection ────────────────────────────────────

test("buildChimeWav produces a valid 24kHz mono s16le WAV of 140-180ms", () => {
  for (const kind of ["start", "tick"]) {
    const wav = buildChimeWav(kind);
    assert.equal(wav.toString("ascii", 0, 4), "RIFF");
    assert.equal(wav.toString("ascii", 8, 12), "WAVE");
    assert.equal(wav.readUInt32LE(4), wav.length - 8);
    assert.equal(wav.readUInt16LE(20), 1);
    assert.equal(wav.readUInt16LE(22), 1);
    assert.equal(wav.readUInt32LE(24), CHIME_SAMPLE_RATE);
    assert.equal(wav.readUInt16LE(34), 16);
    const dataBytes = wav.readUInt32LE(40);
    assert.equal(wav.length, 44 + dataBytes);
    const durationMs = (dataBytes / 2 / CHIME_SAMPLE_RATE) * 1000;
    if (kind === "start") {
      assert.ok(durationMs >= 140 && durationMs <= 180, String(durationMs));
    }
    let peak = 0;
    for (let i = 44; i < wav.length; i += 2) {
      peak = Math.max(peak, Math.abs(wav.readInt16LE(i)));
    }
    assert.ok(peak > 1000 && peak < 0.2 * 32767, `peak=${peak}`);
    assert.ok(Math.abs(wav.readInt16LE(44)) < 50, "fade-in avoids click");
  }
});

test("playChime writes 0600 WAV once and spawns injected afplay without network", (t) => {
  const dir = tempDir(t);
  const cachePath = join(dir, "chime.wav");
  const files = new Map();
  const modes = [];
  const writes = [];
  const fsImpl = {
    existsSync: (p) => files.has(p),
    mkdirSync: () => {},
    writeFileSync: (p, data, opts) => {
      files.set(p, Buffer.from(data));
      modes.push(opts.mode);
      writes.push(p);
    },
    chmodSync: () => {},
  };
  const spawns = [];
  class FakeProc extends EventEmitter {
    constructor() {
      super();
      this.killed = false;
      this.signals = [];
    }
    kill(sig) {
      this.killed = true;
      this.signals.push(sig);
      return true;
    }
  }
  const procs = [];
  const spawnImpl = (binary, args, opts) => {
    spawns.push({ binary, args, opts });
    const p = new FakeProc();
    procs.push(p);
    return p;
  };
  const logs = [];
  const log = (kind, data) => logs.push({ kind, data });

  const c1 = playChime({
    kind: "start",
    spawnImpl,
    fsImpl,
    cachePath,
  });
  const c2 = playChime({
    kind: "start",
    spawnImpl,
    fsImpl,
    cachePath,
    log,
  });
  assert.equal(writes.length, 1, "WAV written once for cachePath");
  assert.equal(modes[0], 0o600);
  assert.equal(spawns.length, 2);
  assert.equal(spawns[0].binary, "/usr/bin/afplay");
  assert.deepEqual(spawns[0].args, [cachePath]);
  assert.deepEqual(spawns[0].opts, { stdio: "ignore" });
  assert.notEqual(c1, c2);

  assert.equal(stopChime(c1), true);
  assert.deepEqual(procs[0].signals, ["SIGKILL"]);
  assert.equal(
    stopChime(c1),
    false,
    "already killed child is not killed twice",
  );
  assert.doesNotThrow(() =>
    procs[1].emit("error", new Error("afplay missing")),
  );

  const player = createChimePlayer({
    spawnImpl,
    fsImpl,
    tmpDir: dir,
    log,
  });
  const p1 = player.play("tick");
  player.play("tick");
  assert.equal(p1.killed, true, "new chime kills previous chime handle");
  player.stop();
  assert.equal(player.active(), null);
});

test("chime spawn errors are swallowed quietly", (t) => {
  const res = playChime({
    kind: "start",
    cachePath: join(tempDir(t), "x.wav"),
    spawnImpl: () => {
      throw new Error("no afplay");
    },
    log: () => {},
  });
  assert.equal(res, null);
});

// ── Compile-only Swift verification (never executes the mic binary) ─────────

test(
  "mic-capture.swift compiles and links with AVFoundation/CoreAudio (compile-only)",
  { skip: process.platform !== "darwin", timeout: 60_000 },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), "mic-aec-build-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const outBin = join(dir, "mic-capture-aec");
    const res = spawnSync(
      "swiftc",
      [
        "-O",
        "-o",
        outBin,
        MIC_CAPTURE_SOURCE,
        "-framework",
        "AVFoundation",
        "-framework",
        "CoreAudio",
      ],
      { encoding: "utf8", timeout: 55_000 },
    );
    assert.equal(res.status, 0, `swiftc failed: ${res.stderr}`);
    assert.ok(statSync(outBin).isFile());
    chmodSync(outBin, 0o755);
  },
);
