// Deterministic audio and speaker embeddings for harness scenarios.
//
// Every speaker id maps to a fixed unit vector from the scenario seed: three
// signed coordinates in a fixed basis, so distinct speakers stay nearly
// orthogonal. A turn's embedding is that vector plus seeded noise orthogonal
// to it, which gives an exact cosine 1 / sqrt(1 + size^2) against the enrolled
// centroid for people, and a near-zero cosine for unknown and noise speakers.
// Audio is 24 kHz mono s16le, one seeded sine frequency per turn, with the
// declared speech length and level followed by the trailing silence the turn
// gate closes a turn on.

export const EMBEDDING_DIM = 64;
export const RATE = 24000;
export const FRAME_MS = 20;
export const SAMPLES_PER_FRAME = (RATE / 1000) * FRAME_MS;
export const TRAILING_SILENCE_MS = 900;

export const PERSON_NOISE_MIN = 0.55;
export const PERSON_NOISE_MAX = 1.28;
export const UNKNOWN_NOISE = 0.05;

const normalize = (values) => {
  let sum = 0;
  for (let i = 0; i < values.length; i++) sum += values[i] * values[i];
  const length = Math.sqrt(sum) || 1;
  return Float64Array.from(values, (value) => value / length);
};

/** FNV-1a over a string, 32-bit unsigned. */
function hashText(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/** Mulberry32 seeded from a label; deterministic across runs and platforms. */
export function createRng(label) {
  let state = hashText(String(label));
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The fixed unit vector for one speaker id under a scenario seed. */
export function speakerVector(seed, speakerId, dim = EMBEDDING_DIM) {
  const rng = createRng(`${seed}:speaker:${speakerId}`);
  const picked = new Set();
  while (picked.size < Math.min(3, dim)) {
    picked.add(Math.floor(rng() * dim));
  }
  const vector = new Float64Array(dim);
  const scale = 1 / Math.sqrt(picked.size);
  for (const index of picked) {
    vector[index] = rng() < 0.5 ? -scale : scale;
  }
  return normalize(vector);
}

function noiseDirection(seed, speakerId, turnIndex, vector, dim) {
  const rng = createRng(`${seed}:noise:${speakerId}:${turnIndex}`);
  const raw = new Float64Array(dim);
  for (let i = 0; i < dim; i++) raw[i] = rng() * 2 - 1;
  let dot = 0;
  for (let i = 0; i < dim; i++) dot += raw[i] * vector[i];
  for (let i = 0; i < dim; i++) raw[i] -= dot * vector[i];
  return normalize(raw);
}

function noiseSize(seed, speakerId, turnIndex, range) {
  const rng = createRng(`${seed}:turn-noise:${speakerId}:${turnIndex}`);
  return range.min + rng() * (range.max - range.min);
}

/**
 * The embedding for one scripted turn. `people` is the list of enrolled ids;
 * a speaker outside it gets the small unknown noise instead of the person
 * range, so unknown and noise voices stay far from every enrolled centroid.
 */
export function turnEmbedding({
  seed,
  speaker,
  index,
  people = [],
  dim = EMBEDDING_DIM,
  noiseRange = { min: PERSON_NOISE_MIN, max: PERSON_NOISE_MAX },
  unknownNoise = UNKNOWN_NOISE,
} = {}) {
  const enrolled = people.includes(speaker);
  const vector = speakerVector(seed, speaker, dim);
  const direction = noiseDirection(seed, speaker, index, vector, dim);
  const size = enrolled
    ? noiseSize(seed, speaker, index, noiseRange)
    : unknownNoise;
  const mixed = new Float64Array(dim);
  for (let i = 0; i < dim; i++) mixed[i] = vector[i] + size * direction[i];
  const embedding = normalize(mixed);
  return Array.from(embedding);
}

/**
 * 24 kHz mono s16le PCM for one turn: a seeded sine at the declared speech
 * length and level, then trailing silence. Speech is quantized to 20 ms
 * frames so the turn gate's frame loop opens and closes each turn cleanly.
 */
export function turnPcm({
  seed,
  index = 0,
  speaker = "",
  speechMs = 1500,
  rmsDb = -20,
  rate = RATE,
  trailingSilenceMs = TRAILING_SILENCE_MS,
} = {}) {
  const frames = Math.max(0, Math.round(Number(speechMs) / FRAME_MS));
  const speechSamples = frames * ((rate / 1000) * FRAME_MS);
  const silenceSamples = Math.round((trailingSilenceMs / 1000) * rate);
  const buffer = Buffer.alloc((speechSamples + silenceSamples) * 2);
  const level = Math.min(32767, Math.max(0, 10 ** (Number(rmsDb) / 20)));
  const amplitude = Math.min(32767, Math.round(32768 * level * Math.SQRT2));
  const hash = hashText(`${seed}:pcm:${index}:${speaker}`);
  const frequency = 180 + (hash % 420);
  const phase = ((hash >>> 8) % 360) * (Math.PI / 180);
  for (let i = 0; i < speechSamples; i++) {
    const angle = (2 * Math.PI * frequency * i) / rate + phase;
    buffer.writeInt16LE(Math.round(amplitude * Math.sin(angle)), i * 2);
  }
  return buffer;
}

const SAMPLE_RATE = 16000;

/**
 * Fingerprint of the 16 kHz sample stream the fake extractor receives. Each
 * turn is a single seeded sine, so the turn's identity is the tone frequency
 * measured over its non-silent span. Ignoring silence and amplitude keeps the
 * key stable when the turn gate passes only the trimmed speech slice
 * (`speakerPcm`) instead of the silence-padded buffer, and zero crossings do
 * not move with the speaking level.
 */
export function embeddingKey(samples) {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const magnitude = Math.abs(samples[i]);
    if (magnitude > peak) peak = magnitude;
  }
  if (peak === 0) return "silence";
  const threshold = peak * 0.1;
  let start = -1;
  let end = -1;
  for (let i = 0; i < samples.length; i++) {
    if (Math.abs(samples[i]) > threshold) {
      if (start < 0) start = i;
      end = i;
    }
  }
  let crossings = 0;
  let firstCross = -1;
  let lastCross = -1;
  let previousSign = samples[start] >= 0 ? 1 : -1;
  for (let i = start + 1; i <= end; i++) {
    const sign = samples[i] >= 0 ? 1 : -1;
    if (sign !== previousSign) {
      crossings += 1;
      if (firstCross < 0) firstCross = i;
      lastCross = i;
      previousSign = sign;
    }
  }
  if (crossings < 2 || lastCross <= firstCross) return "silence";
  const periods = (crossings - 1) / 2;
  const spanSec = (lastCross - firstCross) / SAMPLE_RATE;
  return `tone:${Math.round(periods / spanSec)}`;
}

/**
 * Fake sherpa-onnx addon whose extractor returns the synthesized embedding
 * registered for the samples it is handed. Mirrors the shape created by the
 * voice client: createStream -> acceptWaveform -> compute.
 */
export function createFakeSherpa({ resolveEmbedding = () => null } = {}) {
  class SpeakerEmbeddingExtractor {
    constructor(config) {
      if (!config || !config.model) {
        throw new Error("speaker model path is required");
      }
      this.dim = EMBEDDING_DIM;
    }

    createStream() {
      const stream = {
        samples: null,
        sampleRate: null,
        acceptWaveform({ samples, sampleRate }) {
          if (sampleRate !== 16000) {
            throw new Error("harness: expected 16 kHz samples");
          }
          stream.samples = samples;
        },
      };
      return stream;
    }

    compute(stream) {
      const embedding = resolveEmbedding(stream.samples);
      if (!embedding) {
        throw new Error("harness: no synthesized embedding for these samples");
      }
      return Float32Array.from(embedding);
    }
  }
  return { SpeakerEmbeddingExtractor };
}
