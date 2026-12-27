// Pure view-model reducer for the floating controller capsule. It takes one
// snapshot of the daemon state (voice status, active run, pending confirmation,
// last settled run) and returns a small deterministic JSON object that the
// Swift renderer and the bridge consume. No I/O, no timers, no clock reads:
// callers pass nowMs, so every branch is directly testable.
//
// State priority, highest first:
//   confirm > takeover > working > voice_error > voice states > ready.
// The confirm card wins over every other surface because an unread question
// that expires unacted is the failure this module exists to prevent.

/** Intent strings the capsule may send back to the bridge. */
export const CAPSULE_COMMANDS = Object.freeze([
  "toggle_voice",
  "disconnect_voice",
  "stop_action",
  "fold",
  "unfold",
  "allow",
  "deny",
  "resume",
  "open_desk",
]);

/** Default bubble lifetime in ms when the caller passes none. */
export const DEFAULT_BUBBLE_TTL_MS = 6000;

/** Statuses that mean a run has settled and is no longer active. */
const TERMINAL_RUN_STATUSES = new Set([
  "done",
  "completed",
  "needs_owner",
  "max_steps",
  "stopped_by_owner",
  "error",
  "failed",
  "aborted",
]);

/** Statuses that mark an active run the capsule should show. */
const ACTIVE_RUN_STATUSES = new Set([
  "running",
  "paused",
  "awaiting_confirmation",
]);

/** Documented controller reason strings mapped to human phrases. */
const REASON_PHRASES = Object.freeze({
  user_takeover: "Paused: you moved the mouse",
  user_esc_stop: "Stopped with Escape",
  no_resolvable_target: "Could not find the target on screen",
  open_app_name_missing: "App name missing",
  owner_declined: "You declined",
  withdrawn_by_steer: "Cancelled by your new instruction",
  max_steps_reached: "Step limit reached",
  max_steps: "Step limit reached",
  consecutive_refusals: "Too many unclear steps",
  done: "Done",
  confirmation_expired: "Confirmation expired",
  needs_owner: "Needs your input",
  shell_confirmation_unavailable: "Confirmation unavailable",
  stopped_by_owner: "Stopped",
  screen_locked: "Screen is locked",
  re_perceive_limit: "Screen did not change",
});

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value) {
  if (typeof value !== "string") return "";
  return value.trim();
}

function firstString(...values) {
  for (const value of values) {
    const text = nonEmptyString(value);
    if (text) return text;
  }
  return "";
}

function firstFiniteNumber(...values) {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}

function epochMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function collapse(text) {
  return String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Collapse whitespace and bound to max characters, ASCII ellipsis. */
function clipText(text, max) {
  const clean = collapse(text);
  if (!Number.isFinite(max) || max <= 0) return "";
  if (clean.length <= max) return clean;
  if (max <= 3) return clean.slice(0, max);
  return `${clean.slice(0, max - 3).trimEnd()}...`;
}

function mapReasonKnown(reason) {
  if (typeof reason !== "string") return "";
  const key = reason.trim();
  if (!key) return "";
  if (Object.prototype.hasOwnProperty.call(REASON_PHRASES, key)) {
    return REASON_PHRASES[key];
  }
  return "";
}

/**
 * Map a controller reason string to a human sentence-case phrase. Known codes
 * come from the lookup table; an unknown code is humanized by replacing
 * underscores and lowercasing, so no snake_case identifier reaches the owner.
 * Non-string or empty input returns an empty string.
 */
export function formatCapsuleReason(reason) {
  const known = mapReasonKnown(reason);
  if (known) return known;
  if (typeof reason !== "string") return "";
  const humanized = reason
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return humanized;
}

function normalizeRun(input) {
  const raw = isObject(input.run)
    ? input.run
    : isObject(input.activeRun)
      ? input.activeRun
      : isObject(input.activeSession)
        ? input.activeSession
        : isObject(input.voice?.activeSession)
          ? input.voice.activeSession
          : null;
  if (!raw) return null;
  const status = firstString(raw.status) || "running";
  if (TERMINAL_RUN_STATUSES.has(status)) return null;
  if (!ACTIVE_RUN_STATUSES.has(status)) return null;
  const stepCount = firstFiniteNumber(raw.stepCount, raw.steps, raw.stepsCount);
  const pauseReason = firstString(raw.pauseReason, raw.pause_reason);
  const reason = firstString(raw.reason);
  const userTakeover =
    raw.userTakeover === true ||
    raw.user_takeover === true ||
    pauseReason === "user_takeover" ||
    reason === "user_takeover";
  return {
    runId: firstString(raw.runId, raw.id) || null,
    status,
    goal: nonEmptyString(raw.goal),
    lastAction: firstString(raw.lastAction, raw.action),
    stepCount: stepCount !== null && stepCount > 0 ? Math.trunc(stepCount) : 0,
    paused: raw.paused === true,
    pauseReason: pauseReason || null,
    userTakeover,
    reason: reason || null,
  };
}

function normalizePending(input) {
  const raw = isObject(input.pendingConfirm) ? input.pendingConfirm : null;
  if (!raw) return null;
  const confirmId = nonEmptyString(raw.confirmId);
  if (!confirmId) return null;
  const proposed = isObject(raw.proposed) ? raw.proposed : {};
  const params = isObject(raw.params) ? raw.params : {};
  const action = firstString(raw.action, proposed.action, params.action);
  const command = firstString(raw.command, proposed.command, params.command);
  const label = firstString(raw.label, params.label);
  const question = firstString(raw.question);
  const summary = firstString(raw.summary, raw.describe);
  const text = firstString(
    raw.text,
    proposed.text,
    params.text,
    raw.title,
    proposed.title,
  );
  const target = firstString(
    raw.target,
    proposed.target,
    params.target,
    params.name,
    proposed.name,
  );
  const afterKey = firstString(
    raw.afterKey,
    proposed.afterKey,
    params.afterKey,
  );
  const expiresAtMs = firstFiniteNumber(
    raw.expiresAtMs,
    raw.expiresAt,
    raw.expires_at,
  );
  let fullDetail = summary || question;
  if (!fullDetail) {
    if (action === "run_shell" || (command && !action)) {
      fullDetail = `Run shell command: ${command || label || text}`;
    } else if (action === "type_text" && text) {
      fullDetail = afterKey
        ? `Type "${text}" then press ${afterKey}`
        : `Type text: ${text}`;
    } else if (action) {
      const detailParts = [action];
      if (target) detailParts.push(`on ${target}`);
      const body = label || text || command;
      fullDetail = body
        ? `Confirm ${detailParts.join(" ")}: ${body}`
        : `Confirm ${detailParts.join(" ")}`;
    } else if (label) {
      fullDetail = label;
    } else if (text) {
      fullDetail = text;
    } else if (command) {
      fullDetail = `Run shell command: ${command}`;
    }
  }
  if (!fullDetail) fullDetail = "Confirmation required";
  const full = String(fullDetail).trim();
  const detail = clipText(full, 180);
  const goal = nonEmptyString(raw.goal);
  return {
    confirmId,
    action,
    fullDetail: full,
    detail,
    tooltip: goal ? clipText(`${full} (goal: ${goal})`, 600) : full,
    expiresAtMs,
  };
}

function formatWorkingLabel(run, maxLabelChars) {
  const source = run.lastAction || run.goal || "Working";
  return clipText(source, maxLabelChars);
}

function computeBubble(input, nowMs, ttlMs) {
  const raw = isObject(input.lastOutcome)
    ? input.lastOutcome
    : isObject(input.lastRun)
      ? input.lastRun
      : null;
  if (!raw) return null;
  const finishedAtMs =
    firstFiniteNumber(
      raw.finishedAtMs,
      raw.finishedAt,
      raw.settledAt,
      raw.completedAt,
    ) ??
    epochMs(raw.finishedAt ?? raw.settledAt ?? raw.finishedAtMs) ??
    0;
  const ageMs = nowMs - finishedAtMs;
  if (ageMs >= ttlMs) return null;
  const status = firstString(raw.status).toLowerCase();
  const answer = firstString(raw.answer, raw.text);
  const question = firstString(raw.question);
  const reasonPhrase = mapReasonKnown(raw.reason);
  const key =
    firstString(raw.runId, raw.id) ||
    `outcome-${finishedAtMs}-${status || "settled"}`;
  let tone;
  let text;
  if (status === "done" || status === "completed") {
    tone = "ok";
    text = answer || "Done.";
  } else if (status === "needs_owner" || status === "awaiting_confirmation") {
    tone = "warn";
    text = question || formatCapsuleReason(raw.reason) || "Needs your input";
  } else if (status === "failed" || status === "error") {
    tone = "error";
    text =
      reasonPhrase ||
      formatCapsuleReason(raw.reason) ||
      question ||
      "Run failed";
  } else if (status === "stopped_by_owner") {
    tone = "warn";
    text = formatCapsuleReason(raw.reason) || question || "Stopped";
  } else if (status === "max_steps") {
    tone = "warn";
    text = formatCapsuleReason(raw.reason) || question || "Step limit reached";
  } else {
    tone = answer ? "ok" : "warn";
    text =
      answer || formatCapsuleReason(raw.reason) || question || "Run settled";
  }
  return {
    tone,
    text: clipText(text, 140),
    key,
    ttlMs,
  };
}

function confirmableNow(pending, nowMs) {
  if (!pending) return null;
  const ttlSeconds =
    pending.expiresAtMs !== null && Number.isFinite(pending.expiresAtMs)
      ? Math.max(0, Math.ceil((pending.expiresAtMs - nowMs) / 1000))
      : null;
  return { ...pending, ttlSeconds };
}

/**
 * Compute the capsule view model from one state snapshot. The input is never
 * mutated. `folded` is honored except for confirm and takeover, which stay
 * expanded so a hidden Allow button can never strand a paused run.
 */
export function computeCapsuleState(input = {}) {
  const src = isObject(input) ? input : {};
  const nowMs =
    typeof src.nowMs === "number" && Number.isFinite(src.nowMs) ? src.nowMs : 0;
  const maxLabelChars =
    typeof src.maxLabelChars === "number" &&
    Number.isFinite(src.maxLabelChars) &&
    src.maxLabelChars > 3
      ? Math.trunc(src.maxLabelChars)
      : 36;
  const bubbleTtlMs =
    typeof src.bubbleTtlMs === "number" &&
    Number.isFinite(src.bubbleTtlMs) &&
    src.bubbleTtlMs > 0
      ? src.bubbleTtlMs
      : DEFAULT_BUBBLE_TTL_MS;
  const foldedRequested = src.folded === true;
  const voice = isObject(src.voice) ? src.voice : {};
  const voiceRunning = voice.running === true;
  const voiceListening = voice.listening === true;
  const connection = nonEmptyString(voice.connection) || null;
  const listeningReason = nonEmptyString(voice.listeningReason) || null;
  const lastReplyText = firstString(voice.lastReply?.text);
  const run = normalizeRun(src);
  const pending = confirmableNow(normalizePending(src), nowMs);

  let state = "ready";
  let label = "Ready";
  let sublabel = "";
  let detail = "";
  let fullDetail = "";
  let activeButtons = ["toggle_voice"];
  let badgeTone = "neutral";
  let confirmId = null;
  let expiresAtMs = null;

  if (pending) {
    state = "confirm";
    label = "Confirm action";
    detail = pending.detail;
    fullDetail = pending.tooltip;
    sublabel =
      pending.ttlSeconds !== null ? `Expires ${pending.ttlSeconds}s` : "";
    activeButtons = ["allow", "deny", "fold"];
    badgeTone = "blue";
    confirmId = pending.confirmId;
    expiresAtMs = pending.expiresAtMs;
  } else if (run && run.userTakeover) {
    state = "takeover";
    label = "You have control";
    sublabel = "Paused";
    detail = "Agent paused while you use the computer. Resume to continue.";
    fullDetail = run.goal || detail;
    activeButtons = ["resume", "stop_action"];
    badgeTone = "blue";
  } else if (run && run.status !== "awaiting_confirmation") {
    state = "working";
    label = formatWorkingLabel(run, maxLabelChars);
    sublabel = run.stepCount > 0 ? `Step ${run.stepCount}` : "";
    detail = clipText(run.goal || label, 180);
    fullDetail = run.goal || run.lastAction || label;
    activeButtons = foldedRequested
      ? ["stop_action", "unfold"]
      : ["stop_action", "fold"];
    badgeTone = "blue";
  } else if (run && run.status === "awaiting_confirmation") {
    state = "working";
    label = formatWorkingLabel(run, maxLabelChars);
    sublabel = run.stepCount > 0 ? `Step ${run.stepCount}` : "";
    detail = "Waiting for confirmation";
    fullDetail = run.goal || label;
    activeButtons = foldedRequested
      ? ["stop_action", "unfold"]
      : ["stop_action", "fold"];
    badgeTone = "blue";
  } else if (
    voice.running === false &&
    (/^voice error/i.test(lastReplyText) ||
      listeningReason === "child_exit" ||
      listeningReason === "child_liveness_stale")
  ) {
    state = "voice_error";
    label = "Voice stopped";
    sublabel = "Tap mic to restart";
    detail = "Voice stopped. Tap to restart.";
    fullDetail = lastReplyText || detail;
    activeButtons = ["toggle_voice"];
    badgeTone = "error";
  } else if (voiceRunning) {
    if (voiceListening) {
      if (listeningReason === "idle_sleep") {
        state = "listening_local";
        label = "Mic listening";
        sublabel = "Cloud asleep";
        detail = "Local mic listening; cloud voice asleep";
        fullDetail = detail;
        activeButtons = ["disconnect_voice", "stop_action"];
        badgeTone = "mint";
      } else if (listeningReason === "mic_stall") {
        state = "voice_error";
        label = "Mic stalled";
        sublabel = "";
        detail = "Microphone stopped sending audio. Restart voice.";
        fullDetail = detail;
        activeButtons = ["toggle_voice"];
        badgeTone = "warn";
      } else if (listeningReason === "credit_floor") {
        state = "voice_error";
        label = "Voice credit limit";
        sublabel = "Paused";
        detail = "Voice paused at the credit floor.";
        fullDetail = detail;
        activeButtons = ["toggle_voice"];
        badgeTone = "warn";
      } else if (connection === "local") {
        state = "listening_local";
        label = "Listening";
        sublabel = "Local";
        detail =
          "Waveform disconnects voice. Stop action cancels current run only.";
        fullDetail = detail;
        activeButtons = ["disconnect_voice", "stop_action"];
        badgeTone = "mint";
      } else {
        state = "listening_cloud";
        label = "Voice live";
        sublabel = "Cloud";
        detail = "Cloud voice session active. Microphone audio is live.";
        fullDetail = detail;
        activeButtons = ["disconnect_voice", "stop_action"];
        badgeTone = "blue";
      }
    } else {
      state = "ready";
      label = "Voice on";
      sublabel = "Idle";
      detail = "Voice session on, microphone idle.";
      fullDetail = detail;
      activeButtons = ["disconnect_voice"];
      badgeTone = "neutral";
    }
  }

  let bubble = computeBubble(src, nowMs, bubbleTtlMs);
  if (state === "confirm") bubble = null;

  const effectiveFolded =
    foldedRequested && state !== "confirm" && state !== "takeover";

  return {
    state,
    label,
    sublabel,
    detail,
    fullDetail,
    activeButtons,
    confirmId,
    expiresAtMs,
    voiceRunning,
    badgeTone,
    bubble,
    folded: effectiveFolded,
  };
}
