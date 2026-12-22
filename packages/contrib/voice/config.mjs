// Runtime configuration for the voice child: $VOICE_DIR/config.json mapped
// onto the existing FISH_VOICE_* environment names. Precedence per key is the
// environment variable, then the file, then the module default. A missing file
// is normal; a malformed file or an unknown key is reported and ignored whole.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const CONFIG_DEFAULTS = Object.freeze({
  addressee: "off",
  addresseeArm: "jev",
  calibration: false,
});

export const CONFIG_ENV_NAMES = Object.freeze({
  addressee: "FISH_VOICE_ADDRESSEE",
  addresseeArm: "FISH_VOICE_ADDRESSEE_ARM",
  calibration: "FISH_VOICE_CALIBRATION",
});

const CONFIG_KEYS = Object.keys(CONFIG_DEFAULTS);
const ADDRESSEE_MODES = new Set(["off", "shadow", "on"]);
const ADDRESSEE_ARMS = new Set(["jev", "rule"]);

function validateFile(raw) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { invalid: [{ reason: "not_an_object" }], values: null };
  }
  const invalid = [];
  for (const key of Object.keys(raw)) {
    if (!CONFIG_KEYS.includes(key))
      invalid.push({ reason: "unknown_key", key });
  }
  const values = {};
  if (Object.hasOwn(raw, "addressee")) {
    if (
      typeof raw.addressee === "string" &&
      ADDRESSEE_MODES.has(raw.addressee)
    ) {
      values.addressee = raw.addressee;
    } else {
      invalid.push({ reason: "invalid_value", key: "addressee" });
    }
  }
  if (Object.hasOwn(raw, "addresseeArm")) {
    if (
      typeof raw.addresseeArm === "string" &&
      ADDRESSEE_ARMS.has(raw.addresseeArm)
    ) {
      values.addresseeArm = raw.addresseeArm;
    } else {
      invalid.push({ reason: "invalid_value", key: "addresseeArm" });
    }
  }
  if (Object.hasOwn(raw, "calibration")) {
    if (typeof raw.calibration === "boolean") {
      values.calibration = raw.calibration;
    } else {
      invalid.push({ reason: "invalid_value", key: "calibration" });
    }
  }
  return invalid.length ? { invalid, values: null } : { invalid: [], values };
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
      if (checked.values) fileValues = checked.values;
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
      values[key] = key === "calibration" ? env[envName] === "1" : env[envName];
      mapped[envName] = env[envName];
      sources[key] = "env";
      continue;
    }
    if (Object.hasOwn(fileValues, key)) {
      values[key] = fileValues[key];
      mapped[envName] =
        key === "calibration"
          ? fileValues.calibration
            ? "1"
            : "0"
          : fileValues[key];
      sources[key] = "file";
      continue;
    }
    values[key] = CONFIG_DEFAULTS[key];
    mapped[envName] =
      key === "calibration"
        ? CONFIG_DEFAULTS.calibration
          ? "1"
          : "0"
        : CONFIG_DEFAULTS[key];
    sources[key] = "default";
  }
  return { path, present, invalid, values, sources, env: mapped };
}
