// Controller configuration: defaults, strict validation, env overrides and the
// JSON file under <braid home>/controller/config.json. BRAID_HOME relocates the
// tree; without it the root is ~/.pi/agent/braid. The loader returns
// { config, warnings }: an unknown key warns and is ignored, a wrong type or
// out-of-range value throws with the full key path.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  ASSET_MAX_BYTES,
  ASSET_MIN_SHORT_SIDE,
  DEFAULT_PROVIDERS,
  INTERACTIVE_TIMEOUT_MS,
  SHADOW_TIMEOUT_MS,
} from "./decision-client.mjs";
import {
  DEFAULT_SAFETY_TEXT_PATTERNS,
  DEFAULT_SAFETY_WORDS,
  REFUSAL_CODES,
} from "./executor.mjs";
import { STRING_HELPER_DEFAULTS } from "./string-helper.mjs";
import {
  CRITICAL_PATTERN_SOURCES,
  compileCriticalPatterns,
} from "./safety-policy.mjs";

export { DEFAULT_SAFETY_TEXT_PATTERNS, DEFAULT_SAFETY_WORDS, REFUSAL_CODES };

export const DEFAULT_THRESHOLDS = {
  stopAt: 0.8,
  rePerceiveAt: 0.4,
  confirmBelow: 0.35,
  escalateSafeBelow: 0.55,
  minActionProb: 0.25,
  disagreementLimit: 3,
  rePerceiveLimit: 5,
};

export const DEFAULT_CAPS = {
  maxElements: 120,
  maxLabelChars: 200,
  maxValueChars: 200,
};

export const DEFAULT_OCR = {
  languages: ["ru-RU", "en-US"],
  mode: "accurate",
  persistent: false,
};

export const DEFAULT_HARNESS = {
  stageDefaults: { stateBuildMs: 8, decisionMs: 80, actionMs: 6 },
};

export const DEFAULT_ASSETS = {
  minShortSide: ASSET_MIN_SHORT_SIDE,
  maxBytes: ASSET_MAX_BYTES,
};

export const DEFAULT_LIVE = {
  enabled: false,
  captureMaxEdge: 1280,
  jpegQuality: 80,
  axMaxDepth: 8,
  axMaxNodes: 200,
  ocrFallbackBelow: 5,
  userTakeover: true,
  userTakeoverPx: 15,
  escStop: true,
};

export const DEFAULT_STRING_HELPER = {
  enabled: true,
  baseUrl: STRING_HELPER_DEFAULTS.baseUrl,
  model: STRING_HELPER_DEFAULTS.model,
  fallbackModels: [...STRING_HELPER_DEFAULTS.fallbackModels],
  keyEnvs: [...STRING_HELPER_DEFAULTS.keyEnvs],
  maxTokens: STRING_HELPER_DEFAULTS.maxTokens,
  timeoutMs: STRING_HELPER_DEFAULTS.timeoutMs,
  temperature: STRING_HELPER_DEFAULTS.temperature,
};

export const DEFAULT_EXECUTOR = {
  enabled: true,
  confirmationTtlMs: 120000,
  auditDir: "controller/runs",
  auditTypedText: false,
  refusalCodes: [...REFUSAL_CODES],
  dryRunSender: true,
};

export const DEFAULT_LOOP = {
  maxSteps: 40,
  maxConsecutiveRefusals: 4,
  stepIntervalMs: 150,
};

export const DEFAULT_TOOLS = {
  runShell: { enabled: true, timeoutMs: 15000, maxOutputBytes: 8192 },
};

export const DEFAULT_VOICE = {
  clientPath: null,
  idleDisconnectMs: 45000,
  speakerMinDurationSec: 0.8,
  mode: "pipeline",
  acks: "minimal",
  startChime: true,
  bargeIn: false,
  bargeInOwnerOnly: true,
  aec: true,
  brain: {
    baseUrl: "https://llm.agent-zero.ai/v1",
    model: "qwen-3-8-flash",
    fallbackModels: [],
    keyEnvs: ["AGENT_ZERO_API_KEY_P0"],
    maxTokens: 300,
    timeoutMs: 8000,
    reasoningEffort: "none",
  },
  speechHttp: {
    model: "realtime-1-mini",
    baseUrl: "https://api.fish.audio/v1",
    dailyBudgetUsd: 0.5,
    maxTurnsPerMinute: 20,
    maxInputAudioSec: 15,
    maxHistoryAudioSec: 120,
    idleTimeoutMs: 20000,
    maxRequestMs: 60000,
    fallbackToPipeline: true,
    contextHints: [],
  },
  asr: { engine: "parakeet" },
  tts: {
    referenceId: "8ff3d6856bb34a839a0aba13485b3721",
    model: "s3-pro",
    fallbackModel: null,
    dailyBudgetUsd: 0.25,
    latency: "low",
    speed: 1.0,
  },
  realtime: {
    enabled: false,
    requireKeySpendLimit: false,
    maxSessionMinutes: 20,
    dailyMaxSpendUsd: 2.0,
    idleDisconnectMs: 45000,
  },
};

/** Desktop planner settings. "sighted" (default) plans every step with one
 *  recent small/fast vision model under strict JSON and zero reasoning
 *  overhead by default (auto-low on endpoints that require reasoning).
 *  Legacy "adaptive", "generative" and "jev" modes remain selectable. */
export const DEFAULT_PLANNER = {
  mode: "sighted",
  baseUrl: "https://llm.agent-zero.ai/v1",
  model: "qwen-3-8-flash",
  fallbackModels: ["deepseek-v4-1-flash-1214", "gemini-3-8-flash"],
  keyEnvs: ["AGENT_ZERO_API_KEY_P0"],
  maxTokens: 2048,
  timeoutMs: 20000,
  reasoningEffort: "none",
  responseFormat: "json_object",
  captureMaxEdge: 1280,
  jpegQuality: 80,
  maxPromptElements: 80,
  maxRecentActions: 6,
  maxSequenceSteps: 12,
  maxSequenceDurationMs: 4000,
  ocrFallbackBelow: 0,
  adaptiveMinNonChromeElements: 4,
  maxAssistStreakOnRichAx: 6,
  maxFailuresBeforeAssist: 2,
};

export const DEFAULT_CAPSULE = {
  enabled: false,
  pollMs: 800,
  position: "top-center",
  theme: "system",
  maxWidth: 460,
  bubbleTtlMs: 6000,
};

export const DEFAULT_OVERLAY = {
  enabled: false,
  position: "top-center",
  cursorTrails: true,
  clickRipples: true,
  keystrokeHud: true,
  keyHudPosition: "bottom-center",
  showGoal: true,
  showModelTag: true,
  durationMs: 1800,
  trailDurationMs: 900,
  privacyMask: true,
};

export const DEFAULT_CONFIRM = { stateDir: "controller" };

export const DEFAULT_DAEMON = {
  enabled: false,
  host: "127.0.0.1",
  port: 8792,
  tokenFile: null,
};

export const DEFAULT_EVENTS = {
  ring: 2000,
  maxBytes: 4194304,
  clientQueue: 256,
  heartbeatMs: 15000,
};

export const DEFAULT_GAME = {
  enabled: true,
  streamFps: 8,
  keyWatchdogMs: 3000,
  maxConcurrentSkills: 2,
};

export const LOOPBACK_HOSTS = ["127.0.0.1", "::1"];

