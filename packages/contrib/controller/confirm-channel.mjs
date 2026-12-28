// On-disk confirmation mailbox for the controller loop: the pending question
// and the owner's answer are two plain JSON files in one state directory, so
// any surface (the confirm CLI, a voice seat, a UI) can answer a paused loop
// without sharing its process. Writes are atomic (temp file + rename), the
// directory is 0700 and each file 0600. No key or unredacted typed text is
// written: the proposal reaches the file already redacted as the audit stores
// it, and only plain primitive fields survive the copy.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

export const PENDING_FILE = "pending-confirm.json";
export const ANSWER_FILE = "answer-confirm.json";
export const CONFIRM_ID_PATTERN = /^confirm-[0-9a-f]{16}$/;
export const DEFAULT_POLL_MS = 500;
export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;

const malformed = { pending: 0, answer: 0 };

/** Counters of malformed reads since the last reset (tolerant reads). */
export function getConfirmChannelCounters() {
  return { pending: malformed.pending, answer: malformed.answer };
}

export function resetConfirmChannelCounters() {
  malformed.pending = 0;
  malformed.answer = 0;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertDir(dir) {
  if (typeof dir !== "string" || !dir.trim()) {
    throw new Error("confirm channel: dir must be a non-empty string");
  }
}

function isConfirmId(value) {
  return typeof value === "string" && CONFIRM_ID_PATTERN.test(value);
}

/** Plain acting fields only: primitives, no nested objects that could carry
 *  a secret the proposal was never meant to expose. */
function sanitizeProposed(proposed) {
  const out = {};
  if (!isObject(proposed)) return out;
  for (const key of Object.keys(proposed)) {
    const value = proposed[key];
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      out[key] = value;
    } else if (
      key === "args" &&
      Array.isArray(value) &&
      value.length <= 64 &&
      value.every((item) => typeof item === "string" && item.length <= 512)
    ) {
      // Flat string argument vectors (launch_binary args) stay plain JSON so
      // remote mailbox approvers see the exact argument list being confirmed.
      out[key] = [...value];
    }
  }
  return out;
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  chmodSync(dir, DIR_MODE);
}

