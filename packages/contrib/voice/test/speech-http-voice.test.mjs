import test from "node:test";
import assert from "node:assert/strict";
import {
  createSpeechHttpVoiceClient,
  pcm16ToFloat32,
  resample24kTo16k,
} from "../speech-http-voice.mjs";
import { readWavInfo } from "../../controller/speech-turn-client.mjs";

function loudFrame(samples = 480) {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    buf.writeInt16LE(
      Math.round(Math.sin((2 * Math.PI * 440 * i) / 24000) * 10000),
      i * 2,
    );
  }
  return buf;
}

function silentFrame(samples = 480) {
  return Buffer.alloc(samples * 2);
}

function makeClient(overrides = {}) {
  const sent = [];
  const logs = [];
  const player = {
    written: [],
    flushed: 0,
    stopped: 0,
    write(chunk) {
      this.written.push(Buffer.from(chunk));
    },
    flush() {
      this.flushed += 1;
    },
    stop() {
      this.stopped += 1;
    },
  };
  const config = {
    voiceDir: "/tmp/unused-voice-dir",
    modelsDir: "/tmp/unused-models",
    micStallMs: 4000,
    noAudio: true,
    bargeIn: false,
    bargeInOwnerOnly: true,
    aec: true,
    maxInputSec: 15,
    echoTailMs: 350,
    heartbeatMs: 15000,
    asrModelDir: "/tmp/unused-parakeet",
    vad: {},
    ...(overrides.config ?? {}),
  };
  const client = createSpeechHttpVoiceClient({
    config,
    ipc: (m) => sent.push(m),
    log: (kind, data) => logs.push([kind, data]),
    player: overrides.player === null ? null : player,
    now: overrides.now ?? (() => Date.now()),
    transcribeShadowImpl: overrides.transcribeShadowImpl,
  });
  return { client, sent, logs, player, config };
}

test("resample24kTo16k halves frame count by 2/3 and preserves constant signal", () => {
  const pcm24 = Buffer.alloc(48 * 2);
  for (let i = 0; i < 48; i += 1) pcm24.writeInt16LE(1000, i * 2);
  const pcm16 = resample24kTo16k(pcm24);
  assert.equal(pcm16.length, 32 * 2);
  for (let i = 0; i < 32; i += 1) {
    const v = pcm16.readInt16LE(i * 2);
    assert.ok(Math.abs(v - 1000) <= 1, `sample ${i} got ${v}`);
  }
});

test("pcm16ToFloat32 maps int16 range", () => {
  const b = Buffer.alloc(4);
  b.writeInt16LE(-32768, 0);
  b.writeInt16LE(32767, 2);
  const f = pcm16ToFloat32(b);
  assert.equal(f.length, 2);
  assert.ok(Math.abs(f[0] + 1) < 1e-4);
  assert.ok(f[1] > 0.999);
});

test("committed speech turn emits ask_audio with valid 16k WAV and parallel shadow transcript", async () => {
  let shadowSeen = null;
  const { client, sent } = makeClient({
    transcribeShadowImpl: async (pcm16) => {
      shadowSeen = pcm16.length;
      return "Привет, тест";
    },
  });
  client.setReady(true, { micBackend: "coreaudio" });
  for (let i = 0; i < 20; i += 1) client.feedChunk(loudFrame());
  for (let i = 0; i < 50; i += 1) client.feedChunk(silentFrame());
  // wait a few microtasks for shadow transcript promise
  for (let i = 0; i < 10; i += 1) await Promise.resolve();

  const asks = sent.filter((m) => m.type === "ask_audio");
  assert.equal(asks.length, 1);
  const ask = asks[0];
  assert.ok(ask.id.startsWith("s"));
  assert.equal(ask.sampleRate, 16000);
  assert.ok(
    ask.durationMs >= 400 && ask.durationMs <= 2000,
    `durationMs=${ask.durationMs}`,
  );
  const wav = Buffer.from(ask.wavBase64, "base64");
  const info = readWavInfo(wav);
  assert.equal(info.sampleRate, 16000);
  assert.equal(info.channels, 1);
  assert.equal(info.bitsPerSample, 16);
  assert.ok(info.durationSec > 0.4 && info.durationSec <= 2.0);
  assert.equal(shadowSeen, info.dataLength);

  const shadows = sent.filter((m) => m.type === "shadow_transcript");
  assert.equal(shadows.length, 1);
  assert.equal(shadows[0].id, ask.id);
  assert.equal(shadows[0].text, "Привет, тест");
});

