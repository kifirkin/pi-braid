// Pure validation, preview formatting and hard-floor safety checks for the
// launch_binary intent. Execution lives in launch-adapter.mjs and always
// passes an argv array to spawn with shell: false.

const MAX_BINARY_CHARS = 512;
const MAX_ARGS = 32;
const MAX_ARG_CHARS = 1000;
const MAX_TOTAL_CHARS = 4096;
const MAX_CWD_CHARS = 1024;

const SHELL_NAMES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "csh",
  "tcsh",
]);

const FORBIDDEN_NAMES = new Set([
  "sudo",
  "su",
  "doas",
  "dd",
  "diskutil",
  "mkfs",
  "mkfs.ext4",
  "shutdown",
  "reboot",
  "halt",
  "launchctl",
]);

const FALLBACK_TEXT_PATTERNS = ["rm\\s+-rf", "sudo\\s", "password\\s*[:=]"];

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasControlChar(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function cleanText(value, maxChars) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxChars) return null;
  if (hasControlChar(value)) return null;
  return trimmed;
}

export function validateLaunchBinaryParams(raw) {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      reason: "invalid_launch_params",
      detail: "launch_binary params must be an object",
    };
  }
  const binary = cleanText(raw.binary, MAX_BINARY_CHARS);
  if (binary === null) {
    return {
      ok: false,
      reason: "invalid_launch_binary",
      detail: `binary must be a trimmed string of 1..${MAX_BINARY_CHARS} chars without control characters`,
    };
  }
  const rawArgs = raw.args === undefined || raw.args === null ? [] : raw.args;
  if (!Array.isArray(rawArgs) || rawArgs.length > MAX_ARGS) {
    return {
      ok: false,
      reason: "invalid_launch_args",
      detail: `args must be an array of at most ${MAX_ARGS} strings`,
    };
  }
  const args = [];
  let totalChars = binary.length;
  for (const arg of rawArgs) {
    if (
      typeof arg !== "string" ||
      arg.length > MAX_ARG_CHARS ||
      hasControlChar(arg)
    ) {
      return {
        ok: false,
        reason: "invalid_launch_args",
        detail: `each arg must be a string of 0..${MAX_ARG_CHARS} chars without control characters`,
      };
    }
    totalChars += arg.length;
    args.push(arg);
  }
  if (totalChars > MAX_TOTAL_CHARS) {
    return {
      ok: false,
      reason: "invalid_launch_args",
      detail: `combined binary and args length must be <= ${MAX_TOTAL_CHARS}`,
    };
  }
  let cwd = null;
  if (raw.cwd !== undefined && raw.cwd !== null) {
    cwd = cleanText(raw.cwd, MAX_CWD_CHARS);
    if (cwd === null) {
      return {
        ok: false,
        reason: "invalid_launch_cwd",
        detail: `cwd must be a non-empty string of <= ${MAX_CWD_CHARS} chars without control characters`,
      };
    }
  }
  return { ok: true, value: { binary, args, cwd } };
}

function quotePreviewToken(value) {
  return `'${String(value).replace(/'/g, `'"'"'`)}'`;
}

export function formatLaunchPreview(binary, args = []) {
  const list = Array.isArray(args) ? args : [];
  return [binary, ...list].map(quotePreviewToken).join(" ");
}

function patternFrom(value, fallbackList) {
  if (value instanceof RegExp) return value;
  if (Array.isArray(value)) {
    if (value.length === 0) return /(?!)/u;
    return new RegExp(value.map((p) => `(?:${p})`).join("|"), "iu");
  }
  return new RegExp(fallbackList.map((p) => `(?:${p})`).join("|"), "iu");
}

function regexMatches(pattern, text) {
  pattern.lastIndex = 0;
  return pattern.test(text);
}

/**
 * Shared launch_binary hard floor used by BOTH executor and createLiveSender.
 * Shells and privilege/disk tools are refused even after confirmation; all
 * other argv is checked with the same run_shell text and label patterns on the
 * joined argv representation so argv splitting cannot bypass run_shell rules.
 */
export function checkLaunchBinarySafety({
  binary,
  args = [],
  safety = null,
} = {}) {
  const base = String(binary ?? "")
    .split(/[\\/]/)
    .pop()
    .toLowerCase();
  if (SHELL_NAMES.has(base)) {
    return {
      ok: false,
      reason: "launch_shell_refused",
      safetyViolation: true,
      detail: `shell ${base} must be launched via run_shell`,
    };
  }
  if (FORBIDDEN_NAMES.has(base) || base.startsWith("mkfs.")) {
    return {
      ok: false,
      reason: "launch_forbidden_binary",
      safetyViolation: true,
      detail: `binary ${base} is blocked by the launch hard floor`,
    };
  }
  const source = isPlainObject(safety) ? safety : {};
  const textPattern = patternFrom(
    source.forbiddenTextPattern ?? source.forbiddenTextPatterns,
    FALLBACK_TEXT_PATTERNS,
  );
  const labelPattern = patternFrom(
    source.forbiddenLabelPattern ?? source.forbiddenLabelWords,
    [],
  );
  const canonical = [String(binary ?? ""), ...args.map(String)].join(" ");
  if (
    regexMatches(textPattern, canonical) ||
    regexMatches(labelPattern, canonical)
  ) {
    return {
      ok: false,
      reason: "safety_floor_forbidden_text",
      safetyViolation: true,
      detail: "launch command matches forbidden safety pattern",
    };
  }
  return { ok: true };
}