function writeJsonAtomic(dir, name, value) {
  assertDir(dir);
  ensureDir(dir);
  const target = join(dir, name);
  const tmp = join(
    dir,
    `.${name}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const text = `${JSON.stringify(value, null, 2)}\n`;
  try {
    writeFileSync(tmp, text, { mode: FILE_MODE });
    chmodSync(tmp, FILE_MODE);
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  chmodSync(target, FILE_MODE);
  chmodSync(dir, DIR_MODE);
  return target;
}

function readJson(dir, name, onMalformed) {
  assertDir(dir);
  const path = join(dir, name);
  if (!existsSync(path)) return null;
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    onMalformed();
    return null;
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    onMalformed();
    return null;
  }
  if (!isObject(value)) {
    onMalformed();
    return null;
  }
  return value;
}

function validPending(value) {
  return (
    isObject(value) &&
    isConfirmId(value.confirmId) &&
    typeof value.goal === "string" &&
    isObject(value.proposed) &&
    Number.isFinite(value.expiresAt)
  );
}

// ── Pending question ────────────────────────────────────────────────────────

/**
 * Write the pending question atomically. Required fields: confirmId (loop
 * format), goal, proposed (plain primitives), askedAt and expiresAt.
 */
export function writePending(dir, pending) {
  if (!isObject(pending)) {
    throw new Error("confirm channel: pending must be an object");
  }
  if (!isConfirmId(pending.confirmId)) {
    throw new Error(
      `confirm channel: confirmId must match confirm-<16 hex> (got ${JSON.stringify(pending.confirmId)})`,
    );
  }
  if (
    !Number.isFinite(pending.askedAt) ||
    !Number.isFinite(pending.expiresAt)
  ) {
    throw new Error(
      "confirm channel: askedAt and expiresAt must be finite numbers",
    );
  }
  const record = {
    runId: typeof pending.runId === "string" ? pending.runId : null,
    goal: typeof pending.goal === "string" ? pending.goal : "",
    confirmId: pending.confirmId,
    proposed: sanitizeProposed(pending.proposed),
    label: typeof pending.label === "string" ? pending.label : null,
    ...(typeof pending.question === "string"
      ? { question: pending.question }
      : {}),
    frameSeq: Number.isInteger(pending.frameSeq) ? pending.frameSeq : null,
    askedAt: pending.askedAt,
    expiresAt: pending.expiresAt,
  };
  writeJsonAtomic(dir, PENDING_FILE, record);
  return record;
}

/** Read the pending question. Missing or malformed yields null; a malformed
 *  file is counted rather than thrown. */
export function readPending(dir, { counters = null } = {}) {
  const onMalformed = () => {
    malformed.pending++;
    if (isObject(counters)) {
      counters.pending =
        (Number.isFinite(counters.pending) ? counters.pending : 0) + 1;
    }
  };
  const raw = readJson(dir, PENDING_FILE, onMalformed);
  if (raw === null) return null;
  if (!validPending(raw)) {
    onMalformed();
    return null;
  }
  return {
    runId: typeof raw.runId === "string" ? raw.runId : null,
    goal: raw.goal,
    confirmId: raw.confirmId,
    proposed: sanitizeProposed(raw.proposed),
    label: typeof raw.label === "string" ? raw.label : null,
    ...(typeof raw.question === "string" ? { question: raw.question } : {}),
    frameSeq: Number.isInteger(raw.frameSeq) ? raw.frameSeq : null,
    askedAt: Number.isFinite(raw.askedAt) ? raw.askedAt : null,
    expiresAt: raw.expiresAt,
  };
}

export function clearPending(dir) {
  if (typeof dir !== "string" || !dir.trim()) return false;
  try {
    rmSync(join(dir, PENDING_FILE), { force: true });
    return true;
  } catch {
    return false;
  }
}

/** True when the clock is past the pending question's TTL. */
export function isPendingExpired(pending, now) {
  return (
    isObject(pending) &&
    Number.isFinite(pending.expiresAt) &&
    Number.isFinite(now) &&
    now > pending.expiresAt
  );
}

// ── Owner answer ────────────────────────────────────────────────────────────

function validAnswer(value) {
  return (
    isObject(value) &&
    isConfirmId(value.confirmId) &&
    typeof value.ok === "boolean" &&
    Number.isFinite(value.at)
  );
}

/** Write the owner's answer atomically: { confirmId, ok, at }. */
export function writeAnswer(dir, answer) {
  if (!isObject(answer)) {
    throw new Error("confirm channel: answer must be an object");
  }
  if (!isConfirmId(answer.confirmId)) {
    throw new Error(
      `confirm channel: confirmId must match confirm-<16 hex> (got ${JSON.stringify(answer.confirmId)})`,
    );
  }
  if (typeof answer.ok !== "boolean") {
    throw new Error("confirm channel: ok must be a boolean");
  }
  if (!Number.isFinite(answer.at)) {
    throw new Error("confirm channel: at must be a finite number");
  }
  const record = {
    confirmId: answer.confirmId,
    ok: answer.ok,
    at: answer.at,
  };
  writeJsonAtomic(dir, ANSWER_FILE, record);
  return record;
}

/** Read the owner's answer; missing or malformed yields null and counts. */
export function readAnswer(dir, { counters = null } = {}) {
  const onMalformed = () => {
    malformed.answer++;
    if (isObject(counters)) {
      counters.answer =
        (Number.isFinite(counters.answer) ? counters.answer : 0) + 1;
    }
  };
  const raw = readJson(dir, ANSWER_FILE, onMalformed);
  if (raw === null) return null;
  if (!validAnswer(raw)) {
    onMalformed();
    return null;
  }
  return { confirmId: raw.confirmId, ok: raw.ok, at: raw.at };
}

export function clearAnswer(dir) {
  if (typeof dir !== "string" || !dir.trim()) return false;
  try {
    rmSync(join(dir, ANSWER_FILE), { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate and write one owner answer against the pending question: no
 * pending, a mismatched id, an expired question or an id already answered is
 * refused without writing. Returns the written answer, or a refusal object
 * with `refused: true` and `reason`.
 */
export function answerConfirm(dir, { confirmId, ok, now } = {}) {
  const at = typeof now === "function" ? now() : now;
  if (!isConfirmId(confirmId)) {
    return {
      ok: false,
      refused: true,
      reason: "invalid_confirm_id",
      confirmId: typeof confirmId === "string" ? confirmId : null,
    };
  }
  if (typeof ok !== "boolean") {
    return { ok: false, refused: true, reason: "invalid_answer" };
  }
  if (!Number.isFinite(at)) {
    return { ok: false, refused: true, reason: "invalid_clock" };
  }
  const pending = readPending(dir);
  if (!pending) {
    return { ok: false, refused: true, reason: "no_pending_confirmation" };
  }
  if (pending.confirmId !== confirmId) {
    return {
      ok: false,
      refused: true,
      reason: "confirmation_mismatch",
      expected: pending.confirmId,
    };
  }
  if (at > pending.expiresAt) {
    return {
      ok: false,
      refused: true,
      reason: "confirmation_expired",
      confirmId: pending.confirmId,
      expiresAt: pending.expiresAt,
    };
  }
  const prior = readAnswer(dir);
  if (prior && prior.confirmId === confirmId) {
    return {
      ok: false,
      refused: true,
      reason: "already_answered",
      confirmId: prior.confirmId,
      answer: prior,
    };
  }
  return writeAnswer(dir, { confirmId, ok, at });
}

// ── Polling wait ────────────────────────────────────────────────────────────

/**
 * Wait for the answer to one confirmId. Resolves:
 *   { ok, answer }   a matching answer file appeared (ok mirrors answer.ok);
 *   { expired: true } the clock passed the question TTL first;
 *   { aborted: true } the abort signal fired.
 * Answers carrying another id are ignored. The timer is unref'd by default so
 * an abandoned wait does not hold a process open; pass keepAlive for a
 * short-lived CLI that must stay alive until the answer lands.
 */
export function pollAnswer({
  dir,
  confirmId,
  clock = null,
  intervalMs = DEFAULT_POLL_MS,
  signal = null,
  expiresAt = null,
  keepAlive = false,
} = {}) {
  assertDir(dir);
  if (!isConfirmId(confirmId)) {
    return Promise.reject(
      new Error(
        `confirm channel: confirmId must match confirm-<16 hex> (got ${JSON.stringify(confirmId)})`,
      ),
    );
  }
  const now = () =>
    clock && typeof clock.now === "function" ? clock.now() : Date.now();
  const interval =
    Number.isFinite(intervalMs) && intervalMs > 0
      ? intervalMs
      : DEFAULT_POLL_MS;

  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    let ttl = Number.isFinite(expiresAt) ? expiresAt : null;
    if (ttl === null) {
      const pending = readPending(dir);
      ttl = Number.isFinite(pending?.expiresAt) ? pending.expiresAt : null;
    }

    function finish(value) {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(value);
    }

    function onAbort() {
      finish({ aborted: true });
    }

    if (signal) {
      if (signal.aborted) {
        finish({ aborted: true });
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    function schedule() {
      if (done) return;
      if (ttl !== null && now() > ttl) {
        finish({ expired: true });
        return;
      }
      const answer = readAnswer(dir);
      if (answer && answer.confirmId === confirmId) {
        finish({ ok: answer.ok === true, answer });
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        schedule();
      }, interval);
      if (!keepAlive && timer && typeof timer.unref === "function") {
        timer.unref();
      }
    }

    schedule();
  });
}
