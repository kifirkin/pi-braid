// Speaker-id matching and voice-memory replay, driven with a deterministic
// fake sherpa addon (the real native addon is optional and not a test dep).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSpeakerId, pcm24kTo16k } from "../voice/speaker-id.mjs";
import {
  CAPABILITIES,
  createVoiceMemory,
  OWNER_ID,
} from "../voice/voice-memory.mjs";

function fakeSherpa(embedding = null) {
  class SpeakerEmbeddingExtractor {
    constructor(config) {
      if (!config?.model) throw new Error("model required");
      this.dim = 4;
    }
    createStream() {
      return {
        samples: null,
        acceptWaveform({ samples, sampleRate }) {
          if (sampleRate !== 16000) throw new Error("expected 16 kHz");
          this.samples = samples;
        },
      };
    }
    compute(stream) {
      if (embedding) return Float32Array.from(embedding);
      const first = stream.samples?.[0] ?? 0;
      if (first > 0.5) return Float32Array.from([1, 0, 0, 0]);
      if (first < -0.5) return Float32Array.from([0, 1, 0, 0]);
      return Float32Array.from([0.7, 0.7, 0, 0]);
    }
  }
  return { SpeakerEmbeddingExtractor };
}

function constantClip(seconds, amplitude) {
  const samples = new Float32Array(Math.round(16000 * seconds));
  samples.fill(amplitude);
  return { samples, sampleRate: 16000 };
}

test("pcm24kTo16k converts 24 kHz s16le to 16 kHz floats and preserves duration", () => {
  const samples24 = 24000 * 2;
  const buffer = Buffer.alloc(samples24 * 2);
  for (let i = 0; i < samples24; i++) {
    buffer.writeInt16LE(Math.round(16384 * Math.sin(i / 20)), i * 2);
  }
  const converted = pcm24kTo16k(buffer);
  assert.equal(converted.length, 32000);
  assert.ok(converted.every((value) => Math.abs(value) <= 0.5));
});

test("speaker-id matches enrolled centroids and gates short/quiet turns", () => {
  const speaker = createSpeakerId({
    sherpa: fakeSherpa(),
    model: "fake.onnx",
    minDurationSec: 1.5,
    minRmsDb: -45,
  });
  assert.equal(speaker.dim, 4);
  const loaded = speaker.loadCentroids({
    owner: { centroid: [1, 0, 0, 0] },
    guest: { centroid: [0, 1, 0, 0] },
  });
  assert.deepEqual(loaded.sort(), ["guest", "owner"]);

  const ownerTurn = speaker.resolve({ samples: constantClip(2, 0.8).samples });
  assert.equal(ownerTurn.personId, "owner");
  assert.equal(ownerTurn.confidence, 1);
  assert.equal(ownerTurn.margin, 1);
  assert.equal(ownerTurn.bestScore, 1);
  assert.equal(ownerTurn.secondScore, 0);

  const guestTurn = speaker.resolve({ samples: constantClip(2, -0.8).samples });
  assert.equal(guestTurn.personId, "guest");

  const ambiguous = speaker.resolve({ samples: constantClip(2, 0.1).samples });
  assert.equal(ambiguous.personId, "unknown");

  const short = speaker.resolve({ samples: constantClip(0.5, 0.8).samples });
  assert.equal(short.personId, "unknown");
  assert.equal(short.quality.reason, "too_short");

  const quiet = speaker.resolve({ samples: constantClip(2, 0.001).samples });
  assert.equal(quiet.personId, "unknown");
  assert.equal(quiet.quality.reason, "too_quiet");
});

test("custom minDurationSec accepts speech-span clips down to the enrollment floor", () => {
  const speaker = createSpeakerId({
    sherpa: fakeSherpa(),
    model: "fake.onnx",
    minDurationSec: 0.8,
    minRmsDb: -45,
  });
  speaker.loadCentroids({ owner: { centroid: [1, 0, 0, 0] } });
  const oneSec = speaker.resolve({ samples: constantClip(1, 0.8).samples });
  assert.equal(oneSec.personId, "owner");
  assert.equal(oneSec.quality.reason, null);
  assert.equal(oneSec.quality.durSec, 1);
  const halfSec = speaker.resolve({ samples: constantClip(0.5, 0.8).samples });
  assert.equal(halfSec.personId, "unknown");
  assert.equal(halfSec.quality.reason, "too_short");
});

