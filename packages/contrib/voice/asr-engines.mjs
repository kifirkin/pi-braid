/* global performance */
// ASR engines for the local voice child: Parakeet TDT v3 int8 transducer
// (default) and Whisper (explicit opt-in). Both sit behind one factory that
// keeps the existing `createSherpaAsr({ sherpa, config, log })` contract and
// gates every turn on Silero VAD before decoding.
import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

const ASR_RATE = 16000;

export const PARAKEET_MODEL_FILES = Object.freeze([
  "encoder.int8.onnx",
  "decoder.int8.onnx",
  "joiner.int8.onnx",
  "tokens.txt",
]);

export const WHISPER_DEFAULT_MODEL = "sherpa-onnx-whisper-base";

/** Parakeet files in a model dir, with any missing required names listed. */
export function resolveParakeetFiles(modelDir) {
  if (!modelDir) return null;
  const pathOf = (name) => join(modelDir, name);
  const missing = PARAKEET_MODEL_FILES.filter(
    (name) => !existsSync(pathOf(name)),
  );
  const ortConfig = existsSync(pathOf("ort.config"))
    ? pathOf("ort.config")
    : null;
  return {
    encoder: pathOf("encoder.int8.onnx"),
    decoder: pathOf("decoder.int8.onnx"),
    joiner: pathOf("joiner.int8.onnx"),
    tokens: pathOf("tokens.txt"),
    ortConfig,
    missing,
  };
}

export function parakeetFilesPresent(modelDir) {
  const files = resolveParakeetFiles(modelDir);
  return Boolean(files) && files.missing.length === 0;
}

/** Whisper files in a model dir, preferring the int8 weights when present. */
export function resolveWhisperFiles(modelDir) {
  let names = [];
  try {
    names = readdirSync(modelDir);
  } catch {
    return null;
  }
  const pick = (suffix) => {
    const hit = names.find((name) => name.endsWith(suffix));
    return hit ? join(modelDir, hit) : null;
  };
  const encoder = pick("encoder.int8.onnx") ?? pick("encoder.onnx");
  const decoder = pick("decoder.int8.onnx") ?? pick("decoder.onnx");
  const tokens = pick("tokens.txt");
  return encoder && decoder && tokens ? { encoder, decoder, tokens } : null;
}

export function whisperFilesPresent(modelDir) {
  return Boolean(resolveWhisperFiles(modelDir));
}

/** Required ASR model files missing from the directory selected for config. */
export function missingAsrFiles(config) {
  const engine = config?.asrEngine;
  if (engine === "whisper") {
    return resolveWhisperFiles(config.asrModel) ? [] : [config.asrModel];
  }
  if (engine === "parakeet") {
    return parakeetFilesPresent(config.asrModel) ? [] : [config.asrModel];
  }
  // No explicit engine: accept whichever model layout is present, else the
  // default Parakeet directory is reported missing.
  if (
    parakeetFilesPresent(config?.asrModel) ||
    resolveWhisperFiles(config?.asrModel)
  ) {
    return [];
  }
  return config?.asrModel ? [config.asrModel] : [];
}

/** Whisper language hint: empty for auto detection, else the base code. */
export function resolveAsrLanguage(configured = "auto") {
  const value = String(configured ?? "auto")
    .trim()
    .toLowerCase();
  if (!value || value === "auto") return "";
  return value.split("-")[0];
}

function detectAsrEngine(config) {
  if (config?.asrEngine === "parakeet" || config?.asrEngine === "whisper") {
    return config.asrEngine;
  }
  if (parakeetFilesPresent(config?.asrModel)) return "parakeet";
  if (resolveWhisperFiles(config?.asrModel)) return "whisper";
  return "parakeet";
}

function createSileroGate(sherpa, config) {
  if (!sherpa?.Vad) return null;
  const settings = config.silero;
  const windowSize = settings.windowSize;
  const vad = new sherpa.Vad(
    {
      sileroVad: {
        model: config.vadModel,
        threshold: settings.threshold,
        minSilenceDuration: settings.minSilenceDuration,
        minSpeechDuration: settings.minSpeechDuration,
        windowSize,
        maxSpeechDuration: settings.maxSpeechDuration,
      },
      sampleRate: ASR_RATE,
      numThreads: 1,
      provider: "cpu",
      debug: 0,
    },
    30,
  );
  const flushSamples = Math.round(
    ASR_RATE * Math.max(0.5, settings.minSilenceDuration + 0.35),
  );
  return {
    detect(samples) {
      vad.reset();
      let segments = 0;
      const push = (chunk) => {
        vad.acceptWaveform(chunk);
        while (!vad.isEmpty()) {
          segments += 1;
          vad.pop();
        }
      };
      for (let off = 0; off < samples.length; off += windowSize) {
        push(samples.subarray(off, Math.min(off + windowSize, samples.length)));
      }
      const zeros = new Float32Array(flushSamples);
      for (let off = 0; off < zeros.length; off += windowSize) {
        push(zeros.subarray(off, Math.min(off + windowSize, zeros.length)));
      }
      return segments;
    },
  };
}

