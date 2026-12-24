// Speaker identification for voice turns: 24 kHz s16le PCM (the bridge's mic
// format) -> 16 kHz samples -> sherpa-onnx speaker embedding -> enrolled
// centroid match. The sherpa addon is optional and resolved from $VOICE_DIR by
// the child client; when it or the model is absent the caller runs unlabelled.
//
// Matching thresholds sit between two measured populations: the owner's own
// live turns scored 0.418, 0.52 and 0.676 against his enrolled centroid while
// synthetic impostors stayed <= 0.23, so the cosine bar is 0.40: 0.17 above
// the impostor ceiling and below the lowest live owner turn (0.418). Margin
// stays 0.08. Shadow mode labels asks; it does not gate.

export const DEFAULT_COSINE_THRESHOLD = 0.4;
export const DEFAULT_MARGIN_THRESHOLD = 0.08;
const DEFAULT_MIN_DURATION_SEC = 1.5;
const DEFAULT_MIN_RMS_DB = -45;

const norm = (v) => {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  const n = Math.sqrt(s) || 1;
  return Float32Array.from(v, (x) => x / n);
};

const cos = (a, b) => {
  let d = 0;
  for (let i = 0; i < a.length; i++) d += a[i] * b[i];
  return d;
};

/** Linear-interpolation decimation of 24 kHz mono s16le chunks to 16 kHz floats. */
export function pcm24kTo16k(buffer) {
  const total = Math.floor(buffer.length / 2);
  if (total === 0) return new Float32Array(0);
  const outLength = Math.floor((total * 2) / 3);
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const position = i * 1.5;
    const index = Math.floor(position);
    const fraction = position - index;
    const a = buffer.readInt16LE(index * 2) / 32768;
    const b =
      index + 1 < total ? buffer.readInt16LE((index + 1) * 2) / 32768 : a;
    out[i] = a + (b - a) * fraction;
  }
  return out;
}

export function createSpeakerId({
  sherpa,
  model,
  threads = 2,
  cosineThreshold = DEFAULT_COSINE_THRESHOLD,
  marginThreshold = DEFAULT_MARGIN_THRESHOLD,
  minDurationSec = DEFAULT_MIN_DURATION_SEC,
  minRmsDb = DEFAULT_MIN_RMS_DB,
} = {}) {
  if (!sherpa?.SpeakerEmbeddingExtractor) {
    throw new Error("sherpa-onnx-node is not available");
  }
  if (!model) throw new Error("speaker model path is required");

  const t0 = Date.now();
  const extractor = new sherpa.SpeakerEmbeddingExtractor({
    model,
    numThreads: threads,
    provider: "cpu",
    debug: 0,
  });
  const loadMs = Date.now() - t0;
  const dim = extractor.dim;
  const enrolled = new Map(); // personId -> normalized centroid Float32Array
  const limits = {
    cosineThreshold,
    marginThreshold,
    minDurationSec,
    minRmsDb,
  };

  function embed(samples, sampleRate = 16000) {
    const stream = extractor.createStream();
    stream.acceptWaveform({ samples, sampleRate });
    return extractor.compute(stream);
  }

  /** Load normalized centroids from the voice memory's people snapshot. */
  function loadCentroids(people = {}) {
    enrolled.clear();
    for (const [personId, person] of Object.entries(people)) {
      if (!Array.isArray(person?.centroid)) continue;
      const centroid = Float32Array.from(person.centroid);
      if (centroid.length !== dim) continue;
      enrolled.set(personId, norm(centroid));
    }
    return [...enrolled.keys()];
  }

  /** Enroll a person from several clips (each {samples, sampleRate}); centroid is
   *  the normalized mean of the normalized clip embeddings. */
  function enroll(personId, clips) {
    const acc = new Float64Array(dim);
    let n = 0;
    for (const clip of clips) {
      if (clip.durSec != null && clip.durSec < 0.8) continue;
      const embedding = norm(embed(clip.samples, clip.sampleRate || 16000));
      for (let i = 0; i < dim; i++) acc[i] += embedding[i];
      n++;
    }
    if (!n) throw new Error(`no usable enrollment clip for ${personId}`);
    const centroid = norm(acc);
    enrolled.set(personId, centroid);
    return { centroid, clipCount: n };
  }

  /** Resolve one turn's PCM against the enrolled centroids. */
  function resolve({ samples, sampleRate = 16000, rmsDb = null }) {
    const durSec = samples.length / sampleRate;
    let rms = rmsDb;
    if (rms == null) {
      let s = 0;
      for (let i = 0; i < samples.length; i++) s += samples[i] * samples[i];
      const r = samples.length ? Math.sqrt(s / samples.length) : 0;
      rms = r > 0 ? 20 * Math.log10(r) : -120;
    }
    const quality = {
      durSec: +durSec.toFixed(2),
      rmsDb: +rms.toFixed(1),
      gateOk: true,
      reason: null,
    };
    if (rms < limits.minRmsDb) {
      quality.gateOk = false;
      quality.reason = "too_quiet";
      return {
        personId: "unknown",
        confidence: null,
        margin: null,
        bestScore: null,
        secondScore: null,
        quality,
      };
    }
    if (durSec < 0.5) {
      quality.gateOk = false;
      quality.reason = "too_short";
      return {
        personId: "unknown",
        bestPerson: null,
        confidence: null,
        margin: null,
        bestScore: null,
        secondScore: null,
        quality,
      };
    }
    const embedding = norm(embed(samples, sampleRate));
    if (enrolled.size === 0) {
      quality.reason = "no_enrollments";
      return {
        personId: "unknown",
        confidence: null,
        margin: null,
        bestScore: null,
        secondScore: null,
        quality,
        embedding,
      };
    }
    const tooShort = durSec < limits.minDurationSec;
    const scores = [...enrolled]
      .map(([id, centroid]) => ({ id, score: cos(embedding, centroid) }))
      .sort((a, b) => b.score - a.score);
    const best = scores[0];
    const secondScore = scores[1]?.score ?? null;
    const second = secondScore ?? -1;
    const margin = best.score - second;
    if (tooShort) {
      // The scores are still returned: the turn gate may weigh a short clip
      // against the owner's last verified turn.
      quality.gateOk = false;
      quality.reason = "too_short";
    }
    const accepted =
      !tooShort &&
      best.score >= limits.cosineThreshold &&
      margin >= limits.marginThreshold;
    return {
      bestPerson: best.id,
      personId: accepted ? best.id : "unknown",
      confidence: +best.score.toFixed(3),
      margin: +margin.toFixed(3),
      bestScore: +best.score.toFixed(3),
      secondScore: secondScore === null ? null : +secondScore.toFixed(3),
      quality,
      embedding,
    };
  }

  function listPeople() {
    return [...enrolled.keys()];
  }

  /** Update the live matching bars when config.json changes. */
  function setThresholds({
    cosineThreshold: cosine,
    marginThreshold: margin,
  } = {}) {
    if (typeof cosine === "number" && Number.isFinite(cosine) && cosine > 0) {
      limits.cosineThreshold = cosine;
    }
    if (typeof margin === "number" && Number.isFinite(margin) && margin > 0) {
      limits.marginThreshold = margin;
    }
    return { ...limits };
  }

  return {
    dim,
    loadMs,
    thresholds: limits,
    setThresholds,
    loadCentroids,
    enroll,
    resolve,
    listPeople,
  };
}