test("the default cosine threshold accepts the owner's live low scores and rejects a low impostor", () => {
  const resolveAt = (cosine, options = {}) => {
    const speaker = createSpeakerId({
      sherpa: fakeSherpa([cosine, Math.sqrt(1 - cosine * cosine), 0, 0]),
      model: "fake.onnx",
      ...options,
    });
    speaker.loadCentroids({
      owner: { centroid: [1, 0, 0, 0] },
      guest: { centroid: [0, 0, 1, 0] },
    });
    return speaker.resolve({ samples: constantClip(2, 0.8).samples });
  };
  for (const cosine of [0.418, 0.42, 0.52, 0.676]) {
    const turn = resolveAt(cosine);
    assert.equal(turn.personId, "owner", `cosine ${cosine}`);
    assert.ok(Math.abs(turn.bestScore - cosine) < 0.001);
  }
  const impostor = resolveAt(0.2);
  assert.equal(impostor.personId, "unknown");
  assert.equal(impostor.bestPerson, "owner");
  assert.ok(Math.abs(impostor.confidence - 0.2) < 0.001);

  assert.equal(resolveAt(0.52, { cosineThreshold: 0.6 }).personId, "unknown");
  assert.equal(resolveAt(0.418, { cosineThreshold: 0.6 }).personId, "unknown");

  const speaker = createSpeakerId({
    sherpa: fakeSherpa([0.52, Math.sqrt(1 - 0.52 * 0.52), 0, 0]),
    model: "fake.onnx",
  });
  speaker.loadCentroids({ owner: { centroid: [1, 0, 0, 0] } });
  assert.equal(
    speaker.resolve({ samples: constantClip(2, 0.8).samples }).personId,
    "owner",
  );
  speaker.setThresholds({ cosineThreshold: 0.6 });
  assert.equal(speaker.thresholds.cosineThreshold, 0.6);
  assert.equal(
    speaker.resolve({ samples: constantClip(2, 0.8).samples }).personId,
    "unknown",
  );
});

test("speaker-id can enroll a person from several clips", () => {
  const speaker = createSpeakerId({
    sherpa: fakeSherpa(),
    model: "fake.onnx",
  });
  const result = speaker.enroll("owner", [
    constantClip(2, 0.8),
    constantClip(2, 0.9),
  ]);
  assert.equal(result.clipCount, 2);
  assert.deepEqual(speaker.listPeople(), ["owner"]);
  const turn = speaker.resolve({ samples: constantClip(2, 0.85).samples });
  assert.equal(turn.personId, "owner");
});

test("voice memory replays enrollments, permissions, notes and episodes", () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-memory-"));
  try {
    const memory = createVoiceMemory(dir);
    memory.enrollPerson("owner", "Алексей", [1, 0, 0, 0]);
    memory.addAlias("owner", "@kifir");
    memory.enrollPerson("guest", "Вася", [0, 1, 0, 0]);

    const people = memory.people();
    assert.equal(people.owner.name, "Алексей");
    assert.deepEqual(people.owner.aliases, ["@kifir"]);

    assert.deepEqual(memory.permissionsFor(OWNER_ID), CAPABILITIES);
    assert.equal(memory.can("guest", "act"), false);
    memory.grant("guest", "read_status");
    assert.equal(memory.can("guest", "read_status"), true);
    memory.grant("guest", "act", {
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    assert.equal(memory.can("guest", "act"), true);
    memory.revoke("guest", "act");
    assert.equal(memory.can("guest", "act"), false);
    assert.equal(memory.can("guest", "read_status"), true);

    memory.addNote("owner prefers Russian", { speaker: "owner" });
    memory.appendEpisode({
      speakersSeen: ["owner"],
      asks: ["status"],
      outcomes: ["answered"],
    });
    assert.equal(memory.listNotes().length, 1);
    assert.equal(memory.listEpisodes().length, 1);

    memory.forgetPerson("guest");
    assert.equal(memory.people().guest, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
