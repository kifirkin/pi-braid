// Manual turn-taking: the local VAD, the speaker gate, and the commit/clear
// decision, driven with synthetic 24 kHz frames and a fake speaker resolver.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createTurnTracker, frameDbfs } from "../voice/turn-gate.mjs";

const FRAME_BYTES = 960;

function frame(amplitude) {
  const buffer = Buffer.alloc(FRAME_BYTES);
  for (let i = 0; i < FRAME_BYTES / 2; i++) {
    buffer.writeInt16LE(amplitude, i * 2);
  }
  return buffer;
}

const SILENCE = frame(0);
const SPEECH = frame(4000); // about -18 dBFS

function feed(tracker, { speechMs = 0, silenceMs = 0 }) {
  const events = [];
  for (let i = 0; i < Math.round(speechMs / 20); i++) {
    events.push(...tracker.push(SPEECH));
  }
  for (let i = 0; i < Math.round(silenceMs / 20); i++) {
    events.push(...tracker.push(SILENCE));
  }
  return events;
}

function endEvent(events) {
  return events.find((event) => event.type === "turn_end") ?? null;
}

test("frameDbfs measures silence and a loud frame", () => {
  assert.equal(frameDbfs(SILENCE), -120);
  const loud = frameDbfs(SPEECH);
  assert.ok(loud > -19 && loud < -17, `expected about -18 dBFS, got ${loud}`);
});

test("a permitted speaker's turn is committed after the silence threshold", () => {
  const tracker = createTurnTracker({
    resolveSpeaker: () => ({
      personId: "owner",
      bestPerson: "owner",
      confidence: 0.95,
      margin: 0.9,
      quality: { gateOk: true, reason: null },
    }),
    canCommit: (id) => id === "owner",
  });
  const before = feed(tracker, { speechMs: 1000 });
  assert.deepEqual(
    before.map((event) => event.type),
    ["turn_start"],
  );
  assert.equal(endEvent(before), null, "the turn is still open");
  const after = feed(tracker, { silenceMs: 1000 });
  const end = endEvent(after);
  assert.ok(end, "silence closes the turn");
  assert.equal(end.decision, "commit");
  assert.equal(end.reason, "speaker_permitted");
  assert.ok(end.speechMs >= 1000);
  assert.ok(end.pcm.length >= FRAME_BYTES * 50);
});

test("speaker resolver receives speech-span speakerPcm without pre-roll or trailing silence padding", () => {
  let seenBytes = null;
  const tracker = createTurnTracker({
    resolveSpeaker: (pcm) => {
      seenBytes = pcm.length;
      return {
        personId: "owner",
        bestPerson: "owner",
        confidence: 0.9,
        margin: 0.9,
        quality: { gateOk: true, reason: null },
      };
    },
    canCommit: (id) => id === "owner",
  });
  feed(tracker, { silenceMs: 2000 });
  const end = endEvent(feed(tracker, { speechMs: 1000, silenceMs: 1000 }));
  assert.ok(end && end.decision === "commit");
  assert.equal(end.speakerPcm.length, seenBytes);
  assert.notEqual(end.speakerPcm.length, end.pcm.length);
  assert.equal(
    end.pcm.length,
    FRAME_BYTES * 105,
    "full pcm keeps pre-roll and silence tail for commit",
  );
  assert.ok(
    seenBytes !== null && seenBytes < end.pcm.length,
    "speaker PCM excludes padding",
  );
  const speakerSec = seenBytes / (24000 * 2);
  assert.ok(
    speakerSec >= 1.0 && speakerSec <= 1.25,
    `speaker PCM duration should track speech span (~1.1s), got ${speakerSec.toFixed(3)}s`,
  );
});

test("an unknown speaker's turn is cleared, never committed", () => {
  const tracker = createTurnTracker({
    resolveSpeaker: () => ({
      personId: "unknown",
      bestPerson: "owner",
      confidence: 0.31,
      margin: 0.2,
      quality: { gateOk: true, reason: null },
    }),
    canCommit: (id) => id === "owner",
  });
  const events = feed(tracker, { speechMs: 2000, silenceMs: 1000 });
  const end = endEvent(events);
  assert.equal(end.decision, "clear");
  assert.equal(end.reason, "unknown_speaker");
});

