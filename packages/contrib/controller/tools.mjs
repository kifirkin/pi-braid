// General desktop tools for the controller: macOS application name
// resolution and a bounded shell runner. Both are pure boundaries over the
// OS: the resolver never invents an application name absent from its
// candidate list, and the shell tool runs one non-interactive /bin/sh -c
// command with a clean environment, hard timeout and per-stream output caps.
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

export const CLEAN_SHELL_PATH =
  "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";
export const DEFAULT_RUN_SHELL_TIMEOUT_MS = 15000;
export const DEFAULT_RUN_SHELL_MAX_OUTPUT_BYTES = 8192;

const SYSTEM_APP_DIRS = [
  "/Applications",
  "/System/Applications",
  "/System/Applications/Utilities",
  join(homedir(), "Applications"),
];

const APP_ALIASES = new Map([
  ["email", "Mail"],
  ["email app", "Mail"],
  ["mail app", "Mail"],
  ["mail", "Mail"],
  ["calculator", "Calculator"],
  ["calc", "Calculator"],
  ["calculator app", "Calculator"],
  ["terminal", "Terminal"],
  ["terminal app", "Terminal"],
  ["shell", "Terminal"],
  ["notes", "Notes"],
  ["settings", "System Settings"],
  ["system settings", "System Settings"],
  ["system preferences", "System Settings"],
  ["preferences", "System Settings"],
  ["finder", "Finder"],
  ["files", "Finder"],
  ["messages", "Messages"],
  ["calendar", "Calendar"],
  ["reminders", "Reminders"],
  ["music", "Music"],
  ["калькулятор", "Calculator"],
  ["почта", "Mail"],
  ["терминал", "Terminal"],
  ["настройки", "System Settings"],
  ["системные настройки", "System Settings"],
  ["параметры", "System Settings"],
  ["заметки", "Notes"],
  ["сообщения", "Messages"],
  ["календарь", "Calendar"],
  ["напоминания", "Reminders"],
  ["музыка", "Music"],
  ["файлы", "Finder"],
  ["сафари", "Safari"],
  ["хром", "Google Chrome"],
  ["гугл хром", "Google Chrome"],
  ["телеграм", "Telegram"],
  ["фотографии", "Photos"],
]);

const BROWSER_ALIASES = new Set(["browser", "web browser", "браузер"]);
const BROWSER_NAME_PATTERN =
  /safari|chrome|chromium|firefox|arc\b|brave|edge|opera|vivaldi/i;

function normalizeNameKey(text) {
  return String(text ?? "")
    .trim()
    .toLowerCase();
}

/** Lowercase alphanumeric fingerprint used for fuzzy application matching. */
export function normalizeAppKey(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

function candidateBaseName(entry) {
  if (typeof entry !== "string") return null;
  let text = entry.trim();
  if (!text) return null;
  const slash = text.lastIndexOf("/");
  if (slash >= 0) text = text.slice(slash + 1);
  if (/\.app$/i.test(text)) text = text.slice(0, -4);
  text = text.trim();
  return text || null;
}

function listInstalledAppNames() {
  const names = [];
  for (const dir of SYSTEM_APP_DIRS) {
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!/\.app$/i.test(entry)) continue;
      const base = candidateBaseName(entry);
      if (base) names.push(base);
    }
  }
  return names;
}

function collectCandidates(candidates) {
  const raw = candidates === null ? listInstalledAppNames() : candidates;
  const source = Array.isArray(raw) ? raw : [];
  const list = [];
  const seen = new Set();
  for (const entry of source) {
    const base = candidateBaseName(entry);
    if (!base) continue;
    if (seen.has(base)) continue;
    seen.add(base);
    list.push({
      name: base,
      key: normalizeAppKey(base),
      lower: base.toLowerCase(),
    });
  }
  return list;
}

function uniqueMatch(matches) {
  const names = [...new Set(matches.map((item) => item.name))];
  return names.length === 1 ? names[0] : null;
}

/**
 * Resolve a caller-supplied application phrase to a real candidate name.
 * `candidates` may hold base names or `.app` paths; when null the macOS
 * application directories are read. Generic OS category aliases resolve only
 * when their target exists among the candidates; otherwise fuzzy matching on
 * normalized base names applies and an ambiguous match returns null. The
 * result is always one of the candidate names or null.
 */
export function resolveMacAppName(rawName, { candidates = null } = {}) {
  if (typeof rawName !== "string") return null;
  const trimmed = rawName.trim();
  if (!trimmed) return null;
  const list = collectCandidates(candidates);
  if (list.length === 0) return null;

  const phrase = trimmed.toLowerCase().replace(/\s+/g, " ");
  if (BROWSER_ALIASES.has(phrase)) {
    const safari = list.find((item) => item.lower === "safari");
    if (safari) return safari.name;
    const browser = list.find((item) => BROWSER_NAME_PATTERN.test(item.name));
    if (browser) return browser.name;
  }
  const aliasTarget = APP_ALIASES.get(phrase);
  if (aliasTarget) {
    const hit = list.find(
      (item) =>
        item.lower === aliasTarget.toLowerCase() ||
        item.key === normalizeAppKey(aliasTarget),
    );
    if (hit) return hit.name;
  }

  const key = normalizeAppKey(trimmed);
  if (!key) return null;

  const exact = list.filter((item) => item.key === key);
  if (exact.length > 0) return uniqueMatch(exact);

  const prefix = list.filter((item) => item.key.startsWith(key));
  if (prefix.length > 0) return uniqueMatch(prefix);

  const substring = list.filter((item) => item.key.includes(key));
  if (substring.length > 0) return uniqueMatch(substring);

  const reverse = list.filter(
    (item) => item.key.length >= 3 && key.includes(item.key),
  );
  if (reverse.length > 0) return uniqueMatch(reverse);

  return null;
}