/** Fresh copy of the built-in defaults. */
export function defaultConfig() {
  return {
    provider: null,
    textQuestion: false,
    holdQuestion: false,
    thresholds: { ...DEFAULT_THRESHOLDS },
    safety: {
      mode: "yolo",
      forbiddenLabelWords: [...DEFAULT_SAFETY_WORDS],
      forbiddenTextPatterns: [...DEFAULT_SAFETY_TEXT_PATTERNS],
      criticalTextPatterns: [...CRITICAL_PATTERN_SOURCES],
    },
    caps: { ...DEFAULT_CAPS },
    providers: DEFAULT_PROVIDERS.map((p) => ({
      ...p,
      keyEnvs: Array.isArray(p.keyEnvs) ? [...p.keyEnvs] : p.keyEnvs,
      timeoutMs: p.timeoutMs ?? INTERACTIVE_TIMEOUT_MS,
    })),
    timeouts: {
      interactiveMs: INTERACTIVE_TIMEOUT_MS,
      shadowMs: SHADOW_TIMEOUT_MS,
    },
    ocr: {
      languages: [...DEFAULT_OCR.languages],
      mode: DEFAULT_OCR.mode,
      persistent: DEFAULT_OCR.persistent,
    },
    harness: { stageDefaults: { ...DEFAULT_HARNESS.stageDefaults } },
    assets: { ...DEFAULT_ASSETS },
    executor: {
      ...DEFAULT_EXECUTOR,
      refusalCodes: [...DEFAULT_EXECUTOR.refusalCodes],
    },
    loop: { ...DEFAULT_LOOP },
    tools: { runShell: { ...DEFAULT_TOOLS.runShell } },
    stringHelper: {
      ...DEFAULT_STRING_HELPER,
      fallbackModels: [...DEFAULT_STRING_HELPER.fallbackModels],
      keyEnvs: [...DEFAULT_STRING_HELPER.keyEnvs],
    },
    planner: {
      ...DEFAULT_PLANNER,
      fallbackModels: [...DEFAULT_PLANNER.fallbackModels],
      keyEnvs: [...DEFAULT_PLANNER.keyEnvs],
    },
    voice: {
      ...DEFAULT_VOICE,
      brain: {
        ...DEFAULT_VOICE.brain,
        fallbackModels: [...DEFAULT_VOICE.brain.fallbackModels],
        keyEnvs: [...DEFAULT_VOICE.brain.keyEnvs],
      },
      speechHttp: {
        ...DEFAULT_VOICE.speechHttp,
        contextHints: [...DEFAULT_VOICE.speechHttp.contextHints],
      },
      asr: { ...DEFAULT_VOICE.asr },
      tts: { ...DEFAULT_VOICE.tts },
      realtime: { ...DEFAULT_VOICE.realtime },
    },
    confirm: { ...DEFAULT_CONFIRM },
    live: { ...DEFAULT_LIVE },
    capsule: { ...DEFAULT_CAPSULE },
    overlay: { ...DEFAULT_OVERLAY },
    daemon: { ...DEFAULT_DAEMON },
    events: { ...DEFAULT_EVENTS },
    game: { ...DEFAULT_GAME },
  };
}

/** Braid home root; BRAID_HOME wins, else ~/.pi/agent/braid. Null when no
 *  absolute root can be derived (same refusal contract as the contrib helpers). */
export function braidRoot({ env = process.env } = {}) {
  const override = env?.BRAID_HOME;
  if (override && String(override).trim()) {
    return isAbsolute(override) ? resolve(override) : null;
  }
  let home;
  try {
    home = env?.HOME || homedir();
  } catch {
    return null;
  }
  if (!home || !isAbsolute(home)) return null;
  return join(home, ".pi", "agent", "braid");
}

/** Default config file path: <braid home>/controller/config.json. */
export function defaultConfigPath({ env = process.env } = {}) {
  const root = braidRoot({ env });
  return root === null ? null : join(root, "controller", "config.json");
}

/** Effective config path: explicit argument, JEV_CONTROLLER_CONFIG, then the
 *  default path. */
export function resolveConfigPath({ env = process.env, configPath } = {}) {
  if (configPath) return resolve(configPath);
  const fromEnv = String(env?.JEV_CONTROLLER_CONFIG ?? "").trim();
  if (fromEnv) return resolve(fromEnv);
  return defaultConfigPath({ env });
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cloneProvider(provider) {
  const copy = { ...provider };
  if (Array.isArray(provider?.keyEnvs)) copy.keyEnvs = [...provider.keyEnvs];
  return copy;
}

function fail(path, message) {
  throw new Error(`config: ${path} ${message}`);
}

function expectObject(value, path) {
  if (!isPlainObject(value)) fail(path, "must be an object");
}

function expectFiniteNumber(value, path, { min, max, integer } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail(path, `${JSON.stringify(value)} is not a finite number`);
  }
  if (integer && !Number.isInteger(value)) fail(path, "must be an integer");
  if (min !== undefined && value < min) fail(path, `must be >= ${min}`);
  if (max !== undefined && value > max) fail(path, `must be <= ${max}`);
}

function expectString(value, path) {
  if (typeof value !== "string" || !value.trim()) {
    fail(path, "must be a non-empty string");
  }
}

function expectStringArray(value, path) {
  if (!Array.isArray(value) || value.length === 0) {
    fail(path, "must be a non-empty array of strings");
  }
  value.forEach((item, i) => {
    if (typeof item !== "string" || !item.trim()) {
      fail(`${path}[${i}]`, "must be a non-empty string");
    }
  });
}

