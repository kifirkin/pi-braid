// Runtime configuration for the voice child: $VOICE_DIR/config.json mapped
// onto the existing FISH_VOICE_* environment names. Precedence per key is the
// environment variable, then the file, then the module default. A missing file
// is normal. Validation is per key: an unparseable file (malformed JSON or not
// an object) is reported and ignored whole, while an unknown key or an invalid
// value is reported and only that key falls back to the next source, so a typo
// in one key never discards a valid key beside it. An invalid environment value
// is reported (with source "env") and that key takes the file or default value.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_COSINE_THRESHOLD,
  DEFAULT_MARGIN_THRESHOLD,
} from "./speaker-id.mjs";

export const CONFIG_DEFAULTS = Object.freeze({
  addressee: "off",
  addresseeArm: "jev",
  calibration: false,
  addresseeCues: Object.freeze([]),
  language: "auto",
  speakerCosineThreshold: DEFAULT_COSINE_THRESHOLD,
  speakerMarginThreshold: DEFAULT_MARGIN_THRESHOLD,
});

export const CONFIG_ENV_NAMES = Object.freeze({
  addressee: "FISH_VOICE_ADDRESSEE",
  addresseeArm: "FISH_VOICE_ADDRESSEE_ARM",
  calibration: "FISH_VOICE_CALIBRATION",
  addresseeCues: "FISH_VOICE_ADDRESSEE_CUES",
  language: "FISH_VOICE_LANGUAGE",
  speakerCosineThreshold: "FISH_VOICE_SPK_THRESHOLD",
  speakerMarginThreshold: "FISH_VOICE_SPK_MARGIN",
});

const CONFIG_KEYS = Object.keys(CONFIG_DEFAULTS);
const ADDRESSEE_MODES = new Set(["off", "shadow", "on"]);
const ADDRESSEE_ARMS = new Set(["jev", "rule"]);
// An ISO 639 code (ru, en, ru-RU) or auto, the Fish language value.
export const LANGUAGE_PATTERN = /^(?:auto|[a-z]{2,3}(?:-[a-z0-9]{2,4})?)$/;

function validCosineThreshold(value) {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value > 0 &&
    value <= 1
  );
}

function validMarginThreshold(value) {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value > 0 &&
    value <= 2
  );
}

// addresseeCues is a list; the mapped environment carries it comma-separated.
function fromEnv(key, raw) {
  if (key === "calibration") return raw === "1";
  if (key === "language") return String(raw).trim().toLowerCase();
  if (key === "addressee" || key === "addresseeArm") {
    return String(raw).trim().toLowerCase();
  }
  if (key === "speakerCosineThreshold" || key === "speakerMarginThreshold") {
    return Number(String(raw).trim());
  }
  if (key === "addresseeCues") {
    return String(raw)
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
  }
  return raw;
}

/** Whether a canonical value for one key is acceptable from the environment. */
function validEnvValue(key, value) {
  if (key === "addressee") return ADDRESSEE_MODES.has(value);
  if (key === "addresseeArm") return ADDRESSEE_ARMS.has(value);
  if (key === "language") return LANGUAGE_PATTERN.test(value);
  if (key === "speakerCosineThreshold") return validCosineThreshold(value);
  if (key === "speakerMarginThreshold") return validMarginThreshold(value);
  return true;
}

function toEnv(key, value) {
  if (key === "calibration") return value ? "1" : "0";
  if (key === "addresseeCues") return (value ?? []).join(",");
  if (key === "speakerCosineThreshold" || key === "speakerMarginThreshold") {
    return String(value);
  }
  return value;
}

/** The normalized value for one file key, or null when the raw value is invalid. */
function fileValue(key, raw) {
  if (key === "addressee") {
    return typeof raw === "string" && ADDRESSEE_MODES.has(raw) ? raw : null;
  }
  if (key === "addresseeArm") {
    return typeof raw === "string" && ADDRESSEE_ARMS.has(raw) ? raw : null;
  }
  if (key === "calibration") {
    return typeof raw === "boolean" ? raw : null;
  }
  if (key === "addresseeCues") {
    if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string"))
      return null;
    return raw.map((item) => item.trim().toLowerCase()).filter(Boolean);
  }
  if (key === "language") {
    const language = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    return LANGUAGE_PATTERN.test(language) ? language : null;
  }
  if (key === "speakerCosineThreshold") {
    return validCosineThreshold(raw) ? raw : null;
  }
  if (key === "speakerMarginThreshold") {
    return validMarginThreshold(raw) ? raw : null;
  }
  return null;
}

/** Valid keys of a parsed file; an unknown key or an invalid value is reported and left out. */
function validateFile(raw) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { invalid: [{ reason: "not_an_object" }], values: {} };
  }
  const invalid = [];
  for (const key of Object.keys(raw)) {
    if (!CONFIG_KEYS.includes(key))
      invalid.push({ reason: "unknown_key", key });
  }
  const values = {};
  for (const key of CONFIG_KEYS) {
    if (!Object.hasOwn(raw, key)) continue;
    const value = fileValue(key, raw[key]);
    if (value === null) invalid.push({ reason: "invalid_value", key });
    else values[key] = value;
  }
  return { invalid, values };
}

/**
 * Resolve the runtime config for a voice directory. Returns the effective
 * values, the per-key source (env, file or default), the mapped environment
 * object to pass on to loadAddresseeConfig, and any invalid-file problems.
 * @param {{ dir: string, env?: Record<string, string|undefined>, readFileSync?: typeof readFileSync }} options
 */
export function loadVoiceConfig({
  dir,
  env = process.env,
  readFileSync: read = readFileSync,
} = {}) {
  const path = join(dir, "config.json");
  let present = false;
  let fileValues = {};
  const invalid = [];
  try {
    const text = read(path, "utf8");
    present = true;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      invalid.push({ reason: "malformed_json" });
    }
    if (parsed !== undefined) {
      const checked = validateFile(parsed);
      for (const problem of checked.invalid) invalid.push(problem);
      fileValues = checked.values;
    }
  } catch (err) {
    if (err?.code !== "ENOENT") invalid.push({ reason: "unreadable" });
  }

  const mapped = { ...env };
  const values = {};
  const sources = {};
  for (const key of CONFIG_KEYS) {
    const envName = CONFIG_ENV_NAMES[key];
    if (env[envName] !== undefined) {
      const parsed = fromEnv(key, env[envName]);
      if (validEnvValue(key, parsed)) {
        values[key] = parsed;
        mapped[envName] = env[envName];
        sources[key] = "env";
        continue;
      }
      invalid.push({ reason: "invalid_value", key, source: "env" });
    }
    if (Object.hasOwn(fileValues, key)) {
      values[key] = fileValues[key];
      mapped[envName] = toEnv(key, fileValues[key]);
      sources[key] = "file";
      continue;
    }
    values[key] = CONFIG_DEFAULTS[key];
    mapped[envName] = toEnv(key, CONFIG_DEFAULTS[key]);
    sources[key] = "default";
  }
  return { path, present, invalid, values, sources, env: mapped };
}