function elapsedSince(started) {
  return Math.max(0, Math.round(performance.now() - started));
}

function normalizeExecResult(raw, started) {
  const value = raw && typeof raw === "object" ? raw : {};
  const exitCode = Number.isInteger(value.exitCode) ? value.exitCode : null;
  const timedOut = value.timedOut === true;
  const stdout =
    typeof value.stdout === "string"
      ? value.stdout
      : value.stdout == null
        ? ""
        : String(value.stdout);
  const stderr =
    typeof value.stderr === "string"
      ? value.stderr
      : value.stderr == null
        ? ""
        : String(value.stderr);
  const truncated = value.truncated === true;
  const ok =
    typeof value.ok === "boolean" ? value.ok : exitCode === 0 && !timedOut;
  const durationMs = Number.isFinite(value.durationMs)
    ? value.durationMs
    : elapsedSince(started);
  return { ok, exitCode, stdout, stderr, timedOut, truncated, durationMs };
}

function killGroup(child, signal) {
  if (!child || child.exitCode !== null) return;
  if (Number.isInteger(child.pid)) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall through to the direct child signal.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // The process already exited.
  }
}

function spawnShell({ command, timeoutMs, maxOutputBytes, started }) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let truncated = false;
    let outBytes = 0;
    let errBytes = 0;
    const outChunks = [];
    const errChunks = [];
    let mainTimer = null;
    let killTimer = null;
    let child = null;

    const done = (exitCode, extraStderr) => {
      if (settled) return;
      settled = true;
      if (mainTimer) clearTimeout(mainTimer);
      if (killTimer) clearTimeout(killTimer);
      const stderrText = extraStderr
        ? extraStderr
        : Buffer.concat(errChunks).toString("utf8");
      resolve({
        ok: exitCode === 0 && !timedOut,
        exitCode,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: stderrText,
        timedOut,
        truncated,
        durationMs: elapsedSince(started),
      });
    };

    const collect = (chunk, isStdout) => {
      const used = isStdout ? outBytes : errBytes;
      const remaining = Math.max(0, maxOutputBytes - used);
      if (remaining <= 0) {
        if (chunk.length > 0) truncated = true;
        return;
      }
      if (chunk.length > remaining) {
        truncated = true;
        if (isStdout) {
          outChunks.push(chunk.subarray(0, remaining));
          outBytes += remaining;
        } else {
          errChunks.push(chunk.subarray(0, remaining));
          errBytes += remaining;
        }
        return;
      }
      if (isStdout) {
        outChunks.push(chunk);
        outBytes += chunk.length;
      } else {
        errChunks.push(chunk);
        errBytes += chunk.length;
      }
    };

    try {
      child = spawn("/bin/sh", ["-c", command], {
        env: { PATH: CLEAN_SHELL_PATH, HOME: homedir() },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    } catch (err) {
      done(null, String(err?.message ?? err));
      return;
    }

    child.stdout.on("data", (chunk) => collect(chunk, true));
    child.stderr.on("data", (chunk) => collect(chunk, false));
    child.on("error", (err) => done(null, String(err?.message ?? err)));
    child.on("close", (code) => done(Number.isInteger(code) ? code : null));

    mainTimer = setTimeout(() => {
      timedOut = true;
      killGroup(child, "SIGTERM");
      killTimer = setTimeout(() => {
        killGroup(child, "SIGKILL");
      }, 1000);
      if (typeof killTimer.unref === "function") killTimer.unref();
    }, timeoutMs);
  });
}

/**
 * Create the bounded shell runner: `async ({ command }) => { ok, exitCode,
 * stdout, stderr, timedOut, truncated, durationMs }`. Commands run through
 * `/bin/sh -c` with PATH and HOME only; the timeout sends SIGTERM to the
 * process group and SIGKILL one second later; each stream keeps at most
 * maxOutputBytes bytes. A non-zero exit is a result, never a throw.
 */
export function createRunShellTool({
  execImpl = null,
  timeoutMs = DEFAULT_RUN_SHELL_TIMEOUT_MS,
  maxOutputBytes = DEFAULT_RUN_SHELL_MAX_OUTPUT_BYTES,
} = {}) {
  const limitMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.floor(timeoutMs)
      : DEFAULT_RUN_SHELL_TIMEOUT_MS;
  const limitBytes =
    Number.isFinite(maxOutputBytes) && maxOutputBytes > 0
      ? Math.floor(maxOutputBytes)
      : DEFAULT_RUN_SHELL_MAX_OUTPUT_BYTES;

  return async function runShell({ command } = {}) {
    const started = performance.now();
    if (typeof command !== "string" || !command.trim()) {
      return {
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: "shell_command_missing",
        timedOut: false,
        truncated: false,
        durationMs: 0,
      };
    }
    if (typeof execImpl === "function") {
      const raw = await execImpl({
        command,
        timeoutMs: limitMs,
        maxOutputBytes: limitBytes,
      });
      return normalizeExecResult(raw, started);
    }
    return spawnShell({
      command,
      timeoutMs: limitMs,
      maxOutputBytes: limitBytes,
      started,
    });
  };
}
