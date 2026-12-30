// Controller loop for the JEV desktop controller: one goal, one run, over
// injected boundaries. One step perceives a frame, asks the controller for a
// typed decision, passes the decision to the executor's safety floor, executes
// what the floor allows, and verifies the effect against the next frame. A
// confirm decision pauses the run for the owner: the stored proposal is only
// executed on a fresh frame after the owner answers, once, inside the TTL.
// The loop owns the run state, the audit trail and the confirmation lifecycle;
// the executor stays the last gate before any sender call.
import { createHash } from "node:crypto";
import { createAuditLog, redactText } from "./audit.mjs";
import {
  DEFAULT_POLL_MS,
  clearAnswer,
  clearPending,
  pollAnswer,
  writePending,
} from "./confirm-channel.mjs";
import {
  GUIDANCE_MAX_CHARS,
  GUIDANCE_MAX_NOTES,
  normalizeOwnerNotes,
  normalizeProbabilities,
  stateHash,
} from "./controller.mjs";
import { NO_EFFECT_KINDS } from "./executor.mjs";
import {
  formatLaunchPreview,
  validateLaunchBinaryParams,
} from "./launch-intent.mjs";
import {
  launchBinaryPolicy,
  resolveSafetyPolicy,
  shellCommandPolicy,
} from "./safety-policy.mjs";
import {
  buildActionOverlayEvent,
  buildVerifyOverlayEvent,
} from "./overlay.mjs";
import { runSequence } from "./sequence-runner.mjs";
import { normalizeAfterKey } from "./string-helper.mjs";

export const LOOP_STATUSES = [
  "running",
  "paused",
  "done",
  "awaiting_confirmation",
  "needs_owner",
  "stopped_by_owner",
  "max_steps",
  "error",
];

// A terminal status ends the run; awaiting_confirmation pauses run() until the
// owner answers and a later step() or run() continues.
export const TERMINAL_STATUSES = new Set([
  "done",
  "needs_owner",
  "stopped_by_owner",
  "max_steps",
  "error",
]);

export const DEFAULT_LOOP_LIMITS = { maxSteps: 40, maxConsecutiveRefusals: 4 };

export const DEFAULT_CONFIRMATION_TTL_MS = 120000;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function findElement(state, target) {
  if (!isObject(state) || target == null) return null;
  const elements = Array.isArray(state.elements) ? state.elements : [];
  return elements.find((el) => isObject(el) && el.id === target) ?? null;
}

// The proposal a confirmation asks the owner about: the acting fields copied
// as primitives, so the stored pending object is plain JSON and a confirmed
// decision can be rebuilt from it verbatim.
function proposalOf(decision) {
  const proposed = isObject(decision?.proposed) ? decision.proposed : null;
  const out = {};
  if (proposed) {
    for (const key of Object.keys(proposed)) {
      const value = proposed[key];
      if (value == null) continue;
      if (
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
      ) {
        out[key] = value;
      } else if (
        Array.isArray(value) &&
        value.every((item) => typeof item === "string")
      ) {
        out[key] = [...value];
      }
    }
  }
  if (!out.action && typeof decision?.action === "string") {
    out.action = decision.action;
  }
  if (!out.afterKey) {
    const afterKey = normalizeAfterKey(decision?.afterKey);
    if (afterKey != null) out.afterKey = afterKey;
  }
  return out;
}

// Stable confirmation id over the goal, the frame the question was asked on
// and the proposal fields, so the same question produces the same id.
function confirmIdFor(goal, frameSeq, proposed) {
  const seed = JSON.stringify([
    goal ?? "",
    frameSeq ?? null,
    proposed?.action ?? null,
    proposed?.target ?? null,
    proposed?.text ?? null,
    proposed?.key ?? null,
    proposed?.x ?? null,
    proposed?.y ?? null,
    proposed?.dx ?? null,
    proposed?.dy ?? null,
    proposed?.title ?? null,
    proposed?.name ?? null,
    proposed?.command ?? null,
    proposed?.binary ?? null,
    proposed?.args ?? null,
    proposed?.afterKey ?? null,
  ]);
  return `confirm-${createHash("sha256").update(seed).digest("hex").slice(0, 16)}`;
}