function validateProviderUrl(value, path) {
  expectString(value, path);
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    fail(path, `is not a valid URL: ${value}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    fail(path, "must use http or https");
  }
}

function validateThresholds(user, path, warnings) {
  expectObject(user, path);
  const allowed = new Set(Object.keys(DEFAULT_THRESHOLDS));
  for (const key of Object.keys(user)) {
    const at = `${path}.${key}`;
    if (!allowed.has(key)) {
      warnings.push(`unknown config key "${at}" ignored`);
      continue;
    }
    const value = user[key];
    if (key === "disagreementLimit" || key === "rePerceiveLimit") {
      expectFiniteNumber(value, at, { integer: true, min: 1 });
    } else {
      expectFiniteNumber(value, at, { min: 0, max: 1 });
    }
  }
}

function validateSafety(user, path, warnings) {
  expectObject(user, path);
  const allowed = new Set([
    "mode",
    "forbiddenLabelWords",
    "forbiddenTextPatterns",
    "criticalTextPatterns",
  ]);
  for (const key of Object.keys(user)) {
    const at = `${path}.${key}`;
    if (!allowed.has(key)) {
      warnings.push(`unknown config key "${at}" ignored`);
      continue;
    }
    if (key === "mode") {
      if (user[key] !== "yolo" && user[key] !== "strict") {
        fail(
          at,
          `must be "yolo" or "strict" (got ${JSON.stringify(user[key])})`,
        );
      }
      continue;
    }
    expectStringArray(user[key], at);
    if (key === "forbiddenTextPatterns" || key === "criticalTextPatterns") {
      user[key].forEach((pattern, i) => {
        try {
          new RegExp(pattern, "iu");
        } catch (err) {
          fail(
            `${at}[${i}]`,
            `is not a valid regular expression: ${err.message}`,
          );
        }
      });
    }
  }
}

function validateCaps(user, path, warnings) {
  expectObject(user, path);
  const allowed = new Set(Object.keys(DEFAULT_CAPS));
  for (const key of Object.keys(user)) {
    const at = `${path}.${key}`;
    if (!allowed.has(key)) {
      warnings.push(`unknown config key "${at}" ignored`);
      continue;
    }
    expectFiniteNumber(user[key], at, { integer: true, min: 1 });
  }
}

function validateProviders(user, path, warnings) {
  if (!Array.isArray(user) || user.length === 0) {
    fail(path, "must be a non-empty array of provider objects");
  }
  const ids = new Set();
  user.forEach((provider, i) => {
    const at = `${path}[${i}]`;
    expectObject(provider, at);
    const allowed = new Set([
      "id",
      "baseUrl",
      "model",
      "keyEnv",
      "keyEnvs",
      "timeoutMs",
    ]);
    for (const key of Object.keys(provider)) {
      if (!allowed.has(key)) {
        warnings.push(`unknown config key "${at}.${key}" ignored`);
      }
    }
    expectString(provider.id, `${at}.id`);
    if (ids.has(provider.id))
      fail(`${at}.id`, `duplicates provider id ${JSON.stringify(provider.id)}`);
    ids.add(provider.id);
    validateProviderUrl(provider.baseUrl, `${at}.baseUrl`);
    expectString(provider.model, `${at}.model`);
    if (provider.keyEnvs !== undefined) {
      expectStringArray(provider.keyEnvs, `${at}.keyEnvs`);
    }
    const keyEnv =
      provider.keyEnv !== undefined
        ? provider.keyEnv
        : Array.isArray(provider.keyEnvs)
          ? provider.keyEnvs[0]
          : undefined;
    expectString(keyEnv, `${at}.keyEnv`);
    if (provider.timeoutMs !== undefined) {
      expectFiniteNumber(provider.timeoutMs, `${at}.timeoutMs`, { min: 1 });
    }
  });
}

function validateTimeouts(user, path, warnings) {
  expectObject(user, path);
  const allowed = new Set(["interactiveMs", "shadowMs"]);
  for (const key of Object.keys(user)) {
    const at = `${path}.${key}`;
    if (!allowed.has(key)) {
      warnings.push(`unknown config key "${at}" ignored`);
      continue;
    }
    expectFiniteNumber(user[key], at, { min: 1 });
  }
}

function validateOcr(user, path, warnings) {
  expectObject(user, path);
  const allowed = new Set(Object.keys(DEFAULT_OCR));
  for (const key of Object.keys(user)) {
    const at = `${path}.${key}`;
    if (!allowed.has(key)) {
      warnings.push(`unknown config key "${at}" ignored`);
      continue;
    }
    if (key === "languages") {
      expectStringArray(user[key], at);
    } else if (key === "persistent") {
      if (typeof user[key] !== "boolean") fail(at, "must be a boolean");
    } else if (user[key] !== "accurate" && user[key] !== "fast") {
      fail(
        at,
        `must be "accurate" or "fast" (got ${JSON.stringify(user[key])})`,
      );
    }
  }
}

function validateHarness(user, path, warnings) {
  expectObject(user, path);
  for (const key of Object.keys(user)) {
    const at = `${path}.${key}`;
    if (key !== "stageDefaults") {
      warnings.push(`unknown config key "${at}" ignored`);
      continue;
    }
    const stage = user.stageDefaults;
    expectObject(stage, at);
    const allowed = new Set(Object.keys(DEFAULT_HARNESS.stageDefaults));
    for (const field of Object.keys(stage)) {
      const fieldPath = `${at}.${field}`;
      if (!allowed.has(field)) {
        warnings.push(`unknown config key "${fieldPath}" ignored`);
        continue;
      }
      expectFiniteNumber(stage[field], fieldPath, { min: 0 });
    }
  }
}

function validateAssets(user, path, warnings) {
  expectObject(user, path);
  const allowed = new Set(["minShortSide", "maxBytes"]);
  for (const key of Object.keys(user)) {
    const at = `${path}.${key}`;
    if (!allowed.has(key)) {
      warnings.push(`unknown config key "${at}" ignored`);
      continue;
    }
    expectFiniteNumber(user[key], at, { integer: true, min: 1 });
  }
}

function validateLive(user, path, warnings) {
  expectObject(user, path);
  const allowed = new Set(Object.keys(DEFAULT_LIVE));
  for (const key of Object.keys(user)) {
    const at = `${path}.${key}`;
    if (!allowed.has(key)) {
      warnings.push(`unknown config key "${at}" ignored`);
      continue;
    }
    const value = user[key];
    if (key === "enabled") {
      if (typeof value !== "boolean") fail(at, "must be a boolean");
    } else if (key === "captureMaxEdge") {
      expectFiniteNumber(value, at, { integer: true, min: 320, max: 8192 });
    } else if (key === "jpegQuality") {
      expectFiniteNumber(value, at, { integer: true, min: 1, max: 100 });
    } else if (key === "axMaxDepth") {
      expectFiniteNumber(value, at, { integer: true, min: 1, max: 32 });
    } else if (key === "axMaxNodes") {
      expectFiniteNumber(value, at, { integer: true, min: 1, max: 10000 });
    } else if (key === "ocrFallbackBelow") {
      expectFiniteNumber(value, at, { integer: true, min: 0 });
    } else if (key === "userTakeover" || key === "escStop") {
      if (typeof value !== "boolean") fail(at, "must be a boolean");
    } else if (key === "userTakeoverPx") {
      expectFiniteNumber(value, at, { min: 0, max: 200 });
    }
  }
}

function validatePlanner(user, path, warnings) {
  expectObject(user, path);
  const allowed = new Set(Object.keys(DEFAULT_PLANNER));
  for (const key of Object.keys(user)) {
    const at = `${path}.${key}`;
    if (!allowed.has(key)) {
      warnings.push(`unknown config key "${at}" ignored`);
      continue;
    }
    const value = user[key];
    if (key === "mode") {
      if (!["sighted", "adaptive", "jev", "generative"].includes(value)) {
        fail(
          at,
          `must be "sighted", "adaptive", "jev" or "generative" (got ${JSON.stringify(value)})`,
        );
      }
    } else if (key === "responseFormat") {
      if (value !== "json_object" && value !== "none") {
        fail(
          at,
          `must be "json_object" or "none" (got ${JSON.stringify(value)})`,
        );
      }
    } else if (key === "ocrFallbackBelow") {
      expectFiniteNumber(value, at, { integer: true, min: 0, max: 200 });
    } else if (key === "baseUrl") {
      expectString(value, at);
      let parsed;
      try {
        parsed = new URL(value);
      } catch {
        fail(at, `is not a valid URL: ${value}`);
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        fail(at, "must use http or https");
      }
    } else if (key === "model") {
      expectString(value, at);
    } else if (key === "fallbackModels") {
      if (
        !Array.isArray(value) ||
        value.some((m) => typeof m !== "string" || !m.trim())
      ) {
        fail(at, "must be an array of non-empty strings");
      }
    } else if (key === "keyEnvs") {
      expectStringArray(value, at);
    } else if (key === "reasoningEffort") {
      if (
        value !== null &&
        !["none", "minimal", "low", "medium", "high"].includes(value)
      ) {
        fail(
          at,
          `must be null or one of none, minimal, low, medium, high (got ${JSON.stringify(value)})`,
        );
      }
    } else if (key === "maxTokens") {
      expectFiniteNumber(value, at, { integer: true, min: 256, max: 8192 });
    } else if (key === "timeoutMs") {
      expectFiniteNumber(value, at, { integer: true, min: 5000, max: 120000 });
    } else if (key === "captureMaxEdge") {
      expectFiniteNumber(value, at, { integer: true, min: 640, max: 1920 });
    } else if (key === "jpegQuality") {
      expectFiniteNumber(value, at, { integer: true, min: 40, max: 95 });
    } else if (key === "maxPromptElements") {
      expectFiniteNumber(value, at, { integer: true, min: 20, max: 150 });
    } else if (key === "maxRecentActions") {
      expectFiniteNumber(value, at, { integer: true, min: 0, max: 10 });
    } else if (key === "maxSequenceSteps") {
      expectFiniteNumber(value, at, { integer: true, min: 1, max: 32 });
    } else if (key === "maxSequenceDurationMs") {
      expectFiniteNumber(value, at, { integer: true, min: 200, max: 10000 });
    } else if (key === "adaptiveMinNonChromeElements") {
      expectFiniteNumber(value, at, { integer: true, min: 1, max: 30 });
    } else if (key === "maxAssistStreakOnRichAx") {
      expectFiniteNumber(value, at, { integer: true, min: 1, max: 20 });
    } else if (key === "maxFailuresBeforeAssist") {
      expectFiniteNumber(value, at, { integer: true, min: 1, max: 5 });
    }
  }
}

function validateStringHelper(user, path, warnings) {
  expectObject(user, path);
  const allowed = new Set(Object.keys(DEFAULT_STRING_HELPER));
  for (const key of Object.keys(user)) {
    const at = `${path}.${key}`;
    if (!allowed.has(key)) {
      warnings.push(`unknown config key "${at}" ignored`);
      continue;
    }
    const value = user[key];
    if (key === "enabled") {
      if (typeof value !== "boolean") fail(at, "must be a boolean");
    } else if (key === "baseUrl" || key === "model") {
      expectString(value, at);
      if (key === "baseUrl") {
        let parsed;
        try {
          parsed = new URL(value);
        } catch {
          fail(at, `is not a valid URL: ${value}`);
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          fail(at, "must use http or https");
        }
      }
    } else if (key === "fallbackModels" || key === "keyEnvs") {
      expectStringArray(value, at);
    } else if (key === "maxTokens") {
      expectFiniteNumber(value, at, { integer: true, min: 1 });
    } else if (key === "timeoutMs") {
      expectFiniteNumber(value, at, { integer: true, min: 1 });
    } else if (key === "temperature") {
      expectFiniteNumber(value, at, { min: 0, max: 2 });
    }
  }
}

function validateExecutor(user, path, warnings) {
  expectObject(user, path);
  const allowed = new Set(Object.keys(DEFAULT_EXECUTOR));
  for (const key of Object.keys(user)) {
    const at = `${path}.${key}`;
    if (!allowed.has(key)) {
      warnings.push(`unknown config key "${at}" ignored`);
      continue;
    }
    const value = user[key];
    if (
      key === "enabled" ||
      key === "auditTypedText" ||
      key === "dryRunSender"
    ) {
      if (typeof value !== "boolean") fail(at, "must be a boolean");
    } else if (key === "confirmationTtlMs") {
      expectFiniteNumber(value, at, { integer: true, min: 1 });
    } else if (key === "auditDir") {
      expectString(value, at);
    } else if (key === "refusalCodes") {
      expectStringArray(value, at);
      value.forEach((code, i) => {
        if (!REFUSAL_CODES.includes(code)) {
          fail(`${at}[${i}]`, `must be one of ${REFUSAL_CODES.join(", ")}`);
        }
      });
    }
  }
}

function validateLoop(user, path, warnings) {
  expectObject(user, path);
  const allowed = new Set(Object.keys(DEFAULT_LOOP));
  for (const key of Object.keys(user)) {
    const at = `${path}.${key}`;
    if (!allowed.has(key)) {
      warnings.push(`unknown config key "${at}" ignored`);
      continue;
    }
    if (key === "maxSteps") {
      expectFiniteNumber(user[key], at, { integer: true, min: 1, max: 1000 });
    } else if (key === "maxConsecutiveRefusals") {
      expectFiniteNumber(user[key], at, { integer: true, min: 1, max: 100 });
    } else if (key === "stepIntervalMs") {
      expectFiniteNumber(user[key], at, { integer: true, min: 0, max: 10000 });
    }
  }
}

function validateTools(user, path, warnings) {
  expectObject(user, path);
  const allowed = new Set(Object.keys(DEFAULT_TOOLS));
  for (const key of Object.keys(user)) {
    const at = `${path}.${key}`;
    if (!allowed.has(key)) {
      warnings.push(`unknown config key "${at}" ignored`);
      continue;
    }
    const runShell = user.runShell;
    expectObject(runShell, at);
    const shellAllowed = new Set(Object.keys(DEFAULT_TOOLS.runShell));
    for (const field of Object.keys(runShell)) {
      const fieldPath = `${at}.${field}`;
      if (!shellAllowed.has(field)) {
        warnings.push(`unknown config key "${fieldPath}" ignored`);
        continue;
      }
      if (field === "enabled") {
        if (typeof runShell[field] !== "boolean") {
          fail(fieldPath, "must be a boolean");
        }
      } else if (field === "timeoutMs") {
        expectFiniteNumber(runShell[field], fieldPath, {
          integer: true,
          min: 1000,
          max: 120000,
        });
      } else if (field === "maxOutputBytes") {
        expectFiniteNumber(runShell[field], fieldPath, {
          integer: true,
          min: 1024,
          max: 65536,
        });
      }
    }
  }
}

function validateVoiceSection(user, path, base, warnings) {
  expectObject(user, path);
  const allowed = new Set(Object.keys(base));
  for (const key of Object.keys(user)) {
    const at = `${path}.${key}`;
    if (!allowed.has(key)) {
      warnings.push(`unknown config key "${at}" ignored`);
      continue;
    }
    const value = user[key];
    if (key === "clientPath") {
      if (value !== null) expectString(value, at);
    } else if (key === "idleDisconnectMs") {
      expectFiniteNumber(value, at, { integer: true, min: 0, max: 600000 });
    } else if (key === "speakerMinDurationSec") {
      expectFiniteNumber(value, at, { min: 0.1, max: 10 });
    } else if (key === "mode") {
      if (!["pipeline", "local", "realtime", "speech-http"].includes(value)) {
        fail(
          at,
          `must be "pipeline", "local", "realtime" or "speech-http" (got ${JSON.stringify(value)})`,
        );
      }
    } else if (key === "acks") {
      if (value !== "minimal" && value !== "echo") {
        fail(at, `must be "minimal" or "echo" (got ${JSON.stringify(value)})`);
      }
    } else if (
      key === "startChime" ||
      key === "bargeIn" ||
      key === "bargeInOwnerOnly" ||
      key === "aec"
    ) {
      if (typeof value !== "boolean") {
        fail(at, "must be a boolean");
      }
    } else if (key === "brain") {
      expectObject(value, at);
      const brainAllowed = new Set(Object.keys(base.brain));
      for (const field of Object.keys(value)) {
        const fieldPath = `${at}.${field}`;
        if (!brainAllowed.has(field)) {
          warnings.push(`unknown config key "${fieldPath}" ignored`);
          continue;
        }
        const fieldValue = value[field];
        if (field === "baseUrl") {
          expectString(fieldValue, fieldPath);
          let parsed;
          try {
            parsed = new URL(fieldValue);
          } catch {
            fail(fieldPath, `is not a valid URL: ${fieldValue}`);
          }
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            fail(fieldPath, "must use http or https");
          }
        } else if (field === "model") {
          expectString(fieldValue, fieldPath);
        } else if (field === "fallbackModels") {
          if (
            !Array.isArray(fieldValue) ||
            fieldValue.some((m) => typeof m !== "string" || !m.trim())
          ) {
            fail(fieldPath, "must be an array of non-empty strings");
          }
        } else if (field === "keyEnvs") {
          expectStringArray(fieldValue, fieldPath);
        } else if (field === "maxTokens") {
          expectFiniteNumber(fieldValue, fieldPath, {
            integer: true,
            min: 32,
            max: 4096,
          });
        } else if (field === "timeoutMs") {
          expectFiniteNumber(fieldValue, fieldPath, {
            integer: true,
            min: 1000,
            max: 60000,
          });
        } else if (field === "reasoningEffort") {
          if (
            fieldValue !== null &&
            !["none", "minimal", "low", "medium", "high"].includes(fieldValue)
          ) {
            fail(
              fieldPath,
              `must be null or one of none, minimal, low, medium, high (got ${JSON.stringify(fieldValue)})`,
            );
          }
        }
      }
    } else if (key === "speechHttp") {
      expectObject(value, at);
      const shAllowed = new Set(Object.keys(base.speechHttp));
      for (const field of Object.keys(value)) {
        const fieldPath = `${at}.${field}`;
        if (!shAllowed.has(field)) {
          warnings.push(`unknown config key "${fieldPath}" ignored`);
          continue;
        }
        const fieldValue = value[field];
        if (field === "baseUrl") {
          expectString(fieldValue, fieldPath);
          let parsed;
          try {
            parsed = new URL(fieldValue);
          } catch {
            fail(fieldPath, `is not a valid URL: ${fieldValue}`);
          }
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            fail(fieldPath, "must use http or https");
          }
        } else if (field === "model") {
          expectString(fieldValue, fieldPath);
        } else if (field === "dailyBudgetUsd") {
          expectFiniteNumber(fieldValue, fieldPath, { min: 0.05, max: 50 });
        } else if (field === "maxTurnsPerMinute") {
          expectFiniteNumber(fieldValue, fieldPath, {
            integer: true,
            min: 1,
            max: 60,
          });
        } else if (field === "maxInputAudioSec") {
          expectFiniteNumber(fieldValue, fieldPath, { min: 2, max: 30 });
        } else if (field === "maxHistoryAudioSec") {
          expectFiniteNumber(fieldValue, fieldPath, { min: 0, max: 240 });
        } else if (field === "idleTimeoutMs") {
          expectFiniteNumber(fieldValue, fieldPath, {
            integer: true,
            min: 16000,
            max: 120000,
          });
        } else if (field === "maxRequestMs") {
          expectFiniteNumber(fieldValue, fieldPath, {
            integer: true,
            min: 20000,
            max: 180000,
          });
        } else if (field === "fallbackToPipeline") {
          if (typeof fieldValue !== "boolean") {
            fail(fieldPath, "must be a boolean");
          }
        } else if (field === "contextHints") {
          if (!Array.isArray(fieldValue)) {
            fail(fieldPath, "must be an array of strings");
          }
          if (fieldValue.length > 30) {
            fail(fieldPath, "must be an array of at most 30 strings");
          }
          fieldValue.forEach((hint, i) => {
            if (
              typeof hint !== "string" ||
              hint.length < 1 ||
              hint.length > 40 ||
              /[<>\x00-\x1f\x7f]/.test(hint)
            ) {
              fail(
                `${fieldPath}[${i}]`,
                "must be 1..40 chars without <, > or control characters",
              );
            }
          });
        }
      }
    } else if (key === "asr") {
      expectObject(value, at);
      const asrAllowed = new Set(Object.keys(base.asr));
      for (const field of Object.keys(value)) {
        const fieldPath = `${at}.${field}`;
        if (!asrAllowed.has(field)) {
          warnings.push(`unknown config key "${fieldPath}" ignored`);
          continue;
        }
        if (value[field] !== "parakeet" && value[field] !== "whisper") {
          fail(
            fieldPath,
            `must be "parakeet" or "whisper" (got ${JSON.stringify(value[field])})`,
          );
        }
      }
    } else if (key === "tts") {
      expectObject(value, at);
      const ttsAllowed = new Set(Object.keys(base.tts));
      for (const field of Object.keys(value)) {
        const fieldPath = `${at}.${field}`;
        if (!ttsAllowed.has(field)) {
          warnings.push(`unknown config key "${fieldPath}" ignored`);
          continue;
        }
        const fieldValue = value[field];
        if (field === "referenceId" || field === "model") {
          expectString(fieldValue, fieldPath);
        } else if (field === "fallbackModel") {
          if (fieldValue !== null) expectString(fieldValue, fieldPath);
        } else if (field === "dailyBudgetUsd") {
          expectFiniteNumber(fieldValue, fieldPath, { min: 0, max: 100 });
        } else if (field === "latency") {
          if (fieldValue !== "balanced" && fieldValue !== "low") {
            fail(
              fieldPath,
              `must be "balanced" or "low" (got ${JSON.stringify(fieldValue)})`,
            );
          }
        } else if (field === "speed") {
          expectFiniteNumber(fieldValue, fieldPath, { min: 0.5, max: 2.0 });
        }
      }
    } else if (key === "realtime") {
      expectObject(value, at);
      const rtAllowed = new Set(Object.keys(base.realtime));
      for (const field of Object.keys(value)) {
        const fieldPath = `${at}.${field}`;
        if (!rtAllowed.has(field)) {
          warnings.push(`unknown config key "${fieldPath}" ignored`);
          continue;
        }
        const fieldValue = value[field];
        if (field === "enabled" || field === "requireKeySpendLimit") {
          if (typeof fieldValue !== "boolean") {
            fail(fieldPath, "must be a boolean");
          }
        } else if (field === "maxSessionMinutes") {
          expectFiniteNumber(fieldValue, fieldPath, { min: 1, max: 120 });
        } else if (field === "dailyMaxSpendUsd") {
          expectFiniteNumber(fieldValue, fieldPath, { min: 0.5, max: 50 });
        } else if (field === "idleDisconnectMs") {
          expectFiniteNumber(fieldValue, fieldPath, {
            integer: true,
            min: 10000,
            max: 600000,
          });
        }
      }
    }
  }
}

function validateVoice(user, path, warnings) {
  validateVoiceSection(user, path, DEFAULT_VOICE, warnings);
}

function validateCapsule(user, path, warnings) {
  expectObject(user, path);
  const allowed = new Set(Object.keys(DEFAULT_CAPSULE));
  for (const key of Object.keys(user)) {
    const at = `${path}.${key}`;
    if (!allowed.has(key)) {
      warnings.push(`unknown config key "${at}" ignored`);
      continue;
    }
    const value = user[key];
    if (key === "enabled") {
      if (typeof value !== "boolean") fail(at, "must be a boolean");
    } else if (key === "pollMs") {
      expectFiniteNumber(value, at, { integer: true, min: 200, max: 10000 });
    } else if (key === "position") {
      if (value !== "top-center") {
        fail(at, `must be "top-center" (got ${JSON.stringify(value)})`);
      }
    } else if (key === "theme") {
      if (!["system", "light", "dark"].includes(value)) {
        fail(
          at,
          `must be "system", "light" or "dark" (got ${JSON.stringify(value)})`,
        );
      }
    } else if (key === "maxWidth") {
      expectFiniteNumber(value, at, { integer: true, min: 240, max: 900 });
    } else if (key === "bubbleTtlMs") {
      expectFiniteNumber(value, at, { integer: true, min: 1000, max: 60000 });
    }
  }
}

const OVERLAY_POSITIONS = new Set([
  "top-center",
  "top-right",
  "top-left",
  "bottom-center",
  "bottom-right",
  "bottom-left",
]);

function validateOverlay(user, path, warnings) {
  expectObject(user, path);
  const allowed = new Set(Object.keys(DEFAULT_OVERLAY));
  for (const key of Object.keys(user)) {
    const at = `${path}.${key}`;
    if (!allowed.has(key)) {
      warnings.push(`unknown config key "${at}" ignored`);
      continue;
    }
    const value = user[key];
    if (
      key === "enabled" ||
      key === "cursorTrails" ||
      key === "clickRipples" ||
      key === "keystrokeHud" ||
      key === "showGoal" ||
      key === "showModelTag" ||
      key === "privacyMask"
    ) {
      if (typeof value !== "boolean") fail(at, "must be a boolean");
    } else if (key === "position" || key === "keyHudPosition") {
      if (!OVERLAY_POSITIONS.has(value)) {
        fail(
          at,
          `must be one of ${[...OVERLAY_POSITIONS].join(", ")} (got ${JSON.stringify(value)})`,
        );
      }
    } else if (key === "durationMs") {
      expectFiniteNumber(value, at, { integer: true, min: 400, max: 10000 });
    } else if (key === "trailDurationMs") {
      expectFiniteNumber(value, at, { integer: true, min: 200, max: 5000 });
    }
  }
}

function validateConfirm(user, path, warnings) {
  expectObject(user, path);
  const allowed = new Set(Object.keys(DEFAULT_CONFIRM));
  for (const key of Object.keys(user)) {
    const at = `${path}.${key}`;
    if (!allowed.has(key)) {
      warnings.push(`unknown config key "${at}" ignored`);
      continue;
    }
    if (key === "stateDir") {
      expectString(user[key], at);
    }
  }
}

function validateLoopbackHost(value, path) {
  expectString(value, path);
  if (!LOOPBACK_HOSTS.includes(value)) {
    fail(
      path,
      `must be a loopback host (${LOOPBACK_HOSTS.join(" or ")}), got ${JSON.stringify(value)}`,
    );
  }
}

function validateDaemon(user, path, warnings) {
  expectObject(user, path);
  const allowed = new Set(Object.keys(DEFAULT_DAEMON));
  for (const key of Object.keys(user)) {
    const at = `${path}.${key}`;
    if (!allowed.has(key)) {
      warnings.push(`unknown config key "${at}" ignored`);
      continue;
    }
    const value = user[key];
    if (key === "enabled") {
      if (typeof value !== "boolean") fail(at, "must be a boolean");
    } else if (key === "host") {
      validateLoopbackHost(value, at);
    } else if (key === "port") {
      expectFiniteNumber(value, at, { integer: true, min: 0, max: 65535 });
    } else if (key === "tokenFile") {
      if (value !== null && (typeof value !== "string" || !value.trim())) {
        fail(at, "must be null or a non-empty string");
      }
    }
  }
}

function validateGame(user, path, warnings) {
  expectObject(user, path);
  const allowed = new Set(Object.keys(DEFAULT_GAME));
  for (const key of Object.keys(user)) {
    const at = `${path}.${key}`;
    if (!allowed.has(key)) {
      warnings.push(`unknown config key "${at}" ignored`);
      continue;
    }
    const value = user[key];
    if (key === "enabled") {
      if (typeof value !== "boolean") fail(at, "must be a boolean");
    } else if (key === "streamFps") {
      expectFiniteNumber(value, at, { integer: true, min: 1, max: 30 });
    } else if (key === "keyWatchdogMs") {
      expectFiniteNumber(value, at, { integer: true, min: 0, max: 60000 });
    } else if (key === "maxConcurrentSkills") {
      expectFiniteNumber(value, at, { integer: true, min: 1, max: 16 });
    }
  }
}

function validateEvents(user, path, warnings) {
  expectObject(user, path);
  const allowed = new Set(Object.keys(DEFAULT_EVENTS));
  for (const key of Object.keys(user)) {
    const at = `${path}.${key}`;
    if (!allowed.has(key)) {
      warnings.push(`unknown config key "${at}" ignored`);
      continue;
    }
    expectFiniteNumber(user[key], at, { integer: true, min: 1 });
  }
}

function pickKnown(base, user) {
  if (Array.isArray(base)) return Array.isArray(user) ? [...user] : [...base];
  if (isPlainObject(base) && isPlainObject(user)) {
    const out = { ...base };
    for (const key of Object.keys(user)) {
      if (!(key in base)) continue;
      out[key] = pickKnown(base[key], user[key]);
    }
    return out;
  }
  return user === undefined ? base : user;
}

function validateSection(name, user, base, path, warnings, validators) {
  const validator = validators[name];
  validator(user, path, warnings);
  if (name === "providers") {
    const allowed = [
      "id",
      "baseUrl",
      "model",
      "keyEnv",
      "keyEnvs",
      "timeoutMs",
    ];
    return user.map((provider) => {
      const clean = {};
      for (const key of allowed) {
        if (provider[key] !== undefined) {
          clean[key] =
            key === "keyEnvs" ? [...provider.keyEnvs] : provider[key];
        }
      }
      // keyEnv stays the first name of keyEnvs for compatibility and status.
      if (Array.isArray(clean.keyEnvs) && clean.keyEnvs.length) {
        clean.keyEnv = clean.keyEnvs[0];
      }
      return clean;
    });
  }
  return pickKnown(base, user);
}

/** Validate a parsed config object against the defaults. Unknown keys warn;
 *  type, range or shape errors throw naming the key path. */
export function validateConfig(input, { base = defaultConfig() } = {}) {
  expectObject(input, "root");
  if (isPlainObject(input) && "games" in input) {
    input = { ...input };
    delete input.games;
  }
  const warnings = [];
  const config = {
    ...base,
    thresholds: { ...base.thresholds },
    safety: {
      ...base.safety,
      forbiddenLabelWords: [...base.safety.forbiddenLabelWords],
      forbiddenTextPatterns: [...base.safety.forbiddenTextPatterns],
      criticalTextPatterns: [...(base.safety.criticalTextPatterns ?? [])],
    },
    caps: { ...base.caps },
    providers: base.providers.map(cloneProvider),
    timeouts: { ...base.timeouts },
    ocr: { ...base.ocr, languages: [...base.ocr.languages] },
    harness: { stageDefaults: { ...base.harness.stageDefaults } },
    assets: { ...base.assets },
    executor: {
      ...base.executor,
      refusalCodes: [...base.executor.refusalCodes],
    },
    loop: { ...base.loop },
    tools: { runShell: { ...base.tools.runShell } },
    stringHelper: {
      ...base.stringHelper,
      fallbackModels: [...base.stringHelper.fallbackModels],
      keyEnvs: [...base.stringHelper.keyEnvs],
    },
    planner: {
      ...base.planner,
      fallbackModels: [...base.planner.fallbackModels],
      keyEnvs: [...base.planner.keyEnvs],
    },
    voice: {
      ...base.voice,
      brain: {
        ...base.voice.brain,
        fallbackModels: [...base.voice.brain.fallbackModels],
        keyEnvs: [...base.voice.brain.keyEnvs],
      },
      speechHttp: {
        ...base.voice.speechHttp,
        contextHints: [...base.voice.speechHttp.contextHints],
      },
      asr: { ...base.voice.asr },
      tts: { ...base.voice.tts },
      realtime: { ...base.voice.realtime },
    },
    confirm: { ...base.confirm },
    live: { ...base.live },
    capsule: { ...base.capsule },
    overlay: { ...base.overlay },
    daemon: { ...base.daemon },
    events: { ...base.events },
    game: { ...base.game },
  };
  const validators = {
    thresholds: validateThresholds,
    safety: validateSafety,
    caps: validateCaps,
    providers: validateProviders,
    timeouts: validateTimeouts,
    ocr: validateOcr,
    harness: validateHarness,
    assets: validateAssets,
    executor: validateExecutor,
    loop: validateLoop,
    tools: validateTools,
    stringHelper: validateStringHelper,
    planner: validatePlanner,
    voice: validateVoice,
    confirm: validateConfirm,
    live: validateLive,
    capsule: validateCapsule,
    overlay: validateOverlay,
    daemon: validateDaemon,
    events: validateEvents,
    game: validateGame,
  };
  for (const key of Object.keys(input)) {
    if (!(key in validators)) {
      if (key === "provider") {
        const value = input.provider;
        if (value !== null && (typeof value !== "string" || !value.trim())) {
          fail("provider", "must be null or a provider id");
        }
        config.provider = value;
      } else if (key === "textQuestion") {
        if (typeof input.textQuestion !== "boolean") {
          fail("textQuestion", "must be a boolean");
        }
        config.textQuestion = input.textQuestion;
      } else if (key === "holdQuestion") {
        if (typeof input.holdQuestion !== "boolean") {
          fail("holdQuestion", "must be a boolean");
        }
        config.holdQuestion = input.holdQuestion;
      } else {
        warnings.push(`unknown config key "${key}" ignored`);
      }
      continue;
    }
    config[key] = validateSection(
      key,
      input[key],
      config[key],
      key,
      warnings,
      validators,
    );
  }
  if (
    config.voice.tts.fallbackModel !== null &&
    config.voice.tts.fallbackModel === config.voice.tts.model
  ) {
    fail("voice.tts.fallbackModel", "must differ from voice.tts.model");
  }
  if (
    config.voice.speechHttp.maxRequestMs < config.voice.speechHttp.idleTimeoutMs
  ) {
    fail(
      "voice.speechHttp.maxRequestMs",
      "must be >= voice.speechHttp.idleTimeoutMs",
    );
  }
  if (config.provider !== null) {
    if (!config.providers.some((p) => p.id === config.provider)) {
      fail(
        "provider",
        `names ${JSON.stringify(config.provider)}, not one of ${config.providers.map((p) => p.id).join(", ")}`,
      );
    }
  }
  return { config, warnings };
}

function parseNumberEnv(env, name, { integer, min, max }) {
  const raw = String(env?.[name] ?? "").trim();
  if (!raw) return undefined;
  const value = Number(raw);
  if (!raw || !Number.isFinite(value)) {
    fail(`env.${name}`, `must be a finite number (got ${JSON.stringify(raw)})`);
  }
  if (integer && !Number.isInteger(value))
    fail(`env.${name}`, "must be an integer");
  if (min !== undefined && value < min)
    fail(`env.${name}`, `must be >= ${min}`);
  if (max !== undefined && value > max)
    fail(`env.${name}`, `must be <= ${max}`);
  return value;
}

/** Apply JEV_CONTROLLER_* env overrides over an already-validated config. */
export function applyEnvOverrides(config, { env = process.env } = {}) {
  const out = {
    ...config,
    thresholds: { ...config.thresholds },
    timeouts: { ...config.timeouts },
    ocr: { ...config.ocr, languages: [...config.ocr.languages] },
    providers: config.providers.map(cloneProvider),
    loop: { ...config.loop },
    tools: { runShell: { ...config.tools.runShell } },
    stringHelper: {
      ...config.stringHelper,
      fallbackModels: [...config.stringHelper.fallbackModels],
      keyEnvs: [...config.stringHelper.keyEnvs],
    },
    planner: {
      ...config.planner,
      fallbackModels: [...config.planner.fallbackModels],
      keyEnvs: [...config.planner.keyEnvs],
    },
    voice: {
      ...config.voice,
      brain: {
        ...config.voice.brain,
        fallbackModels: [...config.voice.brain.fallbackModels],
        keyEnvs: [...config.voice.brain.keyEnvs],
      },
      speechHttp: {
        ...config.voice.speechHttp,
        contextHints: [...config.voice.speechHttp.contextHints],
      },
      asr: { ...config.voice.asr },
      tts: { ...config.voice.tts },
      realtime: { ...config.voice.realtime },
    },
    confirm: { ...config.confirm },
    live: { ...config.live },
    capsule: { ...(config.capsule ?? DEFAULT_CAPSULE) },
    overlay: { ...(config.overlay ?? DEFAULT_OVERLAY) },
    daemon: { ...config.daemon },
    events: { ...config.events },
  };
  const numeric = [
    ["JEV_CONTROLLER_STOP_AT", "thresholds", "stopAt", { min: 0, max: 1 }],
    [
      "JEV_CONTROLLER_REPERCEIVE_AT",
      "thresholds",
      "rePerceiveAt",
      { min: 0, max: 1 },
    ],
    [
      "JEV_CONTROLLER_CONFIRM_BELOW",
      "thresholds",
      "confirmBelow",
      { min: 0, max: 1 },
    ],
    [
      "JEV_CONTROLLER_ESCALATE_SAFE_BELOW",
      "thresholds",
      "escalateSafeBelow",
      { min: 0, max: 1 },
    ],
    [
      "JEV_CONTROLLER_MIN_ACTION_PROB",
      "thresholds",
      "minActionProb",
      { min: 0, max: 1 },
    ],
    [
      "JEV_CONTROLLER_DISAGREEMENT_LIMIT",
      "thresholds",
      "disagreementLimit",
      { integer: true, min: 1 },
    ],
    [
      "JEV_CONTROLLER_REPERCEIVE_LIMIT",
      "thresholds",
      "rePerceiveLimit",
      { integer: true, min: 1 },
    ],
    [
      "JEV_CONTROLLER_INTERACTIVE_TIMEOUT_MS",
      "timeouts",
      "interactiveMs",
      { min: 1 },
    ],
    ["JEV_CONTROLLER_SHADOW_TIMEOUT_MS", "timeouts", "shadowMs", { min: 1 }],
    [
      "JEV_CONTROLLER_LOOP_MAX_STEPS",
      "loop",
      "maxSteps",
      { integer: true, min: 1, max: 1000 },
    ],
    [
      "JEV_CONTROLLER_DAEMON_PORT",
      "daemon",
      "port",
      { integer: true, min: 0, max: 65535 },
    ],
    ["JEV_CONTROLLER_EVENTS_RING", "events", "ring", { integer: true, min: 1 }],
    [
      "JEV_CONTROLLER_EVENTS_MAX_BYTES",
      "events",
      "maxBytes",
      { integer: true, min: 1 },
    ],
    [
      "JEV_CONTROLLER_EVENTS_CLIENT_QUEUE",
      "events",
      "clientQueue",
      { integer: true, min: 1 },
    ],
    [
      "JEV_CONTROLLER_EVENTS_HEARTBEAT_MS",
      "events",
      "heartbeatMs",
      { integer: true, min: 1 },
    ],
  ];
  for (const [name, section, field, bounds] of numeric) {
    const parsed = parseNumberEnv(env, name, bounds);
    if (parsed !== undefined) out[section][field] = parsed;
  }
  const provider = String(env?.JEV_CONTROLLER_PROVIDER ?? "").trim();
  if (provider) {
    if (!out.providers.some((p) => p.id === provider)) {
      fail(
        "env.JEV_CONTROLLER_PROVIDER",
        `names ${JSON.stringify(provider)}, not one of ${out.providers.map((p) => p.id).join(", ")}`,
      );
    }
    out.provider = provider;
  }
  const ocrMode = String(env?.JEV_CONTROLLER_OCR_MODE ?? "").trim();
  if (ocrMode) {
    if (ocrMode !== "accurate" && ocrMode !== "fast") {
      fail(
        `env.JEV_CONTROLLER_OCR_MODE`,
        `must be "accurate" or "fast" (got ${JSON.stringify(ocrMode)})`,
      );
    }
    out.ocr.mode = ocrMode;
  }
  const ocrLanguages = String(env?.JEV_CONTROLLER_OCR_LANGUAGES ?? "").trim();
  if (ocrLanguages) {
    const list = ocrLanguages
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!list.length) fail("env.JEV_CONTROLLER_OCR_LANGUAGES", "list is empty");
    out.ocr.languages = list;
  }
  const ocrPersistent = String(env?.JEV_CONTROLLER_OCR_PERSISTENT ?? "")
    .trim()
    .toLowerCase();
  if (ocrPersistent) {
    if (ocrPersistent === "1" || ocrPersistent === "true") {
      out.ocr.persistent = true;
    } else if (ocrPersistent === "0" || ocrPersistent === "false") {
      out.ocr.persistent = false;
    } else {
      fail(
        "env.JEV_CONTROLLER_OCR_PERSISTENT",
        `must be true or false (got ${JSON.stringify(ocrPersistent)})`,
      );
    }
  }
  const liveEnabled = String(env?.JEV_CONTROLLER_LIVE_ENABLED ?? "")
    .trim()
    .toLowerCase();
  if (liveEnabled) {
    if (liveEnabled === "1" || liveEnabled === "true") out.live.enabled = true;
    else if (liveEnabled === "0" || liveEnabled === "false")
      out.live.enabled = false;
    else
      fail(
        "env.JEV_CONTROLLER_LIVE_ENABLED",
        `must be true or false (got ${JSON.stringify(liveEnabled)})`,
      );
  }
  const daemonEnabled = String(env?.JEV_CONTROLLER_DAEMON_ENABLED ?? "")
    .trim()
    .toLowerCase();
  if (daemonEnabled) {
    if (daemonEnabled === "1" || daemonEnabled === "true")
      out.daemon.enabled = true;
    else if (daemonEnabled === "0" || daemonEnabled === "false")
      out.daemon.enabled = false;
    else
      fail(
        "env.JEV_CONTROLLER_DAEMON_ENABLED",
        `must be true or false (got ${JSON.stringify(daemonEnabled)})`,
      );
  }
  const daemonHost = String(env?.JEV_CONTROLLER_DAEMON_HOST ?? "").trim();
  if (daemonHost) {
    validateLoopbackHost(daemonHost, "env.JEV_CONTROLLER_DAEMON_HOST");
    out.daemon.host = daemonHost;
  }
  const daemonTokenFile = String(
    env?.JEV_CONTROLLER_DAEMON_TOKEN_FILE ?? "",
  ).trim();
  if (daemonTokenFile) out.daemon.tokenFile = daemonTokenFile;
  return out;
}

/**
 * Load the effective config: defaults, then the JSON file (explicit path,
 * JEV_CONTROLLER_CONFIG, or <braid home>/controller/config.json when present),
 * then env overrides. Returns { config, warnings, path, exists }.
 */
export function loadConfig({ env = process.env, configPath } = {}) {
  const explicit =
    Boolean(configPath) ||
    Boolean(String(env?.JEV_CONTROLLER_CONFIG ?? "").trim());
  const path = resolveConfigPath({ env, configPath });
  let user = {};
  let exists = false;
  if (path && existsSync(path)) {
    exists = true;
    let text;
    try {
      text = readFileSync(path, "utf8");
    } catch (err) {
      throw new Error(`config: cannot read ${path}: ${err?.message ?? err}`);
    }
    try {
      user = JSON.parse(text);
    } catch (err) {
      throw new Error(`config: ${path} is not valid JSON: ${err.message}`);
    }
  } else if (explicit) {
    throw new Error(`config: file not found: ${path}`);
  }
  const validated = validateConfig(user);
  const config = applyEnvOverrides(validated.config, { env });
  // Revalidate the provider pin after env overrides too (already checked).
  return { config, warnings: validated.warnings, path, exists };
}

/** Resolve the configured audit directory against the braid home when it is
 *  relative; null when no absolute braid home can be derived. */
export function resolveAuditDir(config, { env = process.env } = {}) {
  const raw = String(config?.executor?.auditDir ?? DEFAULT_EXECUTOR.auditDir);
  if (isAbsolute(raw)) return raw;
  const root = braidRoot({ env });
  return root === null ? null : join(root, raw);
}

/** Resolve the confirmation mailbox state directory against the braid home
 *  when it is relative; null when no absolute braid home can be derived. */
export function resolveConfirmStateDir(config, { env = process.env } = {}) {
  const raw = String(config?.confirm?.stateDir ?? DEFAULT_CONFIRM.stateDir);
  if (isAbsolute(raw)) return raw;
  const root = braidRoot({ env });
  return root === null ? null : join(root, raw);
}

/** Compile the safety word list and text patterns into the two regexes the
 *  controller and mock executor test. Words match whole words in Latin or
 *  Cyrillic, case-insensitive. */
export function compileSafety(safety = {}) {
  const words = Array.isArray(safety.forbiddenLabelWords)
    ? safety.forbiddenLabelWords
    : DEFAULT_SAFETY_WORDS;
  const patterns = Array.isArray(safety.forbiddenTextPatterns)
    ? safety.forbiddenTextPatterns
    : DEFAULT_SAFETY_TEXT_PATTERNS;
  const wordsAlt = words
    .map((w) => String(w).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const wordPattern = wordsAlt
    ? new RegExp(`(?<![\\p{L}\\p{N}_])(?:${wordsAlt})(?![\\p{L}\\p{N}_])`, "iu")
    : /(?!)/u;
  const textPattern = patterns.length
    ? new RegExp(patterns.map((p) => `(?:${p})`).join("|"), "iu")
    : /(?!)/u;
  return {
    forbiddenLabelPattern: wordPattern,
    forbiddenTextPattern: textPattern,
    criticalTextPattern: compileCriticalPatterns(safety.criticalTextPatterns),
    ...(safety.mode === "yolo" || safety.mode === "strict"
      ? { mode: safety.mode }
      : {}),
  };
}
