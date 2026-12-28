// Local nonverbal earcons for the pipeline voice child. Synthesized in memory
// as 24 kHz mono s16le WAV, written once to a 0600 temp file, and played with
// afplay. No TTS network request, no speaker-id turn, and every side effect
// (spawn, fs, temp path, binary path) is injectable for hermetic tests.
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const CHIME_SAMPLE_RATE = 24000;
const CHIME_AMPLITUDE = 0.18;
const FADE_SEC = 0.008;

const CHIME_NOTES = Object.freeze({
  start: [
    { freq: 880, ms: 70 },
    { freq: 1174.66, ms: 95 },
  ],
  tick: [{ freq: 880, ms: 95 }],
});

function writeWavHeader(view, dataBytes, sampleRate) {
  view.write("RIFF", 0, "ascii");
  view.writeUInt32LE(36 + dataBytes, 4);
  view.write("WAVE", 8, "ascii");
  view.write("fmt ", 12, "ascii");
  view.writeUInt32LE(16, 16);
  view.writeUInt16LE(1, 20);
  view.writeUInt16LE(1, 22);
  view.writeUInt32LE(sampleRate, 24);
  view.writeUInt32LE(sampleRate * 2, 28);
  view.writeUInt16LE(2, 32);
  view.writeUInt16LE(16, 34);
  view.write("data", 36, "ascii");
  view.writeUInt32LE(dataBytes, 40);
}

/** Two-note ascending soft sine chord (165ms) or single tick, RIFF WAV bytes. */
export function buildChimeWav(kind = "start") {
  const notes =
    CHIME_NOTES[kind] ?? CHIME_NOTES.start;
  const fadeSamples = Math.round(FADE_SEC * CHIME_SAMPLE_RATE);
  const totalSamples = notes.reduce(
    (sum, n) => sum + Math.round((n.ms / 1000) * CHIME_SAMPLE_RATE),
    0,
  );
  const pcm = Buffer.alloc(totalSamples * 2);
  let offsetSamples = 0;
  for (const note of notes) {
    const noteSamples = Math.round(
      (note.ms / 1000) * CHIME_SAMPLE_RATE,
    );
    const fade = Math.min(fadeSamples, Math.floor(noteSamples / 2));
    for (let i = 0; i < noteSamples; i++) {
      let gain = 1;
      if (i < fade) gain = 0.5 - 0.5 * Math.cos((Math.PI * i) / fade);
      else if (i >= noteSamples - fade) {
        gain =
          0.5 -
          0.5 *
            Math.cos(
              (Math.PI * (noteSamples - 1 - i)) / fade,
            );
      }
      const phase =
        (2 * Math.PI * note.freq * (offsetSamples + i)) /
        CHIME_SAMPLE_RATE;
      const sample = Math.round(
        Math.sin(phase) * gain * CHIME_AMPLITUDE * 32767,
      );
      pcm.writeInt16LE(sample, (offsetSamples + i) * 2);
    }
    offsetSamples += noteSamples;
  }
  const header = Buffer.alloc(44);
  writeWavHeader(
    header,
    pcm.length,
    CHIME_SAMPLE_RATE,
  );
  return Buffer.concat([header, pcm]);
}

/** Write the WAV once (mode 0600) and spawn afplay without blocking the voice loop. */
export function playChime({
  kind = "start",
  spawnImpl = null,
  fsImpl = null,
  tmpDir = null,
  cachePath = null,
  binaryPath = "/usr/bin/afplay",
  log = () => {},
} = {}) {
  const fs = fsImpl ?? {
    writeFileSync,
    existsSync,
    mkdirSync,
    chmodSync,
  };
  const spawnFn = spawnImpl ?? spawn;
  const wavPath =
    cachePath ??
    join(
      tmpDir ?? join(tmpdir(), "braid-voice-chimes"),
      `braid-voice-chime-${kind}.wav`,
    );
  try {
    if (typeof fs.existsSync !== "function" || !fs.existsSync(wavPath)) {
      fs.mkdirSync?.(dirname(wavPath), {
        recursive: true,
        mode: 0o700,
      });
      fs.writeFileSync(wavPath, buildChimeWav(kind), {
        mode: 0o600,
      });
    }
    fs.chmodSync?.(wavPath, 0o600);
  } catch (err) {
    try {
      log("chime_write_error", {
        error: String(err?.message ?? err).slice(0, 200),
      });
    } catch {
      // log consumer failures must never break audio handling
    }
    return null;
  }
  let child;
  try {
    child = spawnFn(binaryPath, [wavPath], {
      stdio: "ignore",
    });
  } catch (err) {
    try {
      log("chime_spawn_error", {
        error: String(err?.message ?? err).slice(0, 200),
      });
    } catch {
      // log consumer failures must never break audio handling
    }
    return null;
  }
  child?.on?.("error", (err) => {
    try {
      log("chime_play_error", {
        error: String(err?.message ?? err).slice(0, 200),
      });
    } catch {
      // log consumer failures must never break audio handling
    }
  });
  return child ?? null;
}

/** Kill only the chime child handle we own; never touches other processes. */
export function stopChime(child) {
  if (!child || child.killed || typeof child.kill !== "function") {
    return false;
  }
  try {
    return child.kill("SIGKILL") !== false;
  } catch {
    // process already exited
    return false;
  }
}

export function createChimePlayer({
  spawnImpl = null,
  fsImpl = null,
  tmpDir = null,
  binaryPath = "/usr/bin/afplay",
  log = () => {},
} = {}) {
  let activeChild = null;
  const dir = tmpDir ?? join(tmpdir(), "braid-voice-chimes");
  return {
    play(kind = "start") {
      stopChime(activeChild);
      activeChild = playChime({
        kind,
        cachePath: join(dir, `braid-voice-chime-${kind}.wav`),
        spawnImpl,
        fsImpl,
        binaryPath,
        log,
      });
      return activeChild;
    },
    stop() {
      const stopped = stopChime(activeChild);
      activeChild = null;
      return stopped;
    },
    active: () => activeChild,
  };
}