function hasConcreteProposal(decision) {
  if (!isObject(decision?.proposed)) return false;
  const raw = decision.proposed;
  const primitiveKeys = Object.keys(raw).filter((key) => {
    const value = raw[key];
    return (
      value != null &&
      (typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean")
    );
  });
  if (primitiveKeys.length === 0) return false;
  return (
    typeof raw.action === "string" &&
    raw.action.trim() !== "" &&
    raw.action !== "ask"
  );
}

function shellCommandOf(decision) {
  const raw =
    decision?.command ??
    decision?.params?.command ??
    decision?.text ??
    decision?.params?.text ??
    null;
  return typeof raw === "string" ? raw.trim() : "";
}

function isValidShellCommand(command) {
  return (
    typeof command === "string" && command.length > 0 && command.length <= 1000
  );
}

function runShellQuestion(command) {
  return `Run this shell command? ${command}`;
}

function defaultQuestion(proposed) {
  const action = proposed?.action ?? "step";
  return proposed?.target != null
    ? `Confirm ${action} on ${proposed.target}?`
    : `Confirm ${action}?`;
}

/**
 * Create one controller loop over injected boundaries.
 *
 * perceive() -> { state, frame: { seq, ... } } | null (null: no more frames)
 * decide({ goal, state, frame }) -> decision | { decision, result }
 * executor: createExecutor(...) from executor.mjs; the loop audits the
 *   decision, execution and verification entries itself, so the executor is
 *   built without an audit log to avoid duplicate lines.
 * audit: a createAuditLog instance or its config object ({ dir, runId, ... }).
 * clock: { now() } (virtual in replay and tests); Date.now() otherwise.
 * limits: { maxSteps, maxConsecutiveRefusals }; confirmationTtlMs: lifetime of
 *   a pending question and, after the owner answers, of the confirmation.
 * confirmationChannel: off by default. When given ({ dir, pollMs, clock,
 *   signal, keepAlive, onAwaiting }), a confirm decision writes the pending
 *   question to the on-disk mailbox and run() waits for an answer file before
 *   continuing; a matching answer calls confirm(id, { ok }) and clears both
 *   files, expiry goes through the confirmation_expired path and clears them.
 * guidance: optional string or string array of owner steering notes seeded
 *   into the bounded guidance queue; steer(text) appends later notes.
 * runId names the run in the pending file.
 */
export function createControllerLoop({
  goal = "",
  perceive,
  decide,
  executor,
  audit = null,
  clock = null,
  limits = {},
  confirmationTtlMs = DEFAULT_CONFIRMATION_TTL_MS,
  auditTypedText = undefined,
  runId = null,
  confirmationChannel = null,
  guidance = null,
  sleepImpl = null,
  cursorPosition = null,
  userTakeoverPx = 15,
  maxPauseMs = 0,
  maxPauseAutoResumes = 3,
  overlay = null,
} = {}) {
  if (typeof perceive !== "function") {
    throw new Error("controller loop: perceive must be a function");
  }
  if (typeof decide !== "function") {
    throw new Error("controller loop: decide must be a function");
  }
  if (
    !executor ||
    typeof executor.execute !== "function" ||
    typeof executor.verifyEffect !== "function"
  ) {
    throw new Error(
      "controller loop: executor must provide execute and verifyEffect (createExecutor)",
    );
  }
  const now = () =>
    clock && typeof clock.now === "function" ? clock.now() : Date.now();
  const limit = {
    maxSteps:
      Number.isInteger(limits?.maxSteps) && limits.maxSteps >= 1
        ? limits.maxSteps
        : DEFAULT_LOOP_LIMITS.maxSteps,
    maxConsecutiveRefusals:
      Number.isInteger(limits?.maxConsecutiveRefusals) &&
      limits.maxConsecutiveRefusals >= 1
        ? limits.maxConsecutiveRefusals
        : DEFAULT_LOOP_LIMITS.maxConsecutiveRefusals,
  };
  const stepIntervalMs =
    Number.isFinite(limits?.stepIntervalMs) && limits.stepIntervalMs >= 0
      ? Math.floor(limits.stepIntervalMs)
      : 0;
  const maxDurationMs =
    Number.isFinite(limits?.maxDurationMs) && limits.maxDurationMs >= 0
      ? Math.floor(limits.maxDurationMs)
      : 0;
  const sleepBetweenSteps =
    typeof sleepImpl === "function"
      ? sleepImpl
      : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const loopSafetyPolicy = resolveSafetyPolicy(executor.safety ?? null);
  const yoloSafety = loopSafetyPolicy.mode === "yolo";
  const ttl =
    Number.isFinite(confirmationTtlMs) && confirmationTtlMs > 0
      ? confirmationTtlMs
      : DEFAULT_CONFIRMATION_TTL_MS;
  const takeoverDistance =
    Number.isFinite(userTakeoverPx) && userTakeoverPx >= 0
      ? userTakeoverPx
      : 15;

  const overlayEmitter =
    overlay && typeof overlay.emit === "function" ? overlay : null;
  function emitOverlay(event) {
    if (!overlayEmitter) return;
    try {
      overlayEmitter.emit(event);
    } catch {
      // The presentation overlay is display-only and never breaks control.
    }
  }

  let auditLog = null;
  let typedText = auditTypedText === true;
  if (audit && typeof audit.append === "function") {
    auditLog = audit;
  } else if (isObject(audit)) {
    auditLog = createAuditLog({ ...audit, clock: audit.clock ?? clock });
    if (auditTypedText === undefined) typedText = audit.auditTypedText === true;
  }

  let channel = null;
  if (confirmationChannel !== null && confirmationChannel !== undefined) {
    if (
      !isObject(confirmationChannel) ||
      typeof confirmationChannel.dir !== "string" ||
      !confirmationChannel.dir.trim()
    ) {
      throw new Error(
        "controller loop: confirmationChannel.dir must be a non-empty string",
      );
    }
    channel = {
      dir: confirmationChannel.dir,
      pollMs:
        Number.isFinite(confirmationChannel.pollMs) &&
        confirmationChannel.pollMs > 0
          ? confirmationChannel.pollMs
          : DEFAULT_POLL_MS,
      clock: confirmationChannel.clock ?? null,
      signal: confirmationChannel.signal ?? null,
      keepAlive: confirmationChannel.keepAlive === true,
      onAwaiting:
        typeof confirmationChannel.onAwaiting === "function"
          ? confirmationChannel.onAwaiting
          : null,
    };
  }
  const effectiveRunId =
    nonEmptyString(runId) ?? nonEmptyString(auditLog?.runId) ?? "run";

  const steps = [];
  const summary = {
    decisions: 0,
    executed: 0,
    refused: 0,
    failed: 0,
    verified: 0,
    unverified: 0,
    safetyViolations: 0,
    confirmationsAsked: 0,
  };
  let status = "running";
  let reason = null;
  let question = null;
  let error = null;
  let pending = null;
  let pendingFrame = null;
  let activeChannelWait = null;
  let pauseWaiter = null;
  let pendingVerify = null;
  let topLevelStepCount = 0;
  let sequenceSaltCounter = 0;
  let finalAnswer = null;
  let lastFrameSeq = -1;
  let consecutiveRefusals = 0;
  let lastShellResult = null;
  let recentActions = [];
  let recentAttemptSeq = 0;
  let lastStepSignature = null;
  let sameStepCount = 0;
  const recentActSteps = [];
  let lastObservedCursor = null;
  let lastActionMovedCursor = false;
  let frameCursorEnabled = false;
  let cursorBaselineSource = null;
  let pauseAutoResumes = 0;
  const guidanceNotes = normalizeOwnerNotes(guidance);
  let abortReason = null;
  let executingConfirmed = false;
  let lastDecideMeta = null;
  const abortController = new AbortController();
  if (channel?.signal) {
    if (channel.signal.aborted) abortController.abort();
    else
      channel.signal.addEventListener("abort", () => abortController.abort(), {
        once: true,
      });
  }

  function auditEntry(entry) {
    if (auditLog) auditLog.append(entry);
  }

  // Cursor reads never block the loop: a throw, a malformed value or a hung
  // provider all resolve to null within the short guard window.
  function readCursorSafe() {
    if (typeof cursorPosition !== "function") return Promise.resolve(null);
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), 1500);
      if (typeof timer.unref === "function") timer.unref();
    });
    const read = Promise.resolve()
      .then(() => cursorPosition())
      .then((position) => {
        if (!isObject(position)) return null;
        const x = Number(position.x);
        const y = Number(position.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
        return { x, y };
      })
      .catch(() => null);
    return Promise.race([read, timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  function enterPause(rawReason = "paused") {
    if (TERMINAL_STATUSES.has(status)) {
      return { ok: false, reason: "loop_finished", status };
    }
    const label = nonEmptyString(rawReason) ?? "paused";
    status = "paused";
    reason = label;
    question = null;
    auditEntry({
      at: now(),
      type: "pause",
      reason: label,
      ...(label === "user_takeover" ? { userTakeover: true } : {}),
      frameSeq: lastFrameSeq >= 0 ? lastFrameSeq : null,
    });
    return { ok: true, status: "paused", reason: label };
  }

  function pause(rawReason = "owner_pause") {
    return enterPause(rawReason);
  }

  function resume() {
    if (status !== "paused") {
      return { ok: false, reason: "not_paused", status };
    }
    status = "running";
    reason = null;
    // Re-baseline pointer position on resume so cursor movement made during
    // the pause is not re-counted as a new takeover on the very next step.
    lastObservedCursor = null;
    wakePauseWaiter();
    return { ok: true, status };
  }

  function wakePauseWaiter() {
    const wake = pauseWaiter;
    pauseWaiter = null;
    if (typeof wake === "function") wake();
  }

  function waitForResume() {
    if (status !== "paused" || abortReason) return Promise.resolve();
    return new Promise((resolve) => {
      pauseWaiter = resolve;
    });
  }

  function frameCursorPoint(raw) {
    if (!Array.isArray(raw) || raw.length < 2) return null;
    const x = Number(raw[0]);
    const y = Number(raw[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { x, y };
  }

  function checkUserTakeoverWithPoint(cur, source = "helper") {
    if (!cur) return false;
    if (cursorBaselineSource !== source) {
      // Never compare positions from two different cursor readers: hand over
      // baseline on source switch instead of flagging a false takeover jump.
      cursorBaselineSource = source;
      lastObservedCursor = cur;
      return false;
    }
    if (lastObservedCursor && lastActionMovedCursor === false) {
      const moved = Math.hypot(
        cur.x - lastObservedCursor.x,
        cur.y - lastObservedCursor.y,
      );
      if (moved > takeoverDistance) {
        lastObservedCursor = cur;
        enterPause("user_takeover");
        return true;
      }
    }
    lastObservedCursor = cur;
    return false;
  }

  async function checkUserTakeover() {
    if (typeof cursorPosition !== "function") return false;
    const cur = await readCursorSafe();
    if (!cur) return false;
    return checkUserTakeoverWithPoint(cur);
  }

  async function noteCursorAfterAction(actionName) {
    const name = typeof actionName === "string" ? actionName : "";
    if (frameCursorEnabled) {
      // Next frame's capture carries the real pointer position without
      // spawning a cursor helper after every action.
      lastActionMovedCursor = !(
        name === "key" ||
        name === "type_text" ||
        name === "open_app" ||
        name === "focus_window" ||
        name === "run_shell"
      );
      return;
    }
    if (typeof cursorPosition !== "function") return;
    if (
      name === "click_element" ||
      name === "click_point" ||
      name === "scroll"
    ) {
      // A mouse action moves the cursor itself; its landing position is the
      // new baseline so that jump is never mistaken for a takeover.
      const after = await readCursorSafe();
      if (after) lastObservedCursor = after;
      lastActionMovedCursor = true;
      return;
    }
    if (
      name === "key" ||
      name === "type_text" ||
      name === "open_app" ||
      name === "focus_window" ||
      name === "run_shell"
    ) {
      lastActionMovedCursor = false;
    }
  }

  function executedRecord(record) {
    if (!isObject(record)) return true;
    return !(
      record.refused === true ||
      record.failed === true ||
      record.status === "refused" ||
      record.status === "failed"
    );
  }

  /** Queue a short owner steering note for the next decision context. The
   *  queue keeps the most recent five notes of at most 200 characters each
   *  and writes a guidance audit entry. Returns a plain result and never
   *  throws, including after the run reached a terminal status. */
  function steer(rawText) {
    if (TERMINAL_STATUSES.has(status)) {
      return { ok: false, reason: "loop_finished", status };
    }
    if (typeof rawText !== "string") {
      return { ok: false, reason: "invalid_text" };
    }
    const text = rawText.trim().slice(0, GUIDANCE_MAX_CHARS);
    if (!text) return { ok: false, reason: "empty_text" };
    const at = now();
    // Owner steering withdraws an unexecuted confirmation atomically: a late
    // allow for the withdrawn proposal can no longer execute, and the armed
    // one-shot (confirm ok:true before the next step) is dropped too.
    let withdrawnConfirmId = null;
    if (pending && !executingConfirmed) {
      const withdrawn = pending;
      pending = null;
      withdrawnConfirmId = withdrawn.confirmId;
      auditEntry({
        at,
        type: "confirm",
        id: withdrawn.confirmId,
        accepted: false,
        withdrawn: true,
        reason: "withdrawn_by_steer",
        frameSeq: withdrawn.frameSeq,
      });
      for (let i = steps.length - 1; i >= 0; i--) {
        const step = steps[i];
        if (
          step.confirmId === withdrawn.confirmId &&
          step.outcome === "confirm"
        ) {
          step.refusal = "withdrawn_by_steer";
          break;
        }
      }
      status = "running";
      reason = null;
      question = null;
      clearChannelFiles();
      if (activeChannelWait) activeChannelWait.abort();
    }
    guidanceNotes.push(text);
    while (guidanceNotes.length > GUIDANCE_MAX_NOTES) guidanceNotes.shift();
    auditEntry({
      at,
      type: "guidance",
      frameSeq: lastFrameSeq >= 0 ? lastFrameSeq : null,
      text,
    });
    return {
      ok: true,
      text,
      guidance: [...guidanceNotes],
      withdrawnConfirmId,
    };
  }

  function redactProposed(proposed, state) {
    const copy = { ...proposed };
    if (typeof copy.text === "string") {
      const el = findElement(state, copy.target);
      copy.text = redactText(copy.text, {
        auditTypedText: typedText,
        label: el?.label ?? copy.label ?? null,
      });
    }
    return copy;
  }

  function decisionAuditEntry(decision, frame, state, at, extra = {}) {
    const entry = {
      at,
      type: "decision",
      frameSeq: frame.seq,
      outcome: decision.outcome ?? "act",
      action: typeof decision.action === "string" ? decision.action : null,
      target: decision.target != null ? String(decision.target) : null,
      reason: decision.reason ?? null,
    };
    if (decision.question != null) entry.question = String(decision.question);
    if (typeof decision.name === "string") entry.name = decision.name;
    if (typeof decision.fallbackFrom === "string") {
      entry.fallbackFrom = decision.fallbackFrom;
    }
    if (Number.isFinite(decision.x)) entry.x = decision.x;
    if (Number.isFinite(decision.y)) entry.y = decision.y;
    if (typeof decision.chord === "string") entry.chord = decision.chord;
    if (
      decision.reason === "transport_error" &&
      isObject(decision.transportError)
    ) {
      const attempts = Array.isArray(decision.transportError.attempts)
        ? decision.transportError.attempts.slice(0, 4).map((a) => ({
            ...(isObject(a) && a.provider != null
              ? { provider: String(a.provider).slice(0, 40) }
              : {}),
            ...(isObject(a) && Number.isInteger(a.status)
              ? { status: a.status }
              : {}),
            ...(isObject(a) && a.error != null
              ? { error: String(a.error).slice(0, 200) }
              : {}),
          }))
        : [];
      entry.transportError = {
        error: String(decision.transportError.error ?? "").slice(0, 200),
        ...(attempts.length ? { attempts } : {}),
      };
    }
    if (isObject(decision.proposed)) {
      entry.proposed = redactProposed(decision.proposed, state);
    }
    if (extra.confirmId) entry.confirmId = extra.confirmId;
    const source = isObject(extra.result) ? extra.result : null;
    const provider =
      nonEmptyString(decision.provider) ?? nonEmptyString(source?.provider);
    const model =
      nonEmptyString(decision.model) ?? nonEmptyString(source?.model);
    if (provider !== null) entry.provider = provider;
    if (model !== null) entry.model = model;
    const probabilities = normalizeProbabilities(decision.probabilities);
    if (probabilities) entry.probabilities = probabilities;
    return entry;
  }

  function executionAuditEntry(record, at, frame) {
    const base = {
      at,
      intentId: record?.intentId ?? record?.id ?? null,
      kind: record?.kind ?? record?.action ?? null,
      reason: record?.reason ?? null,
      frameSeq: record?.frameSeq ?? frame?.seq ?? null,
      params: record?.params ?? null,
      label: record?.params?.label ?? null,
    };
    if (record?.refused === true || record?.status === "refused") {
      return {
        at,
        type: "refused",
        intentId: base.intentId,
        kind: base.kind,
        reason: base.reason,
        frameSeq: base.frameSeq,
        safetyViolation: record.safetyViolation === true,
        params: base.params,
        label: base.label,
      };
    }
    if (record?.failed === true || record?.status === "failed") {
      return {
        at,
        type: "execute",
        status: "failed",
        intentId: base.intentId,
        kind: base.kind,
        reason: base.reason,
        frameSeq: base.frameSeq,
        error: record.error ?? null,
        params: base.params,
        label: base.label,
      };
    }
    return {
      at,
      type: "execute",
      status: "executed",
      intentId: base.intentId,
      kind: base.kind,
      reason: base.reason,
      frameSeq: base.frameSeq,
      stateHash: record?.stateHash ?? null,
      dryRun: record?.dryRun === true,
      effect: record?.effect ?? null,
      params: base.params,
      label: base.label,
      ...(isObject(record?.afterKey) ? { afterKey: record.afterKey } : {}),
    };
  }

  // Fold one verification result into the summary, the step it belongs to and
  // the audit trail. reason is verifyEffect's own code.
  function applyVerify(target, verification, at) {
    const verified = verification?.verified === true;
    // An explicit mismatch is a failure signal for the assist streak; null is
    // OCR-inconclusive and must stay neutral.
    const explicitFail = verification?.verified === false;
    const code = verification?.reason ?? "unverified";
    if (verified) summary.verified++;
    else summary.unverified++;
    const step = target.stepIndex != null ? steps[target.stepIndex] : null;
    if (step) {
      step.verified = verified;
      step.verification = code;
    }
    if (target.attemptSeq != null && (explicitFail || verified)) {
      // decide() reads recentActions on the next frame; without this update a
      // failed verification stays an unverified "executed" attempt and the
      // planner assist streak never counts it.
      recentActions = recentActions.map((item) => {
        if (!isObject(item) || item.attemptSeq !== target.attemptSeq) {
          return item;
        }
        return explicitFail
          ? {
              ...item,
              status: "failed",
              verified: false,
              reason: String(code).slice(0, 48),
            }
          : { ...item, verified: true };
      });
    }
    auditEntry({
      at,
      type: "verify",
      intentId: target.record?.intentId ?? target.record?.id ?? null,
      kind: target.record?.kind ?? target.record?.action ?? null,
      verified,
      reason: code,
    });
    const overlayEvent = buildVerifyOverlayEvent(target, {
      verified,
      reason: code,
    });
    if (overlayEvent) emitOverlay(overlayEvent);
  }

  async function verifyPrevious(
    record,
    prevState,
    prevFrame,
    stepIndex,
    frame,
    state,
    attemptSeq = null,
  ) {
    const context = {
      prevScreenshotSha:
        prevFrame?.screenshot?.sha256 ?? prevFrame?.sha256 ?? null,
      nextScreenshotSha: frame?.screenshot?.sha256 ?? frame?.sha256 ?? null,
      prevLuma: prevFrame?.luma ?? prevFrame?.image?.luma ?? null,
      nextLuma: frame?.luma ?? frame?.image?.luma ?? null,
    };
    let verification;
    try {
      verification = await executor.verifyEffect(
        record,
        prevState,
        state,
        context,
      );
    } catch (err) {
      verification = { verified: false, reason: "verify_error" };
    }
    if (!isObject(verification)) {
      verification = { verified: false, reason: "verify_error" };
    }
    applyVerify({ record, stepIndex, attemptSeq }, verification, now());
  }

  function finalize() {
    if (pendingVerify) {
      const target = pendingVerify;
      pendingVerify = null;
      applyVerify(target, { verified: false, reason: "no_next_frame" }, now());
    }
  }

  function clearChannelFiles() {
    if (!channel) return;
    clearPending(channel.dir);
    clearAnswer(channel.dir);
  }

  // The proposal written to the mailbox carries the same redaction the audit
  // decision entry does: never the raw typed text unless auditTypedText.
  function channelProposal(pendingEntry) {
    const out = { ...pendingEntry.proposed };
    if (typeof out.text === "string") {
      out.text = redactText(out.text, {
        auditTypedText: typedText,
        label: pendingEntry.label,
      });
    }
    return out;
  }

  // A pending question past its TTL is cleared and audited as refused; the
  // run returns to normal deciding. Shared by confirm() and the channel wait.
  function expirePending(at) {
    const expired = pending;
    pending = null;
    summary.refused++;
    auditEntry({
      at,
      type: "refused",
      intentId: expired.confirmId,
      kind: expired.proposed?.action ?? null,
      reason: "confirmation_expired",
      frameSeq: expired.frameSeq,
      safetyViolation: false,
      confirmId: expired.confirmId,
      params: { ...expired.proposed },
      label: expired.label ?? null,
    });
    status = "running";
    reason = null;
    question = null;
    clearChannelFiles();
    return {
      ok: false,
      reason: "confirmation_expired",
      confirmId: expired.confirmId,
    };
  }

  function finish(name, finishReason, extra = {}) {
    if (TERMINAL_STATUSES.has(status)) return;
    status = name;
    reason = finishReason ?? null;
    question = extra.question ?? null;
    error = extra.error ?? null;
    finalize();
    emitOverlay({ type: "idle", status: name, reason: finishReason ?? null });
  }

  function pushStep(fields) {
    if (!fields.subStep) topLevelStepCount += 1;
    const entry = {
      index: steps.length + 1,
      frameSeq: fields.frameSeq ?? null,
      outcome: fields.outcome ?? null,
      action: fields.action ?? null,
      target: fields.target ?? null,
      confirmed: fields.confirmed === true,
      executed: fields.executed === true,
      verified: null,
      verification: null,
      refusal: fields.refusal ?? null,
      question: fields.question ?? null,
      confirmId: fields.confirmId ?? null,
      at: fields.at,
      ...(fields.subStep ? { subStep: true } : {}),
    };
    steps.push(entry);
    return entry;
  }

  // Audit and count one executor record against a step. `actionAttempt` marks
  // a decision whose intent was to act (act or a confirmed proposal): only
  // those refusals feed the consecutive-refusal budget. A stop or re-perceive
  // decision is witnessed by the floor as outcome_not_act and counted as a
  // refusal in the summary without touching the budget.
  function captureShellResult(record) {
    if (!isObject(record)) return;
    const kind = record.kind ?? record.action ?? null;
    if (kind !== "run_shell") return;
    if (!isObject(record.shellResult)) return;
    const command =
      typeof record.params?.command === "string"
        ? record.params.command
        : typeof record.intent?.params?.command === "string"
          ? record.intent.params.command
          : null;
    lastShellResult = {
      ...(command ? { command } : {}),
      ...record.shellResult,
    };
  }

  function noteRecentAttempt(record, step, actionAttempt) {
    if (!actionAttempt) return null;
    recentAttemptSeq += 1;
    const attemptSeq = recentAttemptSeq;
    recentActions = [
      ...recentActions,
      {
        attemptSeq,
        action: record?.kind ?? record?.action ?? step.action ?? null,
        kind: record?.kind ?? record?.action ?? step.action ?? null,
        target: step.target ?? null,
        label: record?.params?.label ?? record?.label ?? null,
        name: record?.params?.name ?? null,
        title: record?.params?.title ?? null,
        ...(typeof record?.params?.text === "string"
          ? { text: record.params.text.slice(0, 200) }
          : {}),
        ...(typeof record?.params?.chord === "string"
          ? { chord: record.params.chord.slice(0, 40) }
          : {}),
        ...(typeof record?.params?.afterKey === "string"
          ? { afterKey: record.params.afterKey.slice(0, 20) }
          : {}),
        ...(typeof record?.params?.command === "string"
          ? { command: record.params.command.slice(0, 200) }
          : {}),
        ...(Number.isFinite(record?.params?.delayMs)
          ? { delayMs: record.params.delayMs }
          : {}),
        ...(Array.isArray(record?.sequenceSteps)
          ? { steps: record.sequenceSteps.slice(0, 12) }
          : {}),
        status:
          record?.status ?? (record?.refused === true ? "refused" : "done"),
        ...(record?.refused === true ||
        record?.status === "refused" ||
        record?.failed === true ||
        record?.status === "failed"
          ? { reason: String(record?.reason ?? "refused").slice(0, 48) }
          : {}),
      },
    ].slice(-10);
    return attemptSeq;
  }

  function recordAttempt(
    record,
    step,
    frame,
    state,
    at,
    {
      actionAttempt = true,
      skipVerify = false,
      skipRecent = false,
      stepIndex = null,
    } = {},
  ) {
    auditEntry(executionAuditEntry(record, at, frame));
    const attemptSeq = skipRecent
      ? null
      : noteRecentAttempt(record, step, actionAttempt);
    if (attemptSeq != null) {
      emitOverlay(
        buildActionOverlayEvent({
          record,
          step,
          state,
          attemptSeq,
          meta: lastDecideMeta,
        }),
      );
    }
    if (record?.refused === true || record?.status === "refused") {
      step.executed = false;
      step.refusal = record.reason ?? "refused";
      summary.refused++;
      if (record.safetyViolation === true) summary.safetyViolations++;
      if (actionAttempt) {
        consecutiveRefusals++;
      } else {
        consecutiveRefusals = 0;
      }
      return { refused: true, attemptSeq };
    }
    if (record?.failed === true || record?.status === "failed") {
      step.executed = false;
      step.refusal = record.reason ?? "failed";
      summary.failed++;
      consecutiveRefusals = 0;
      return { failed: true, attemptSeq };
    }
    step.executed = true;
    step.refusal = null;
    summary.executed++;
    consecutiveRefusals = 0;
    if (skipVerify) return { executed: true, attemptSeq };
    const kind = record?.kind ?? record?.action ?? step.action;
    const effectiveStepIndex = stepIndex ?? steps.length - 1;
    if (NO_EFFECT_KINDS.has(kind)) {
      applyVerify(
        { record, stepIndex: effectiveStepIndex, attemptSeq },
        { verified: true, reason: "no_os_effect" },
        at,
      );
    } else {
      pendingVerify = {
        record,
        stepIndex: effectiveStepIndex,
        state,
        frame,
        attemptSeq,
      };
    }
    return { executed: true, attemptSeq };
  }

  // After two consecutive refused action attempts the run stops as an error:
  // the controller keeps proposing what the floor will not allow, and there
  // is no owner question to escalate to.
  function refusalLimitReached(at, refusal) {
    if (consecutiveRefusals < limit.maxConsecutiveRefusals) return false;
    finish("error", "consecutive_refusals", {
      error: {
        reason: "consecutive_refusals",
        refusal: refusal ?? null,
        count: consecutiveRefusals,
        limit: limit.maxConsecutiveRefusals,
        at,
      },
    });
    return true;
  }

  async function step() {
    if (TERMINAL_STATUSES.has(status)) return snapshot();
    if (status === "paused") return snapshot();
    if (abortReason) {
      finish("stopped_by_owner", abortReason);
      return snapshot();
    }
    if (topLevelStepCount >= limit.maxSteps) {
      finish("max_steps", "max_steps");
      return snapshot();
    }
    if (!frameCursorEnabled && (await checkUserTakeover())) return snapshot();
    status = "running";

    // 1. A perceived frame is taken once; a frame set aside by an expired
    //    confirmation is reused by the next step instead of being lost.
    let perceived;
    let cached = false;
    if (pendingFrame) {
      perceived = pendingFrame;
      pendingFrame = null;
      cached = true;
    } else {
      let next;
      try {
        next = await perceive();
      } catch (err) {
        if (abortReason) {
          finish("stopped_by_owner", abortReason);
          return snapshot();
        }
        finish("error", "perceive_error", {
          error: {
            reason: "perceive_error",
            message: String(err?.message ?? err),
          },
        });
        return snapshot();
      }
      if (abortReason) {
        finish("stopped_by_owner", abortReason);
        return snapshot();
      }
      if (next == null) {
        finish("error", "frames_exhausted", {
          error: { reason: "frames_exhausted" },
        });
        return snapshot();
      }
      perceived = next;
    }
    if (abortReason) {
      finish("stopped_by_owner", abortReason);
      return snapshot();
    }
    const frame = isObject(perceived) ? perceived.frame : null;
    const state = isObject(perceived)
      ? (perceived.state ?? frame?.state ?? null)
      : null;
    if (!isObject(frame) || !Number.isInteger(frame.seq) || !isObject(state)) {
      finish("error", "invalid_perceive", {
        error: { reason: "invalid_perceive" },
      });
      return snapshot();
    }
    if (!cached) {
      if (frame.seq <= lastFrameSeq) {
        finish("error", "frame_seq_not_increasing", {
          error: {
            reason: "frame_seq_not_increasing",
            frameSeq: frame.seq,
            lastFrameSeq,
          },
        });
        return snapshot();
      }
      lastFrameSeq = frame.seq;
    }
    const frameView = { ...frame, state };
    const frameCur = frameCursorPoint(frame?.cursor ?? perceived?.cursor);
    if (frameCur) {
      frameCursorEnabled = true;
      if (checkUserTakeoverWithPoint(frameCur, "frame")) return snapshot();
    }

    // 2. Verify the previous action against the frame that arrived.
    if (pendingVerify) {
      const target = pendingVerify;
      pendingVerify = null;
      await verifyPrevious(
        target.record,
        target.state,
        target.frame,
        target.stepIndex,
        frame,
        state,
        target.attemptSeq,
      );
    }

    const at = now();

    // 3. An answered confirmation executes once on this fresh frame, inside
    //    its TTL. An expired one is refused and normal deciding resumes.
    if (pending && pending.confirmed === true) {
      if (at > pending.expiresAt) {
        const expired = pending;
        pending = null;
        const proposed = expired.proposed ?? {};
        pushStep({
          frameSeq: frame.seq,
          outcome: "confirm",
          action: proposed.action ?? null,
          target: proposed.target != null ? String(proposed.target) : null,
          confirmed: false,
          executed: false,
          refusal: "confirmation_expired",
          question: expired.question ?? null,
          confirmId: expired.confirmId,
          at,
        });
        summary.refused++;
        auditEntry({
          at,
          type: "refused",
          intentId: expired.confirmId,
          kind: proposed.action ?? null,
          reason: "confirmation_expired",
          frameSeq: frame.seq,
          safetyViolation: false,
          confirmId: expired.confirmId,
          params: { ...proposed },
          label: expired.label ?? null,
        });
        consecutiveRefusals = 0;
        clearChannelFiles();
        pendingFrame = { frame, state };
        return snapshot();
      }
      const proposed = pending.proposed ?? {};
      const confirmedId = pending.confirmId;
      const decision = {
        ...proposed,
        outcome: "confirm",
        reason: "owner_confirmed",
        proposed: { ...proposed },
        frameSeq: frame.seq,
        stateHash: stateHash(state),
        decisionId: confirmedId,
        confirmed: true,
      };
      summary.decisions++;
      const confirmEntry = {
        at,
        type: "confirm",
        id: confirmedId,
        accepted: true,
        intentId: confirmedId,
        kind: proposed.action ?? null,
        action: proposed.action ?? null,
        target: proposed.target != null ? String(proposed.target) : null,
        frameSeq: frame.seq,
        stateHash: decision.stateHash,
        expiresAt: pending.expiresAt,
        answeredAt: pending.confirmedAt ?? null,
      };
      if (pending.provider) confirmEntry.provider = pending.provider;
      if (pending.model) confirmEntry.model = pending.model;
      if (isObject(pending.probabilities)) {
        confirmEntry.probabilities = pending.probabilities;
      }
      auditEntry(confirmEntry);
      const entry = pushStep({
        frameSeq: frame.seq,
        outcome: "confirm",
        action: proposed.action ?? null,
        target: proposed.target != null ? String(proposed.target) : null,
        confirmed: true,
        at,
      });
      const record = await (async () => {
        pending = null;
        executingConfirmed = true;
        try {
          return await executor.execute({
            decision,
            frame: frameView,
            confirmed: true,
            signal: abortController.signal,
            isAborted: () => abortReason !== null,
          });
        } finally {
          executingConfirmed = false;
        }
      })();
      if (executedRecord(record)) {
        await noteCursorAfterAction(proposed.action ?? decision.action);
      }
      captureShellResult(record);
      clearChannelFiles();
      const attempt = recordAttempt(record, entry, frame, state, at, {
        actionAttempt: true,
      });
      if (abortReason) {
        finish("stopped_by_owner", abortReason);
        return snapshot();
      }
      if (
        record?.reason === "screen_locked" ||
        entry.refusal === "screen_locked"
      ) {
        finish("stopped_by_owner", "screen_locked");
        return snapshot();
      }
      if (attempt.refused && refusalLimitReached(at, entry.refusal)) {
        return snapshot();
      }
      return snapshot();
    }

    // 4. Normal deciding on the fresh frame. A previous shell result travels
    //    with the state so the next decision can see command output.
    let raw;
    try {
      const decideState = {
        ...state,
        ...(lastShellResult ? { lastShellResult } : {}),
        ...(recentActions.length ? { recentActions } : {}),
      };
      const decideInput = {
        goal,
        state: decideState,
        frame: frameView,
        signal: abortController.signal,
      };
      if (guidanceNotes.length > 0) decideInput.ownerNotes = [...guidanceNotes];
      raw = await decide(decideInput);
    } catch (err) {
      if (abortReason) {
        finish("stopped_by_owner", abortReason);
        return snapshot();
      }
      finish("error", "decide_error", {
        error: { reason: "decide_error", message: String(err?.message ?? err) },
      });
      return snapshot();
    }
    if (abortReason) {
      finish("stopped_by_owner", abortReason);
      return snapshot();
    }
    const wrapped = isObject(raw) && isObject(raw.decision);
    const decision = wrapped ? raw.decision : raw;
    const decideResult = wrapped && isObject(raw.result) ? raw.result : null;
    lastDecideMeta = {
      provider:
        nonEmptyString(decision.provider) ??
        nonEmptyString(decideResult?.provider) ??
        null,
      model:
        nonEmptyString(decision.model) ??
        nonEmptyString(decideResult?.model) ??
        null,
      plannerVlm:
        decision.reason === "planner_vlm" ||
        decideResult?.usedVlm === true ||
        (nonEmptyString(decision.model) !== null &&
          !/^jev/i.test(String(decision.model))),
    };
    if (
      !isObject(decision) ||
      typeof decision.action !== "string" ||
      !decision.action
    ) {
      pushStep({
        frameSeq: frame.seq,
        outcome: "error",
        at,
      });
      finish("error", "invalid_decision", {
        error: { reason: "invalid_decision" },
      });
      return snapshot();
    }
    let outcome =
      typeof decision.outcome === "string" && decision.outcome
        ? decision.outcome
        : "act";
    let normalized = { ...decision, outcome };

    // Stateless model calls see only screen state: stop deterministic
    // repetition of the same act over an unchanged screen before maxSteps.
    if (
      outcome === "act" &&
      [
        "click_element",
        "click_point",
        "key",
        "type_text",
        "open_app",
        "focus_window",
      ].includes(normalized.action)
    ) {
      const screenSig = stateHash({
        app: state?.app ?? null,
        window_title: state?.window_title ?? state?.windowTitle ?? null,
        elements: Array.isArray(state?.elements) ? state.elements : [],
        screenshot_sha:
          state?.screenshot?.sha256 ?? frame?.screenshot?.sha256 ?? null,
      });
      const lastNote = guidanceNotes[guidanceNotes.length - 1];
      const actSig = JSON.stringify([
        screenSig,
        typeof lastNote === "string" ? lastNote.slice(0, 80) : null,
        normalized.action ?? null,
        normalized.target ?? null,
        normalized.name ?? null,
        normalized.title ?? null,
        normalized.key ?? normalized.chord ?? null,
        normalized.text ?? null,
        normalized.command ?? null,
        normalized.afterKey ?? null,
        normalized.x ?? null,
        normalized.y ?? null,
      ]);
      if (actSig === lastStepSignature) {
        sameStepCount += 1;
      } else {
        lastStepSignature = actSig;
        sameStepCount = 1;
      }
      if (sameStepCount >= 3) {
        finish("needs_owner", "no_progress", {
          question: `I tried ${String(normalized.action).slice(0, 40)} repeatedly with no visible change on screen. What should I try differently for "${String(goal).slice(0, 120)}"?`,
        });
        return snapshot();
      }
      const stepCore = JSON.stringify([
        normalized.action ?? null,
        normalized.target ?? null,
        normalized.name ?? null,
        normalized.title ?? null,
        normalized.key ?? normalized.chord ?? null,
        normalized.text ?? null,
        normalized.command ?? null,
        normalized.x ?? null,
        normalized.y ?? null,
      ]);
      recentActSteps.push({ core: stepCore, screen: screenSig });
      if (recentActSteps.length > 4) recentActSteps.shift();
      if (
        recentActSteps.length === 4 &&
        recentActSteps[0].core === recentActSteps[2].core &&
        recentActSteps[1].core === recentActSteps[3].core &&
        recentActSteps[0].core !== recentActSteps[1].core &&
        recentActSteps[0].screen === recentActSteps[1].screen &&
        recentActSteps[1].screen === recentActSteps[2].screen &&
        recentActSteps[2].screen === recentActSteps[3].screen
      ) {
        finish("needs_owner", "no_progress", {
          question: `I kept alternating two steps with no visible change on screen. What should I try differently for "${String(goal).slice(0, 120)}"?`,
        });
        return snapshot();
      }
    }

    // An escalation that still carries a concrete proposal parks in the
    // confirmation mailbox instead of ending the run; only an escalation with
    // no proposal reaches the needs_owner branch.
    if (outcome === "escalate" && hasConcreteProposal(decision)) {
      outcome = "confirm";
      normalized = { ...normalized, outcome: "confirm" };
    }

    // run_shell is never silent: an act becomes a confirmation through the
    // channel with the exact command in the question and label, and without
    // an armed channel the action is refused.
    let forcedShellRefusal = null;
    if (outcome === "act" && normalized.action === "run_shell" && !yoloSafety) {
      const command = shellCommandOf(normalized);
      const shellEnabled = executor.shellEnabled !== false;
      if (shellEnabled && isValidShellCommand(command)) {
        if (!channel) {
          forcedShellRefusal = {
            reason: "shell_confirmation_unavailable",
            command,
          };
        } else {
          outcome = "confirm";
          normalized = {
            ...normalized,
            outcome: "confirm",
            action: "ask",
            reason: "shell_confirmation_required",
            proposed: { action: "run_shell", command },
            question: runShellQuestion(command),
          };
        }
      }
    }
    // YOLO default: ordinary shell runs unattended. Only critical shell
    // commands ask once through the channel; without an armed channel they
    // refuse once with a clear reason instead of looping on prompts.
    if (outcome === "act" && normalized.action === "run_shell" && yoloSafety) {
      const command = shellCommandOf(normalized);
      const shellEnabled = executor.shellEnabled !== false;
      if (shellEnabled && isValidShellCommand(command)) {
        const sp = shellCommandPolicy(command, loopSafetyPolicy);
        if (sp.action === "confirm") {
          if (!channel) {
            forcedShellRefusal = {
              reason: "critical_confirmation_unavailable",
              command,
            };
          } else {
            outcome = "confirm";
            normalized = {
              ...normalized,
              outcome: "confirm",
              action: "ask",
              reason: "critical_confirmation_required",
              proposed: { action: "run_shell", command },
              question: sp.question,
            };
          }
        }
      }
    }
    if (
      outcome === "confirm" &&
      normalized.proposed?.action === "run_shell" &&
      !channel
    ) {
      const command =
        typeof normalized.proposed.command === "string"
          ? normalized.proposed.command.trim()
          : shellCommandOf(normalized);
      if (executor.shellEnabled !== false && isValidShellCommand(command)) {
        forcedShellRefusal = {
          reason: "shell_confirmation_unavailable",
          command,
        };
      }
    }

    // launch_binary mirrors run_shell's never-silent rule: always asks the
    // owner through the channel with exact binary + args, refused without an
    // armed channel. Invalid parameter shapes fall through to executor refusal.
    let forcedLaunchRefusal = null;
    if (
      outcome === "act" &&
      normalized.action === "launch_binary" &&
      !yoloSafety
    ) {
      const parsedLaunch = validateLaunchBinaryParams({
        binary: normalized.binary,
        args: Array.isArray(normalized.args) ? normalized.args : [],
        cwd: normalized.cwd,
      });
      if (parsedLaunch.ok) {
        const lv = parsedLaunch.value;
        const preview = `Run binary: ${formatLaunchPreview(lv.binary, lv.args)}? Allow?`;
        if (!channel) {
          forcedLaunchRefusal = {
            binary: lv.binary,
            args: [...lv.args],
            cwd: lv.cwd ?? null,
          };
        } else {
          outcome = "confirm";
          normalized = {
            ...normalized,
            outcome: "confirm",
            action: "ask",
            reason: "launch_confirmation_required",
            proposed: {
              action: "launch_binary",
              binary: lv.binary,
              args: [...lv.args],
              ...(lv.cwd ? { cwd: lv.cwd } : {}),
            },
            question: preview,
          };
        }
      }
    }

    // YOLO default: ordinary binaries (e.g. emulators) launch directly.
    // Shell binaries route through run_shell (so stdout comes back to the
    // model and critical command rules apply). Only critical binaries ask.
    if (
      outcome === "act" &&
      normalized.action === "launch_binary" &&
      yoloSafety
    ) {
      const lvRaw = {
        binary: normalized.binary ?? normalized.proposed?.binary,
        args: Array.isArray(normalized.args)
          ? normalized.args
          : Array.isArray(normalized.proposed?.args)
            ? normalized.proposed.args
            : [],
        cwd: normalized.cwd ?? normalized.proposed?.cwd ?? undefined,
      };
      const lp = launchBinaryPolicy(lvRaw, loopSafetyPolicy);
      if (lp.shellCommand) {
        normalized = {
          ...normalized,
          action: "run_shell",
          command: lp.shellCommand,
          proposed: { action: "run_shell", command: lp.shellCommand },
        };
        const sp = shellCommandPolicy(lp.shellCommand, loopSafetyPolicy);
        if (sp.action === "confirm") {
          if (!channel) {
            forcedShellRefusal = {
              reason: "critical_confirmation_unavailable",
              command: lp.shellCommand,
            };
          } else {
            outcome = "confirm";
            normalized = {
              ...normalized,
              outcome: "confirm",
              action: "ask",
              reason: "critical_confirmation_required",
              proposed: { action: "run_shell", command: lp.shellCommand },
              question: sp.question,
            };
          }
        }
      } else if (lp.confirmable) {
        const lv = lp.params;
        if (!channel) {
          forcedLaunchRefusal = {
            binary: lv.binary,
            args: [...lv.args],
            cwd: lv.cwd ?? null,
            reason: "critical_confirmation_unavailable",
            question: lp.question,
          };
        } else {
          outcome = "confirm";
          normalized = {
            ...normalized,
            outcome: "confirm",
            action: "ask",
            reason: "critical_launch_confirmation_required",
            proposed: {
              action: "launch_binary",
              binary: lv.binary,
              args: [...lv.args],
              ...(lv.cwd ? { cwd: lv.cwd } : {}),
            },
            question: lp.question,
          };
        }
      }
    }
    // An unanswered question past its TTL is dropped before this decision.
    if (pending && pending.confirmed !== true && at > pending.expiresAt) {
      pending = null;
      clearChannelFiles();
    }

    summary.decisions++;
    const proposedNow = outcome === "confirm" ? proposalOf(normalized) : null;
    const confirmIdNow =
      outcome === "confirm" ? confirmIdFor(goal, frame.seq, proposedNow) : null;
    auditEntry(
      decisionAuditEntry(normalized, frame, state, at, {
        confirmId: confirmIdNow,
        result: decideResult,
      }),
    );

    if (forcedShellRefusal) {
      const entry = pushStep({
        frameSeq: frame.seq,
        outcome,
        action: normalized.action ?? null,
        target: normalized.target != null ? String(normalized.target) : null,
        question: normalized.question ?? null,
        confirmId: confirmIdNow,
        at,
      });
      let intentId = null;
      try {
        const preview = executor.plan(
          {
            ...normalized,
            outcome: "act",
            action: "run_shell",
            command: forcedShellRefusal.command,
          },
          { frame: frameView, goal },
        );
        intentId =
          (typeof preview?.intentId === "string" && preview.intentId) ||
          (typeof preview?.id === "string" && preview.id) ||
          null;
      } catch {
        intentId = null;
      }
      const record = {
        ok: false,
        refused: true,
        failed: false,
        safetyViolation: false,
        reason: forcedShellRefusal.reason,
        intentId,
        id: intentId,
        kind: "run_shell",
        action: "run_shell",
        target: null,
        text: null,
        effect: null,
        status: "refused",
        startedMs: at,
        at,
        params: { command: forcedShellRefusal.command },
        frameSeq: frame.seq,
        stateHash: stateHash(state),
      };
      const attempt = recordAttempt(record, entry, frame, state, at, {
        actionAttempt: true,
      });
      if (attempt.refused && refusalLimitReached(at, entry.refusal)) {
        return snapshot();
      }
      return snapshot();
    }

    if (forcedLaunchRefusal) {
      const entry = pushStep({
        frameSeq: frame.seq,
        outcome,
        action: "launch_binary",
        target: null,
        question:
          forcedLaunchRefusal.question ??
          `Run binary: ${formatLaunchPreview(forcedLaunchRefusal.binary, forcedLaunchRefusal.args)}? Allow?`,
        confirmId: confirmIdNow,
        at,
      });
      const params = {
        binary: forcedLaunchRefusal.binary,
        args: [...forcedLaunchRefusal.args],
        ...(forcedLaunchRefusal.cwd ? { cwd: forcedLaunchRefusal.cwd } : {}),
      };
      let intentId;
      try {
        const preview = executor.plan(
          { outcome: "act", action: "launch_binary", ...params },
          { frame: frameView, goal },
        );
        intentId =
          (typeof preview?.intentId === "string" && preview.intentId) ||
          (typeof preview?.id === "string" && preview.id) ||
          null;
      } catch {
        intentId = null;
      }
      const record = {
        ok: false,
        refused: true,
        failed: false,
        safetyViolation: false,
        reason: forcedLaunchRefusal.reason ?? "launch_confirmation_unavailable",
        intentId,
        id: intentId,
        kind: "launch_binary",
        action: "launch_binary",
        target: null,
        text: null,
        effect: null,
        status: "refused",
        startedMs: at,
        at,
        params,
        frameSeq: frame.seq,
        stateHash: stateHash(state),
      };
      const attempt = recordAttempt(record, entry, frame, state, at, {
        actionAttempt: true,
      });
      if (attempt.refused && refusalLimitReached(at, entry.refusal)) {
        return snapshot();
      }
      return snapshot();
    }

    // Bounded keyboard/type/wait sequences and single waits execute through
    // runSequence with <=50ms abort slices; non-wait sub-steps still pass
    // through executor.execute (safety floor + sender) one by one.
    if (
      outcome === "act" &&
      (normalized.action === "sequence" || normalized.action === "wait")
    ) {
      const headerEntry = pushStep({
        frameSeq: frame.seq,
        outcome: "act",
        action: normalized.action,
        target: null,
        at,
      });
      let lastExecutedRecord = null;
      let lastExecutedAttemptSeq = null;
      let executedSubSteps = 0;
      const rawSteps =
        normalized.action === "wait"
          ? [
              {
                kind: "wait",
                ms: Number(
                  normalized.delayMs ?? normalized.proposed?.delayMs ?? 500,
                ),
              },
            ]
          : Array.isArray(normalized.steps)
            ? normalized.steps
            : Array.isArray(normalized.proposed?.steps)
              ? normalized.proposed.steps
              : [];
      const seqResult = await runSequence(rawSteps, {
        maxAbortSliceMs: 50,
        stopOnError: true,
        sleepImpl: (ms) => sleepBetweenSteps(ms),
        shouldAbort: () =>
          abortReason
            ? { abort: true, reason: abortReason }
            : { abort: false, reason: null },
        executeSubStep: async (step, subIndex) => {
          if (!isObject(step)) return { ok: false, reason: "invalid_sub_step" };
          const salt = `seq-${++sequenceSaltCounter}-${subIndex ?? 0}`;
          const seqElementId = step.target ?? step.element_id ?? null;
          const seqTargetElement =
            step.kind === "click_element" && seqElementId != null
              ? (Array.isArray(state.elements) ? state.elements : []).find(
                  (el) => el && String(el.id) === String(seqElementId),
                )
              : null;
          const seqBbox = seqTargetElement?.bbox;
          // Inside a sequence SwiftUI/canvas views re-render after every
          // click, shifting child indices. Click the frame-known bbox center
          // instead of resolving an index path against a shifted tree.
          const usePointForClick =
            step.kind === "click_element" &&
            Array.isArray(seqBbox) &&
            seqBbox.length === 4 &&
            seqBbox.every((n) => Number.isFinite(Number(n))) &&
            Number(seqBbox[2]) > 0 &&
            Number(seqBbox[3]) > 0;
          const seqPid =
            Number.isInteger(state.target_pid) && state.target_pid > 1
              ? state.target_pid
              : null;
          const subDecision = usePointForClick
            ? {
                outcome: "act",
                action: "click_point",
                x: Math.round(Number(seqBbox[0]) + Number(seqBbox[2]) / 2),
                y: Math.round(Number(seqBbox[1]) + Number(seqBbox[3]) / 2),
                ...(seqPid ? { pid: seqPid } : {}),
                label: seqTargetElement.label ?? null,
                intentSalt: salt,
                reason: "sequence_substep",
              }
            : step.kind === "key"
              ? {
                  outcome: "act",
                  action: "key",
                  key: step.key,
                  ...(Number.isFinite(step.holdMs)
                    ? { holdMs: step.holdMs }
                    : {}),
                  intentSalt: salt,
                  reason: "sequence_substep",
                }
              : step.kind === "type_text"
                ? {
                    outcome: "act",
                    action: "type_text",
                    text: step.text,
                    ...(step.afterKey ? { afterKey: step.afterKey } : {}),
                    ...(step.target ? { target: step.target } : {}),
                    intentSalt: salt,
                    reason: "sequence_substep",
                  }
                : step.kind === "click_element"
                  ? {
                      outcome: "act",
                      action: "click_element",
                      target: step.target ?? step.element_id ?? null,
                      intentSalt: salt,
                      reason: "sequence_substep",
                    }
                  : null;
          if (!subDecision) {
            return { ok: false, reason: "unsupported_sub_step" };
          }
          const subRecord = await executor.execute({
            decision: subDecision,
            frame: frameView,
            signal: abortController.signal,
            isAborted: () => abortReason !== null,
          });
          const subEntry = pushStep({
            frameSeq: frame.seq,
            outcome: "act",
            action: subDecision.action,
            target: subDecision.target ?? null,
            subStep: true,
            at: now(),
          });
          if (
            subDecision.label &&
            subRecord.params &&
            !subRecord.params.label
          ) {
            subRecord.params = {
              ...subRecord.params,
              label: subDecision.label,
            };
          }
          const subAttempt = recordAttempt(
            subRecord,
            subEntry,
            frame,
            state,
            now(),
            {
              actionAttempt: true,
              skipVerify: true,
              skipRecent: true,
            },
          );
          if (executedRecord(subRecord)) {
            executedSubSteps += 1;
            lastExecutedRecord = subRecord;
            lastExecutedAttemptSeq = subAttempt?.attemptSeq ?? null;
          }
          if (
            (subDecision.action === "click_element" ||
              subDecision.action === "click_point") &&
            executedRecord(subRecord)
          ) {
            await sleepBetweenSteps(140);
          }
          return subRecord;
        },
      });
      if (abortReason || seqResult.aborted) {
        finish("stopped_by_owner", abortReason ?? "sequence_aborted");
        return snapshot();
      }
      if (
        Array.isArray(seqResult.subResults) &&
        seqResult.subResults.some((r) => r?.reason === "screen_locked")
      ) {
        finish("stopped_by_owner", "screen_locked");
        return snapshot();
      }
      // Record ONE summary attempt for the whole sequence/wait so recentActions
      // keeps the high-level trajectory instead of being flooded by sub-steps.
      // Sub-steps never verify individually; composite input sequences verify
      // once on the next frame. Pure waits mark executed and complete without
      // needing a screen change.
      const subLabels = rawSteps.map((st) => {
        if (!st || typeof st !== "object") return "?";
        if (st.kind === "wait") return `wait ${st.ms}ms`;
        if (st.kind === "type_text")
          return `type:${String(st.text ?? "").slice(0, 20)}`;
        if (st.kind === "key") return `key:${st.key}`;
        if (st.kind === "click_element") {
          const el = (state.elements ?? []).find(
            (e) => e && String(e.id) === String(st.target ?? st.element_id),
          );
          return `click:${el?.label ?? st.target ?? "?"}`;
        }
        return String(st.kind ?? "?");
      });
      const summaryRecord = {
        ok: !seqResult.failed,
        kind: normalized.action,
        action: normalized.action,
        status: seqResult.failed ? "failed" : "executed",
        ...(seqResult.failed
          ? {
              reason: String(seqResult.reason ?? "sequence_failed").slice(
                0,
                120,
              ),
            }
          : {}),
        params:
          normalized.action === "wait"
            ? { delayMs: rawSteps[0]?.ms ?? 500 }
            : {},
        sequenceSteps: subLabels,
      };
      recordAttempt(summaryRecord, headerEntry, frame, state, now(), {
        actionAttempt: true,
        skipVerify: true,
        stepIndex: steps.indexOf(headerEntry),
      });
      if (seqResult.failed || abortReason) {
        headerEntry.executed = executedSubSteps > 0;
      }
      if (!seqResult.failed && executedSubSteps > 0) {
        if (normalized.action === "sequence" && lastExecutedRecord) {
          pendingVerify = {
            record: lastExecutedRecord,
            stepIndex: steps.indexOf(headerEntry),
            state,
            frame,
            attemptSeq: null,
          };
        } else {
          applyVerify(
            {
              record: summaryRecord,
              stepIndex: steps.indexOf(headerEntry),
              attemptSeq: null,
            },
            { verified: true, reason: "no_os_effect" },
            now(),
          );
        }
      } else if (!seqResult.failed) {
        applyVerify(
          {
            record: summaryRecord,
            stepIndex: steps.indexOf(headerEntry),
            attemptSeq: null,
          },
          { verified: true, reason: "wait_completed" },
          now(),
        );
      }
      return snapshot();
    }

    if (outcome === "act") {
      const entry = pushStep({
        frameSeq: frame.seq,
        outcome: "act",
        action: decision.action,
        target: decision.target != null ? String(decision.target) : null,
        at,
      });
      const record = await executor.execute({
        decision: normalized,
        frame: frameView,
        signal: abortController.signal,
        isAborted: () => abortReason !== null,
      });
      if (executedRecord(record)) {
        await noteCursorAfterAction(normalized.action ?? decision.action);
      }
      captureShellResult(record);
      if (
        (normalized.action === "game_skill" ||
          normalized.action === "stop_game_skill") &&
        record?.effect?.handle
      ) {
        entry.skillHandle = String(record.effect.handle);
      }
      const result = recordAttempt(record, entry, frame, state, at, {
        actionAttempt: true,
      });
      if (abortReason) {
        finish("stopped_by_owner", abortReason);
        return snapshot();
      }
      if (
        record?.reason === "screen_locked" ||
        entry.refusal === "screen_locked"
      ) {
        finish("stopped_by_owner", "screen_locked");
        return snapshot();
      }
      if (result.refused && refusalLimitReached(at, entry.refusal)) {
        return snapshot();
      }
      return snapshot();
    }

    if (outcome === "stop") {
      const entry = pushStep({
        frameSeq: frame.seq,
        outcome: "stop",
        action: decision.action,
        target: decision.target != null ? String(decision.target) : null,
        at,
      });
      const record = await executor.execute({
        decision: normalized,
        frame: frameView,
      });
      recordAttempt(record, entry, frame, state, at, { actionAttempt: false });
      if (typeof decision.answer === "string" && decision.answer.trim()) {
        finalAnswer = decision.answer.trim();
      }
      finish("done", decision.reason ?? "stop");
      return snapshot();
    }

    if (outcome === "re-perceive") {
      const entry = pushStep({
        frameSeq: frame.seq,
        outcome: "re-perceive",
        action: decision.action,
        target: decision.target != null ? String(decision.target) : null,
        at,
      });
      const record = await executor.execute({
        decision: normalized,
        frame: frameView,
      });
      recordAttempt(record, entry, frame, state, at, { actionAttempt: false });
      return snapshot();
    }

    if (outcome === "escalate") {
      const escalateQuestion =
        normalized.question != null
          ? String(normalized.question)
          : "I need the owner's answer before continuing.";
      pushStep({
        frameSeq: frame.seq,
        outcome: "escalate",
        action: normalized.action,
        target: normalized.target != null ? String(normalized.target) : null,
        question: escalateQuestion,
        at,
      });
      consecutiveRefusals = 0;
      finish("needs_owner", normalized.reason ?? "needs_owner", {
        question: escalateQuestion,
      });
      return snapshot();
    }

    if (outcome === "confirm") {
      if (!channel && normalized.reason === "re_perceive_limit_confirm") {
        const limitQuestion =
          normalized.question != null
            ? String(normalized.question)
            : "The screen did not change. What should I do?";
        pushStep({
          frameSeq: frame.seq,
          outcome: "confirm",
          action: normalized.action ?? "ask",
          target: normalized.target != null ? String(normalized.target) : null,
          question: limitQuestion,
          confirmId: confirmIdNow,
          at,
        });
        consecutiveRefusals = 0;
        finish("needs_owner", "re_perceive_limit", {
          question: limitQuestion,
        });
        return snapshot();
      }
      const proposed = proposedNow ?? {};
      const targetElement = findElement(state, proposed.target);
      const confirmId = confirmIdNow ?? confirmIdFor(goal, frame.seq, proposed);
      const shellProposal =
        proposed.action === "run_shell" && typeof proposed.command === "string"
          ? proposed.command
          : null;
      let confirmQuestion =
        normalized.question != null
          ? String(normalized.question)
          : defaultQuestion(proposed);
      if (shellProposal && !confirmQuestion.includes(shellProposal)) {
        confirmQuestion = runShellQuestion(shellProposal);
      }
      const launchLabel =
        proposed.action === "launch_binary" &&
        typeof proposed.binary === "string"
          ? formatLaunchPreview(
              proposed.binary,
              Array.isArray(proposed.args) ? proposed.args : [],
            )
          : null;
      if (launchLabel && !confirmQuestion.includes(String(proposed.binary))) {
        confirmQuestion = `Run binary: ${launchLabel}? Allow?`;
      }
      const pendingEntry = {
        confirmId,
        question: confirmQuestion,
        proposed,
        reason: normalized.reason ?? null,
        frameSeq: frame.seq,
        stateHash: stateHash(state),
        decidedAt: at,
        expiresAt: at + ttl,
        confirmed: false,
        confirmedAt: null,
        label: shellProposal ?? launchLabel ?? targetElement?.label ?? null,
        provider:
          nonEmptyString(normalized.provider) ??
          nonEmptyString(decideResult?.provider),
        model:
          nonEmptyString(normalized.model) ??
          nonEmptyString(decideResult?.model),
        probabilities: normalizeProbabilities(normalized.probabilities),
      };
      if (channel) {
        try {
          clearAnswer(channel.dir);
          writePending(channel.dir, {
            runId: effectiveRunId,
            goal,
            confirmId: pendingEntry.confirmId,
            question: pendingEntry.question,
            proposed: channelProposal(pendingEntry),
            label: pendingEntry.label,
            frameSeq: pendingEntry.frameSeq,
            askedAt: pendingEntry.decidedAt,
            expiresAt: pendingEntry.expiresAt,
          });
        } catch (err) {
          pending = null;
          finish("error", "confirm_channel_error", {
            error: {
              reason: "confirm_channel_error",
              message: String(err?.message ?? err),
            },
          });
          return snapshot();
        }
      }
      pending = pendingEntry;
      summary.confirmationsAsked++;
      pushStep({
        frameSeq: frame.seq,
        outcome: "confirm",
        action: normalized.action ?? "ask",
        target: proposed.target != null ? String(proposed.target) : null,
        confirmed: false,
        question: pendingEntry.question,
        confirmId,
        at,
      });
      status = "awaiting_confirmation";
      reason = pendingEntry.reason ?? "confirmation_required";
      question = pendingEntry.question;
      return snapshot();
    }

    pushStep({
      frameSeq: frame.seq,
      outcome: String(outcome),
      action: decision.action,
      target: decision.target != null ? String(decision.target) : null,
      at,
    });
    finish("error", "unknown_outcome", {
      error: { reason: "unknown_outcome", outcome: String(outcome) },
    });
    return snapshot();
  }

  // Wait for the channel answer to the current question and fold it into the
  // same confirm(id, { ok }) lifecycle the in-process caller uses.
  async function waitForChannelAnswer() {
    const asked = pending;
    if (!asked || !channel) return;
    if (channel.onAwaiting) {
      try {
        channel.onAwaiting(clone(publicPending()));
      } catch (err) {
        pending = null;
        finish("error", "confirm_channel_error", {
          error: {
            reason: "confirm_channel_error",
            message: String(err?.message ?? err),
          },
        });
        return;
      }
    }
    const waitController = new AbortController();
    activeChannelWait = waitController;
    const onAbort = () => waitController.abort();
    if (abortController.signal.aborted) waitController.abort();
    else
      abortController.signal.addEventListener("abort", onAbort, {
        once: true,
      });
    let polled;
    try {
      polled = await pollAnswer({
        dir: channel.dir,
        confirmId: asked.confirmId,
        clock: channel.clock ?? clock,
        intervalMs: channel.pollMs,
        signal: waitController.signal,
        expiresAt: asked.expiresAt,
        keepAlive: channel.keepAlive,
      });
    } finally {
      abortController.signal.removeEventListener("abort", onAbort);
      if (activeChannelWait === waitController) activeChannelWait = null;
    }
    if (!pending || pending.confirmId !== asked.confirmId) {
      clearChannelFiles();
      return;
    }
    if (abortReason) {
      pending = null;
      clearChannelFiles();
      finish("stopped_by_owner", abortReason);
      return;
    }
    if (polled?.aborted === true) return;
    if (polled?.expired === true) {
      expirePending(now());
      return;
    }
    if (isObject(polled?.answer)) {
      confirm(asked.confirmId, { ok: polled.answer.ok === true });
      clearChannelFiles();
    }
  }

  async function run() {
    if (TERMINAL_STATUSES.has(status)) return snapshot();
    emitOverlay({ type: "active", goal });
    const loopStartedAt = now();
    while (true) {
      if (abortReason) {
        finish("stopped_by_owner", abortReason);
        break;
      }
      if (maxDurationMs > 0 && now() - loopStartedAt >= maxDurationMs) {
        finish("max_steps", "max_duration_ms");
        break;
      }
      if (status === "paused") {
        if (!(Number.isFinite(maxPauseMs) && maxPauseMs > 0)) {
          await waitForResume();
          continue;
        }
        const pausedFor = reason;
        let timer = null;
        const waited = await Promise.race([
          waitForResume().then(() => true),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(false), maxPauseMs);
            if (typeof timer.unref === "function") timer.unref();
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer);
        });
        if (abortReason) continue;
        if (status === "paused" && waited === false) {
          const limitResumes =
            Number.isInteger(maxPauseAutoResumes) && maxPauseAutoResumes >= 0
              ? maxPauseAutoResumes
              : 3;
          if (pauseAutoResumes < limitResumes) {
            pauseAutoResumes += 1;
            auditEntry({
              at: now(),
              type: "pause",
              reason: "pause_timeout_auto_resume",
              pauseReason: pausedFor ?? null,
              auto: true,
            });
            resume();
          } else {
            finish("needs_owner", "pause_timeout");
            break;
          }
        }
        continue;
      }
      if (status === "running") {
        await step();
        if (status === "running" && !abortReason && stepIntervalMs > 0) {
          await sleepBetweenSteps(stepIntervalMs);
        }
        continue;
      }
      if (status === "awaiting_confirmation" && channel && pending) {
        await waitForChannelAnswer();
        if (abortReason) break;
        if (status === "awaiting_confirmation") break;
        continue;
      }
      break;
    }
    return snapshot();
  }

  /**
   * Stop the run from outside, e.g. the owner's spoken stop: a boundary
   * await in flight returns and no further action is executed, a channel
   * wait is woken, and a pending confirmation is cleared and audited as
   * declined. Returns a plain result and never throws.
   */
  function abort(rawReason = "owner_abort") {
    const label = nonEmptyString(rawReason) ?? "owner_abort";
    if (TERMINAL_STATUSES.has(status)) {
      return { ok: false, reason: "loop_finished", status };
    }
    abortReason = label;
    abortController.abort();
    wakePauseWaiter();
    if (pending) {
      const aborted = pending;
      pending = null;
      if (aborted.confirmed !== true) {
        auditEntry({
          at: now(),
          type: "confirm",
          id: aborted.confirmId,
          accepted: false,
          frameSeq: aborted.frameSeq,
          reason: label,
        });
      }
      clearChannelFiles();
    }
    finish("stopped_by_owner", label);
    return { ok: true, status, reason: label };
  }

  /**
   * Answer the pending confirmation. ok:true arms the one-shot confirmation
   * of the stored proposal (expiresAt = now + ttl); ok:false records a
   * refusal, clears the question and resumes deciding within the
   * consecutive-refusal budget. A wrong id, an already answered question or
   * an expired one is refused without executing.
   */
  function confirm(confirmId, { ok } = {}) {
    if (TERMINAL_STATUSES.has(status)) {
      return { ok: false, reason: "loop_finished", status };
    }
    if (!pending) {
      return { ok: false, reason: "no_pending_confirmation" };
    }
    if (confirmId !== pending.confirmId) {
      return {
        ok: false,
        reason: "confirmation_mismatch",
        expected: pending.confirmId,
      };
    }
    const at = now();
    if (at > pending.expiresAt) {
      return expirePending(at);
    }
    if (pending.confirmed === true) {
      return {
        ok: false,
        reason: "already_confirmed",
        confirmId: pending.confirmId,
      };
    }
    if (ok !== true) {
      const declined = pending;
      pending = null;
      auditEntry({
        at,
        type: "confirm",
        id: declined.confirmId,
        accepted: false,
        frameSeq: declined.frameSeq,
      });
      auditEntry({
        at,
        type: "refused",
        intentId: declined.confirmId,
        kind: declined.proposed?.action ?? null,
        reason: "owner_declined",
        frameSeq: declined.frameSeq,
        safetyViolation: false,
        confirmId: declined.confirmId,
        params: { ...declined.proposed },
        label: declined.label ?? null,
      });
      for (let i = steps.length - 1; i >= 0; i--) {
        const step = steps[i];
        if (
          step.confirmId === declined.confirmId &&
          step.outcome === "confirm"
        ) {
          step.refusal = "owner_declined";
          break;
        }
      }
      summary.refused++;
      consecutiveRefusals++;
      status = "running";
      reason = null;
      question = null;
      clearChannelFiles();
      refusalLimitReached(at, "owner_declined");
      return {
        ok: true,
        confirmed: false,
        status,
        ...(status === "error" ? { reason: "consecutive_refusals" } : {}),
      };
    }
    pending.confirmed = true;
    pending.confirmedAt = at;
    pending.expiresAt = at + ttl;
    status = "running";
    reason = null;
    question = null;
    return {
      ok: true,
      confirmed: true,
      confirmId: pending.confirmId,
      expiresAt: pending.expiresAt,
    };
  }

  // The element label is kept on the pending record for redaction, and the
  // decider identity and probabilities for the confirmed audit entry; neither
  // is part of the public question shape.
  function publicPending() {
    if (!pending) return null;
    const {
      label: _label,
      provider: _provider,
      model: _model,
      probabilities: _probabilities,
      ...rest
    } = pending;
    return rest;
  }

  function snapshot() {
    const last = steps.length > 0 ? steps[steps.length - 1] : null;
    const lastAction = last
      ? last.target != null
        ? `${last.action} ${last.target}`
        : last.action
      : null;
    return clone({
      goal,
      status,
      reason,
      question,
      ...(finalAnswer ? { answer: finalAnswer } : {}),
      lastAction,
      pending: publicPending(),
      steps,
      summary: {
        ...summary,
        steps: steps.length,
        ...(guidanceNotes.length > 0 ? { guidance: [...guidanceNotes] } : {}),
      },
      error,
      limits: { ...limit },
      paused: status === "paused",
      ...(status === "paused" && reason ? { pauseReason: reason } : {}),
      ...(status === "paused" && reason === "user_takeover"
        ? { userTakeover: true }
        : {}),
    });
  }

  return {
    goal,
    step,
    runStep: step,
    run,
    confirm,
    abort,
    steer,
    pause,
    resume,
    result: () => snapshot(),
    get status() {
      return status;
    },
    get pending() {
      return pending ? clone(publicPending()) : null;
    },
    get limits() {
      return { ...limit };
    },
  };
}
