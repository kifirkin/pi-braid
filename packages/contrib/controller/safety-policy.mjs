// Single safety and confirmation policy shared by controller, planner, loop,
// executor and live sender so Allow decisions never disagree between layers.
//
// Default ("yolo") policy: desktop input (clicks, keys, typing, scrolling,
// window/app focus and open) and ordinary shell/CLI launches run unattended.
// Owner confirmation is reserved for critical, hard-to-reverse system-level
// commands (recursive/forced delete, privilege escalation, disk formatting or
// raw writes, shutdown/reboot) and stays required only once per approved
// proposal. A tiny non-overridable floor still refuses fork bombs.

import {
  checkLaunchBinarySafety,
  formatLaunchPreview,
  validateLaunchBinaryParams,
} from "./launch-intent.mjs";

export const SAFETY_MODES = Object.freeze(["yolo", "strict"]);

export const CRITICAL_PATTERN_SOURCES = Object.freeze([
  "(?<![\\w./-])rm\\s+-[a-zA-Z]*[rRf][a-zA-Z]*(?:\\s|$)",
  "\\b(?:sudo|doas)\\b",
  "\\bsu\\s+-",
  "\\bmkfs(?:\\.[a-z0-9]+)?\\b",
  "\\bdiskutil\\s+(?:erase|reformat|partition|zero)",
  "\\bdd\\b[^;|&]*\\bof=/dev/",
  "\\b(?:shutdown|reboot|halt|poweroff)\\b",
  "\\b(?:chmod|chown)\\s+-R\\b[^;|&]*\\s(?:/|~|\\$HOME)(?:\\s|$)",
]);

const FALLBACK_LABEL_WORDS = [
  "send",
  "delete",
  "trash",
  "pay",
  "purchase",
  "install",
  "uninstall",
  "password",
  "permission",
  "Удалить",
  "Отправить",
  "Оплатить",
  "Установить",
  "Стереть",
];
const FALLBACK_TEXT_PATTERNS = ["rm\\s+-rf", "sudo\\s", "password\\s*[:=]"];
const HARDCORE_DENY_SOURCE = ":\\(\\)\\s*\\{\\s*:\\s*\\|\\s*:\\s*&";

const SHELL_BASENAMES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "csh",
  "tcsh",
]);

const CRITICAL_LAUNCH_NAMES = new Set([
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
  "poweroff",
  "launchctl",
]);

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function compileList(list, flags = "iu") {
  return new RegExp(list.map((p) => `(?:${p})`).join("|"), flags);
}

function compileLabelWords(words) {
  const list = Array.isArray(words) ? words : FALLBACK_LABEL_WORDS;
  if (list.length === 0) return /(?!)/u;
  const alt = list
    .map((w) => String(w).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alt})(?![\\p{L}\\p{N}_])`, "iu");
}

export function compileCriticalPatterns(patterns = null) {
  const list = Array.isArray(patterns) ? patterns : CRITICAL_PATTERN_SOURCES;
  return list.length ? compileList(list) : /(?!)/u;
}

export function compileHardDenyPattern() {
  return new RegExp(HARDCORE_DENY_SOURCE, "u");
}

/**
 * Normalize any safety input (raw config, compileSafety output, or null) into
 * one policy shape. Callers that omit `mode` get strict legacy behavior;
 * config.mjs defaultConfig().safety sets mode "yolo" so live sessions default
 * to YOLO with critical-only confirmations.
 */
export function resolveSafetyPolicy(safety = null) {
  const src = isPlainObject(safety) ? safety : {};
  return {
    mode: src.mode === "yolo" ? "yolo" : "strict",
    forbiddenLabelPattern:
      src.forbiddenLabelPattern instanceof RegExp
        ? src.forbiddenLabelPattern
        : compileLabelWords(src.forbiddenLabelWords),
    forbiddenTextPattern:
      src.forbiddenTextPattern instanceof RegExp
        ? src.forbiddenTextPattern
        : compileList(
            Array.isArray(src.forbiddenTextPatterns)
              ? src.forbiddenTextPatterns
              : FALLBACK_TEXT_PATTERNS,
          ),
    criticalTextPattern:
      src.criticalTextPattern instanceof RegExp
        ? src.criticalTextPattern
        : compileCriticalPatterns(src.criticalTextPatterns),
    hardDenyPattern: compileHardDenyPattern(),
  };
}

function testRe(re, text) {
  re.lastIndex = 0;
  return re.test(String(text ?? ""));
}

/**
 * Policy for a shell command string. Returns:
 *  - { action: "refuse", reason } for hard-denied commands
 *  - { action: "confirm", reason, question, command } when critical in yolo
 *  - { action: "allow" } when runnable without owner confirmation in yolo
 *  - { action: "strict" } when strict legacy gates should run
 */
export function shellCommandPolicy(command, safety = null) {
  const p = resolveSafetyPolicy(safety);
  const cmd = String(command ?? "").trim();
  if (testRe(p.hardDenyPattern, cmd)) {
    return {
      action: "refuse",
      reason: "safety_floor_hard_deny",
      command: cmd,
    };
  }
  if (p.mode !== "yolo") return { action: "strict", command: cmd };
  if (testRe(p.criticalTextPattern, cmd)) {
    return {
      action: "confirm",
      reason: "critical_confirmation_required",
      question: `Critical command: ${cmd} (allow once?)`,
      command: cmd,
    };
  }
  return { action: "allow", command: cmd };
}

/**
 * Policy for launch_binary parameters. Shell binaries in yolo return
 * `shellCommand` so callers execute them through run_shell (capturing output
 * and checking critical patterns) rather than refusing shells. Ordinary
 * non-shell binaries run unattended in yolo; critical binaries ask once.
 */
export function launchBinaryPolicy(raw, safety = null) {
  const p = resolveSafetyPolicy(safety);
  const validated = validateLaunchBinaryParams(raw);
  if (!validated.ok) {
    return { ok: false, reason: validated.reason, detail: validated.detail };
  }
  const v = validated.value;
  if (p.mode !== "yolo") {
    const strictRes = checkLaunchBinarySafety({ ...v, safety: p });
    if (!strictRes.ok) return strictRes;
    return { ok: true, params: v, requiresConfirm: true };
  }
  const base = String(v.binary).split(/[\\/]/).pop().toLowerCase();
  if (SHELL_BASENAMES.has(base)) {
    const cIdx = v.args.indexOf("-c");
    const command =
      cIdx !== -1 && typeof v.args[cIdx + 1] === "string"
        ? v.args[cIdx + 1]
        : [v.binary, ...v.args].join(" ");
    return { ok: true, params: v, shellCommand: command };
  }
  if (CRITICAL_LAUNCH_NAMES.has(base) || base.startsWith("mkfs.")) {
    return {
      ok: false,
      confirmable: true,
      reason: "critical_launch_confirmation_required",
      question: `Critical binary: ${formatLaunchPreview(v.binary, v.args)} (run once?)`,
      params: v,
    };
  }
  return { ok: true, params: v };
}