test("barge-in on turn_start flushes playback immediately and emits barge_in without dropping the new turn", () => {
  const { client, sent, player } = makeClient({ config: { bargeIn: true } });
  client.setReady(true, { micBackend: "coreaudio" });
  // Start reply playback: 0.5s of PCM at 24 kHz = 48000 bytes
  client.handleLine(
    JSON.stringify({
      type: "play_pcm",
      id: "r1",
      pcmBase64: Buffer.alloc(48000).toString("base64"),
    }),
  );
  assert.equal(player.written.length, 1);
  assert.equal(player.written[0].length, 48000);
  assert.equal(client.state().playing, true);
  // Speech onset opens a turn while playback active -> immediate cut
  for (let i = 0; i < 6; i += 1) client.feedChunk(loudFrame());
  assert.equal(player.flushed, 1);
  assert.equal(client.state().playing, false);
  const bargeMsgs = sent.filter((m) => m.type === "barge_in");
  assert.equal(bargeMsgs.length, 1);
  // User utterance continues and commits fully after silence
  for (let i = 0; i < 16; i += 1) client.feedChunk(loudFrame());
  for (let i = 0; i < 50; i += 1) client.feedChunk(silentFrame());
  const asks = sent.filter((m) => m.type === "ask_audio");
  assert.equal(asks.length, 1);
  assert.equal(asks[0].barge, true);
});

test("bargeIn disabled: mic frames dropped while reply playback active and echo tail, accepted after stop_playback", () => {
  let t = 1_000_000;
  const { client, sent } = makeClient({
    config: { bargeIn: false },
    now: () => t,
  });
  client.setReady(true, { micBackend: "coreaudio" });
  client.handleLine(
    JSON.stringify({
      type: "play_pcm",
      id: "r1",
      pcmBase64: Buffer.alloc(48000).toString("base64"),
    }),
  );
  client.handleLine(
    JSON.stringify({ type: "play_end", id: "r1", transcript: "ok" }),
  );
  for (let i = 0; i < 10; i += 1) client.feedChunk(loudFrame());
  for (let i = 0; i < 50; i += 1) client.feedChunk(silentFrame());
  assert.equal(
    sent.filter((m) => m.type === "ask_audio").length,
    0,
    "own audio must not be transcribed",
  );

  client.handleLine(JSON.stringify({ type: "stop_playback" }));
  assert.equal(client.state().playing, false);
  for (let i = 0; i < 20; i += 1) client.feedChunk(loudFrame());
  for (let i = 0; i < 50; i += 1) client.feedChunk(silentFrame());
  assert.equal(sent.filter((m) => m.type === "ask_audio").length, 1);
});

test("stop message triggers shutdown, flushes playback and runs shutdown hook once", () => {
  const { client, player } = makeClient();
  const hookCalls = [];
  client.setShutdownHook((info) => hookCalls.push(info));
  client.setReady(true, { micBackend: "coreaudio" });
  client.handleLine(
    JSON.stringify({
      type: "play_pcm",
      id: "r2",
      pcmBase64: Buffer.alloc(4800).toString("base64"),
    }),
  );
  client.handleLine(JSON.stringify({ type: "stop" }));
  assert.equal(player.flushed, 1);
  assert.equal(player.stopped, 1);
  assert.equal(hookCalls.length, 1);
  assert.equal(hookCalls[0].reason, "parent_stop");
  // further input is ignored after shutdown
  client.feedChunk(loudFrame());
  client.handleLine(
    JSON.stringify({
      type: "play_pcm",
      id: "r3",
      pcmBase64: Buffer.alloc(4800).toString("base64"),
    }),
  );
  assert.equal(player.written.length, 1);
});

test("answer and say messages speak via local tts, and cue plays chime; stop_playback flushes tts and chime", async () => {
  const spoken = [];
  const cues = [];
  let ttsFlushed = 0;
  let chimeStopped = 0;
  const tts = {
    speak: async (text) => {
      spoken.push(text);
    },
    flush: () => {
      ttsFlushed += 1;
    },
  };
  const chime = {
    play: (k) => {
      cues.push(k);
    },
    stop: () => {
      chimeStopped += 1;
    },
  };
  const sent = [];
  const client = createSpeechHttpVoiceClient({
    config: {
      voiceDir: "/tmp/v",
      modelsDir: "/tmp/v/m",
      micStallMs: 4000,
      noAudio: true,
      bargeIn: true,
      aec: true,
      maxInputSec: 15,
      echoTailMs: 350,
      heartbeatMs: 15000,
      asrModelDir: "/tmp/v/m/p",
      vad: {},
    },
    ipc: (m) => sent.push(m),
    log: () => {},
    tts,
    chime,
    transcribeShadowImpl: async () => "",
  });
  client.setReady(true, { micBackend: "coreaudio" });
  client.handleLine(JSON.stringify({ type: "cue", cue: "start" }));
  assert.deepEqual(cues, ["start"]);

  client.handleLine(
    JSON.stringify({ type: "answer", id: "a1", text: "Confirmed." }),
  );
  client.handleLine(
    JSON.stringify({ type: "say", text: "Nothing is running." }),
  );
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(spoken, ["Confirmed.", "Nothing is running."]);

  // During TTS speaking, mic playback tracking is active; stop_playback flushes TTS immediately
  client.handleLine(JSON.stringify({ type: "stop_playback" }));
  assert.ok(
    ttsFlushed >= 2,
    "flushPlayback flushes tts (including stop_playback)",
  );
  assert.ok(chimeStopped >= 1, "flushPlayback stops chime");

  client.shutdown("test");
  client.handleLine(JSON.stringify({ type: "say", text: "after stop" }));
  assert.equal(spoken.includes("after stop"), false);
});