test("a known speaker without the capability is cleared as not permitted", () => {
  const tracker = createTurnTracker({
    resolveSpeaker: () => ({
      personId: "guest",
      bestPerson: "guest",
      confidence: 0.91,
      margin: 0.8,
      quality: { gateOk: true, reason: null },
    }),
    canCommit: (id) => id === "owner",
  });
  const end = endEvent(feed(tracker, { speechMs: 2000, silenceMs: 1000 }));
  assert.equal(end.decision, "clear");
  assert.equal(end.reason, "not_permitted");
});

test("a turn under the minimum speech time is cleared", () => {
  const tracker = createTurnTracker({ resolveSpeaker: () => null });
  const end = endEvent(feed(tracker, { speechMs: 160, silenceMs: 1000 }));
  assert.equal(end.decision, "clear");
  assert.equal(end.reason, "too_short");
});

test("without a speaker resolver every turn is committed", () => {
  const tracker = createTurnTracker({});
  const end = endEvent(feed(tracker, { speechMs: 1000, silenceMs: 1000 }));
  assert.equal(end.decision, "commit");
  assert.equal(end.reason, "gate_open");
});

test("a short clip rides on the owner's last verified turn, then stops riding", () => {
  let now = 1_000_000;
  let short = false;
  const tracker = createTurnTracker({
    now: () => now,
    resolveSpeaker: () =>
      short
        ? {
            personId: "unknown",
            bestPerson: "owner",
            confidence: 0.52,
            margin: 0.4,
            quality: { gateOk: false, reason: "too_short" },
          }
        : {
            personId: "owner",
            bestPerson: "owner",
            confidence: 0.96,
            margin: 0.9,
            quality: { gateOk: true, reason: null },
          },
    canCommit: (id) => id === "owner",
  });
  const first = endEvent(feed(tracker, { speechMs: 2000, silenceMs: 1000 }));
  assert.equal(first.decision, "commit");

  short = true;
  now += 10_000;
  const second = endEvent(feed(tracker, { speechMs: 800, silenceMs: 1000 }));
  assert.equal(second.decision, "commit");
  assert.equal(second.reason, "owner_continuity");

  now += 120_000;
  const third = endEvent(feed(tracker, { speechMs: 800, silenceMs: 1000 }));
  assert.equal(third.decision, "clear");
  assert.equal(third.reason, "too_short");
});

test("a short clip that leans to someone else is cleared", () => {
  const tracker = createTurnTracker({
    now: () => 1_000_000,
    resolveSpeaker: () => ({
      personId: "unknown",
      bestPerson: "owner",
      confidence: 0.52,
      margin: 0.4,
      quality: { gateOk: false, reason: "too_short" },
    }),
    canCommit: (id) => id === "owner",
  });
  const end = endEvent(feed(tracker, { speechMs: 800, silenceMs: 1000 }));
  assert.equal(end.decision, "clear");
  assert.equal(end.reason, "too_short");
});

test("silence never opens a turn and a dropped turn never ends", () => {
  const tracker = createTurnTracker({ resolveSpeaker: () => null });
  assert.deepEqual(feed(tracker, { silenceMs: 3000 }), []);
  const opened = feed(tracker, { speechMs: 400 });
  assert.deepEqual(
    opened.map((event) => event.type),
    ["turn_start"],
  );
  tracker.drop();
  assert.deepEqual(feed(tracker, { silenceMs: 2000 }), []);
  assert.equal(tracker.state().speaking, false);
});

test("a turn that never pauses is closed by the cap", () => {
  const tracker = createTurnTracker({
    vad: { maxTurnMs: 1000 },
    resolveSpeaker: () => null,
  });
  const events = feed(tracker, { speechMs: 1400 });
  const end = endEvent(events);
  assert.ok(end, "the cap closes the turn");
  assert.equal(end.decision, "commit");
});
