// Manual turn-taking for the Fish voice bridge: a local energy VAD over
// 24 kHz s16le frames, the speaker gate, and the commit/clear decision.
//
// Fish's automatic turn detection lets the model decide when a caller turn
// ends and answers whatever it hears; while it is on, the server ignores
// input_audio_buffer.commit and clear, so the client can neither force a
// stalled turn nor keep background talk out of the conversation. Manual mode
// (turn_detection: null) moves both decisions here: a turn ends after a fixed
// silence, and only a turn whose speaker passes the gate is committed.

export const DEFAULT_VAD = {
  dbfs: -40, // frame RMS that counts as speech
  startFrames: 5, // consecutive speech frames before a turn opens (100 ms)
  minSpeechMs: 300, // shorter turns are never committed
  silenceMs: 900, // silence that ends a turn
  prerollMs: 300, // audio kept before the first speech frame
  maxTurnMs: 30000, // cap on one turn's sample
  ownerContinuityMs: 60000, // a short clip may ride on the owner's last verified turn
  continuityCosine: 0.45, // relaxed match for a clip under the speaker-id minimum
  continuityMargin: 0.15,
};

const FRAME_BYTES = 960; // 20 ms of 24 kHz mono s16le
const FRAME_MS = 20;

export function frameDbfs(chunk) {
  const n = Math.floor(chunk.length / 2);
  if (n === 0) return -120;
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const v = chunk.readInt16LE(i * 2);
    acc += v * v;
  }
  const rms = Math.sqrt(acc / n);
  return rms > 0 ? 20 * Math.log10(rms / 32768) : -120;
}

/**
 * @param {object} options
 * @param {object} [options.vad] overrides for DEFAULT_VAD
 * @param {(pcm: Buffer) => object | null} [options.resolveSpeaker]
 * @param {(personId: string) => boolean} [options.canCommit]
 * @param {() => number} [options.now]
 */
export function createTurnTracker({
  vad = {},
  resolveSpeaker = null,
  canCommit = null,
  now = () => Date.now(),
} = {}) {
  const cfg = { ...DEFAULT_VAD, ...vad };
  const prerollBytes = Math.round((cfg.prerollMs / 1000) * 24000 * 2);
  const maxTurnBytes = Math.round((cfg.maxTurnMs / 1000) * 24000 * 2);
  let pending = Buffer.alloc(0);
  let preRoll = Buffer.alloc(0);
  let turn = null;
  let speechRun = 0;
  let lastOwnerAt = null;

  function decide(pcm, speechMs, speakerPcm = pcm) {
    const at = now();
    let speaker = null;
    if (resolveSpeaker) {
      try {
        speaker = resolveSpeaker(speakerPcm) ?? null;
      } catch {
        speaker = {
          personId: "unknown",
          confidence: null,
          margin: null,
          quality: { gateOk: false, reason: "speaker_error" },
        };
      }
    }
    const base = { type: "turn_end", pcm, speakerPcm, speechMs, speaker };
    if (speechMs < cfg.minSpeechMs) {
      return { ...base, decision: "clear", reason: "too_short" };
    }
    if (!speaker) {
      return { ...base, decision: "commit", reason: "gate_open" };
    }
    const personId = speaker.personId;
    if (personId && personId !== "unknown") {
      if (!canCommit || canCommit(personId)) {
        if (personId === "owner") lastOwnerAt = at;
        return { ...base, decision: "commit", reason: "speaker_permitted" };
      }
      return { ...base, decision: "clear", reason: "not_permitted" };
    }
    // A clip under the speaker-id minimum cannot be verified on its own; it
    // may ride on the owner's last verified turn when it still leans to the
    // owner by the relaxed bar.
    const short = speaker.quality?.reason === "too_short";
    const recentOwner =
      lastOwnerAt !== null && at - lastOwnerAt <= cfg.ownerContinuityMs;
    const leansOwner =
      speaker.bestPerson === "owner" &&
      typeof speaker.confidence === "number" &&
      speaker.confidence >= cfg.continuityCosine &&
      typeof speaker.margin === "number" &&
      speaker.margin >= cfg.continuityMargin;
    if (short && recentOwner && leansOwner) {
      lastOwnerAt = at;
      return { ...base, decision: "commit", reason: "owner_continuity" };
    }
    return {
      ...base,
      decision: "clear",
      reason: speaker.quality?.reason ?? "unknown_speaker",
    };
  }

  function pushFrame(frame) {
    const events = [];
    const speech = frameDbfs(frame) >= cfg.dbfs;
    if (!turn) {
      preRoll = Buffer.concat([preRoll, frame]);
      if (preRoll.length > prerollBytes) {
        preRoll = preRoll.subarray(preRoll.length - prerollBytes);
      }
      speechRun = speech ? speechRun + 1 : 0;
      if (speechRun >= cfg.startFrames) {
        turn = {
          chunks: [Buffer.from(preRoll)],
          bytes: preRoll.length,
          speechFrames: speechRun,
          silenceFrames: 0,
          speakerStartOffset: Math.max(
            0,
            preRoll.length - (speechRun + 2) * FRAME_BYTES,
          ),
          speakerEndOffset: preRoll.length,
        };
        preRoll = Buffer.alloc(0);
        speechRun = 0;
        events.push({ type: "turn_start" });
      }
      return events;
    }
    if (turn.bytes < maxTurnBytes) {
      turn.chunks.push(Buffer.from(frame));
      turn.bytes += frame.length;
    }
    if (speech) {
      turn.speechFrames += 1;
      turn.silenceFrames = 0;
      turn.speakerEndOffset = turn.bytes;
    } else {
      turn.silenceFrames += 1;
    }
    const silenceMs = turn.silenceFrames * FRAME_MS;
    const speechMs = turn.speechFrames * FRAME_MS;
    if (silenceMs >= cfg.silenceMs || turn.bytes >= maxTurnBytes) {
      const pcm = Buffer.concat(turn.chunks);
      const start = Math.min(turn.speakerStartOffset, turn.speakerEndOffset);
      const speakerPcm = pcm.subarray(start, turn.speakerEndOffset);
      turn = null;
      events.push(decide(pcm, speechMs, speakerPcm));
    }
    return events;
  }

  /** Feed one mic chunk (any length); returns the events it produced. */
  function push(chunk) {
    const events = [];
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= FRAME_BYTES) {
      const frame = pending.subarray(0, FRAME_BYTES);
      pending = pending.subarray(FRAME_BYTES);
      for (const event of pushFrame(frame)) events.push(event);
    }
    return events;
  }

  /** Forget any turn in progress (the mic is closed for a reply, or the session reset). */
  function drop() {
    turn = null;
    preRoll = Buffer.alloc(0);
    speechRun = 0;
    pending = Buffer.alloc(0);
  }

  function state() {
    return { speaking: turn !== null, turnBytes: turn?.bytes ?? 0 };
  }

  return { config: cfg, push, drop, state };
}