export function createSherpaAsr({ sherpa, config, log = () => {} }) {
  if (!sherpa?.OfflineRecognizer) {
    throw new Error("sherpa-onnx-node is not available");
  }
  const engine = detectAsrEngine(config);
  const started = performance.now();
  let recognizer;
  let ready;

  if (engine === "parakeet") {
    const files = resolveParakeetFiles(config.asrModel);
    if (!files || files.missing.length > 0) {
      const missing = files?.missing ?? PARAKEET_MODEL_FILES;
      throw new Error(
        `Parakeet model files missing in ${config.asrModel}: ${missing.join(", ")}`,
      );
    }
    const provider = files.ortConfig ? `cpu:${files.ortConfig}` : "cpu";
    recognizer = new sherpa.OfflineRecognizer({
      featConfig: { sampleRate: ASR_RATE, featureDim: 80 },
      modelConfig: {
        transducer: {
          encoder: files.encoder,
          decoder: files.decoder,
          joiner: files.joiner,
        },
        tokens: files.tokens,
        modelType: "nemo_transducer",
        provider,
        numThreads: config.threads,
        debug: 0,
      },
    });
    ready = {
      engine: "parakeet",
      model: config.asrModel,
      encoder: basename(files.encoder),
      decoder: basename(files.decoder),
      joiner: basename(files.joiner),
      tokens: basename(files.tokens),
      provider,
      ort_config: files.ortConfig ? basename(files.ortConfig) : null,
    };
  } else {
    const files = resolveWhisperFiles(config.asrModel);
    if (!files) {
      throw new Error(`whisper model files not found in ${config.asrModel}`);
    }
    const language = resolveAsrLanguage(config.language);
    recognizer = new sherpa.OfflineRecognizer({
      featConfig: { sampleRate: ASR_RATE, featureDim: 80 },
      modelConfig: {
        whisper: {
          encoder: files.encoder,
          decoder: files.decoder,
          language,
          task: "transcribe",
        },
        tokens: files.tokens,
        numThreads: config.threads,
        provider: "cpu",
        debug: 0,
      },
    });
    ready = {
      engine: "whisper",
      language: language || "auto",
      model: config.asrModel,
      encoder: basename(files.encoder),
      decoder: basename(files.decoder),
    };
  }

  const loadMs = Math.round(performance.now() - started);
  const gate = createSileroGate(sherpa, config);
  const maxTokensPerSecond = String(config.maxTokensPerSecond);
  log("asr_ready", {
    load_ms: loadMs,
    ...ready,
    threads: config.threads,
    max_tokens_per_second: config.maxTokensPerSecond,
    silero: Boolean(gate),
  });

  async function transcribe(samples) {
    const t0 = performance.now();
    let segments = null;
    let vadMs = 0;
    if (gate) {
      segments = gate.detect(samples);
      vadMs = performance.now() - t0;
      if (segments === 0) {
        return {
          text: "",
          lang: null,
          segments: 0,
          vadMs: +vadMs.toFixed(1),
          decodeMs: 0,
        };
      }
    }
    const stream = recognizer.createStream();
    if (engine === "whisper") {
      // The default 6 tokens/s cap truncates short Russian commands; 12 keeps
      // them whole (measured on the phrase corpus).
      stream.setOption("max_tokens_per_second", maxTokensPerSecond);
    }
    // The full turn audio goes to the recognizer: silero only decides whether
    // speech is present. Decoding just the VAD segment clips the onset of a
    // short phrase and measurably garbles Russian commands, while the turn
    // gate already bounds the preroll and hangover silence around the speech.
    stream.acceptWaveform({ samples, sampleRate: ASR_RATE });
    let result = null;
    if (engine === "whisper" || typeof recognizer.decodeAsync === "function") {
      result = await recognizer.decodeAsync(stream);
    } else if (typeof recognizer.decode === "function") {
      recognizer.decode(stream);
    }
    let fromGet = null;
    if (typeof recognizer.getResult === "function") {
      try {
        fromGet = recognizer.getResult(stream);
      } catch {
        fromGet = null;
      }
    }
    return {
      text: String(fromGet?.text ?? result?.text ?? "").trim(),
      lang: result?.lang ?? fromGet?.lang ?? null,
      segments,
      vadMs: +vadMs.toFixed(1),
      decodeMs: +(performance.now() - t0 - vadMs).toFixed(1),
    };
  }

  return {
    transcribe,
    loadMs,
    engine,
    provider: ready.provider ?? "cpu",
  };
}
