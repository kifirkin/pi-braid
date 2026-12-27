// Pure state reducer for the standalone Controller Desk. The module has no DOM
// or network access so node tests can drive every transition directly and the
// browser app stays a thin render layer over reduce().
export const MAX_EVENTS = 100;
export const MAX_CHAT_MESSAGES = 200;

export const CHAT_MODE_HINTS = {
  auto: "Auto: answers questions or runs desktop tasks.",
  chat: "Chat: talk only, never touches your Mac or desktop.",
  new: "Task: run as a desktop task (queues if one is already running).",
  steer: "Steer: guide the active run.",
};

export const VOICE_STATUS_LABELS = {
  listening: "Listening",
  listeningCloud: "Listening (cloud)",
  listeningLocal: "Listening locally",
  idle: "Idle",
  offline: "Offline",
  error: "Error",
  micOnVoiceAsleep: "Mic on, voice asleep",
  voiceAsleep: "Voice asleep",
  micStalled: "Mic stalled",
  creditLimit: "Voice credit limit",
  dailyLimit: "Voice daily limit",
  coolingDown: "Voice cooling down",
  paused: "Voice paused",
};

const PAUSED_VOICE_REASONS = {
  credit_floor: {
    label: VOICE_STATUS_LABELS.creditLimit,
    detail:
      "Fish credit is below the floor, so cloud voice is paused. Local mic stays available and voice resumes after a top-up.",
  },
  daily_budget: {
    label: VOICE_STATUS_LABELS.dailyLimit,
    detail:
      "The daily Fish spend cap is reached, so cloud voice is paused. Voice resumes when the cap resets or the limit is raised.",
  },
  max_session: {
    label: VOICE_STATUS_LABELS.coolingDown,
    detail:
      "The Fish session cap was reached and cloud voice is cooling down before it reconnects.",
  },
  credit_check_unavailable: {
    label: VOICE_STATUS_LABELS.paused,
    detail:
      "The Fish credit check is unavailable, so cloud voice is paused. Local mic stays available.",
  },
};

const VOICE_IDLE_DETAILS = {
  mic_stall:
    "The microphone stopped delivering audio. Restart voice if it does not recover.",
  mic_restart: "The microphone is restarting after a capture failure.",
  mic_stale: "The microphone has not delivered audio recently.",
  mic_starting: "Waiting for microphone audio.",
  model_loading:
    "The local speech model is still loading. Listening starts when it is ready.",
  shutdown: "Voice is shutting down.",
};

const ASLEEP_DETAIL =
  "Local mic is listening. Cloud voice is asleep and reconnects when you speak.";
const MIC_OFF_ASLEEP_DETAIL =
  "Cloud voice is asleep. The microphone is not delivering audio right now.";

export const CHAT_MODE_PLACEHOLDERS = {
  auto: "Ask or run a task...",
  chat: "Ask anything...",
  new: "Describe what to do",
  steer: "Steer the run...",
};

const REASON_LABELS = {
  owner_stop: "Stopped by you",
  no_progress: "Stopped: no visible progress",
  daemon_restart: "Controller restarted",
  daemon_stopping: "Controller stopping",
  expired: "Expired",
  approval_expired: "Approval expired",
  approval_denied: "Approval denied",
  denied: "Denied",
  approved: "Approved",
  timeout: "Timed out",
  timeout_exceeded: "Timed out",
  aborted: "Cancelled",
  interrupted: "Interrupted",
  session_error: "Session failed",
  session_start_failed: "Session could not start",
  queue_full: "Queue is full",
  no_active_run: "No active task",
  steer_unsupported: "Steering is not supported",
  steer_refused: "Steering was refused",
  text_required: "Text is required",
  text_too_long: "Text is too long",
  invalid_mode: "Unknown mode",
  done: "Finished",
  completed: "Finished",
};

const STATUS_LABELS = {
  idle: "Idle",
  starting: "Starting",
  running: "Running",
  paused: "Paused",
  awaiting_confirmation: "Needs approval",
  needs_owner: "Needs your answer",
  stopped_by_owner: "Stopped by you",
  stopped: "Stopped",
  done: "Finished",
  completed: "Finished",
  error: "Failed",
  failed: "Failed",
  interrupted: "Interrupted",
  stopping: "Stopping...",
};

const ACTION_LABELS = {
  click_element: "Click",
  click: "Click",
  type_text: "Type text",
  type: "Type",
  key_press: "Press key",
  keypress: "Press key",
  hotkey: "Press shortcut",
  launch_app: "Open app",
  open_app: "Open app",
  scroll: "Scroll",
  drag: "Drag",
  set_value: "Set value",
  select: "Select",
  close: "Close",
};

const MESSAGE_TAGS = {
  goal: "Task",
  steer: "Steer",
  control: "Control",
  new: "Task",
};

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function humanizeWords(value) {
  const text = String(value ?? "")
    .replace(/[._-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "";
  const lower = text.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

export function formatModeHint(mode) {
  return CHAT_MODE_HINTS[mode] ?? CHAT_MODE_HINTS.auto;
}

export function formatComposerPlaceholder(mode) {
  return CHAT_MODE_PLACEHOLDERS[mode] ?? CHAT_MODE_PLACEHOLDERS.auto;
}

export function humanizeReason(reason) {
  if (reason === null || reason === undefined) return "";
  const key = String(reason).trim().toLowerCase();
  if (!key) return "";
  if (REASON_LABELS[key]) return REASON_LABELS[key];
  return humanizeWords(key);
}

export function humanizeStatus(status) {
  if (status === null || status === undefined || status === "") return "Idle";
  const key = String(status).trim().toLowerCase();
  if (STATUS_LABELS[key]) return STATUS_LABELS[key];
  return humanizeWords(key);
}

export function formatLastResult(lastRun) {
  if (!isObject(lastRun)) return "";
  const statusText = humanizeStatus(lastRun.status);
  const reasonText = humanizeReason(lastRun.reason);
  let headline = statusText;
  if (reasonText) {
    const statusLower = statusText.toLowerCase();
    const reasonLower = reasonText.toLowerCase();
    if (reasonLower.startsWith(statusLower.split(" ")[0])) {
      headline = reasonText;
    } else if (
      reasonLower.includes(statusLower) ||
      statusLower.includes(reasonLower)
    ) {
      headline =
        reasonText.length >= statusText.length ? reasonText : statusText;
    } else {
      headline = `${statusText}: ${reasonText}`;
    }
  }
  const goal = typeof lastRun.goal === "string" ? lastRun.goal.trim() : "";
  return goal ? `${headline} - ${goal}` : headline;
}

export function formatRunStatus(activeRun, options = {}) {
  if (!isObject(activeRun)) return "Idle";
  const status =
    typeof activeRun.status === "string" ? activeRun.status : "running";
  if (status === "stopped_by_owner" || status === "stopped") return "Stopped";
  if (options.stopping === true) return "Stopping...";
  if (
    status === "awaiting_confirmation" ||
    (activeRun.pending !== null && activeRun.pending !== undefined)
  ) {
    return "Needs approval";
  }
  if (activeRun.paused === true) return "Paused";
  if (status === "error" || status === "failed") return "Failed";
  if (status === "running") return "Running";
  return humanizeStatus(status);
}

export function formatRunControlLabel(activeRun) {
  return isObject(activeRun) && activeRun.paused === true ? "Resume" : "Pause";
}

function voiceReason(voice) {
  return typeof voice.listeningReason === "string"
    ? voice.listeningReason.trim().toLowerCase()
    : "";
}

function voiceConnection(voice) {
  return typeof voice.connection === "string"
    ? voice.connection.trim().toLowerCase()
    : "";
}

function voiceErrorActive(voice, error) {
  if (error) return true;
  if (!isObject(voice)) return false;
  const replyText =
    typeof voice.lastReply?.text === "string" ? voice.lastReply.text : "";
  if (/^voice error/i.test(replyText)) return true;
  const reason = voiceReason(voice);
  return (
    voice.running !== true &&
    (reason === "child_exit" || reason === "child_liveness_stale")
  );
}

function resolveVoiceStatus(voice, error) {
  if (voiceErrorActive(voice, error)) {
    return {
      label: VOICE_STATUS_LABELS.error,
      tone: "error",
      detail:
        "Voice hit an error. Check the reply below, then restart voice if it does not recover.",
    };
  }
  if (!isObject(voice) || voice.running !== true) {
    return {
      label: VOICE_STATUS_LABELS.offline,
      tone: "neutral",
      detail: "Voice is off. Use Start voice to connect.",
    };
  }
  const reason = voiceReason(voice);
  const connection = voiceConnection(voice);
  const listening = voice.listening === true;
  const paused = PAUSED_VOICE_REASONS[reason];
  if (paused) {
    return { label: paused.label, tone: "warn", detail: paused.detail };
  }
  if (reason === "mic_stall") {
    return {
      label: VOICE_STATUS_LABELS.micStalled,
      tone: "warn",
      detail: VOICE_IDLE_DETAILS.mic_stall,
    };
  }
  if (reason === "idle_sleep") {
    if (listening) {
      return {
        label: VOICE_STATUS_LABELS.micOnVoiceAsleep,
        tone: "active",
        detail: ASLEEP_DETAIL,
      };
    }
    return {
      label: VOICE_STATUS_LABELS.voiceAsleep,
      tone: "active",
      detail: MIC_OFF_ASLEEP_DETAIL,
    };
  }
  if (listening) {
    if (connection === "idle") {
      return {
        label: VOICE_STATUS_LABELS.micOnVoiceAsleep,
        tone: "active",
        detail: ASLEEP_DETAIL,
      };
    }
    if (connection === "open") {
      return {
        label: VOICE_STATUS_LABELS.listeningCloud,
        tone: "ok",
        detail:
          "Cloud voice is live and billed per use. Use Stop voice to disconnect.",
      };
    }
    return {
      label: VOICE_STATUS_LABELS.listeningLocal,
      tone: "ok",
      detail:
        "Local microphone and local speech recognition are listening. No cloud voice socket is open.",
    };
  }
  if (connection === "idle") {
    return {
      label: VOICE_STATUS_LABELS.voiceAsleep,
      tone: "active",
      detail: MIC_OFF_ASLEEP_DETAIL,
    };
  }
  return {
    label: VOICE_STATUS_LABELS.idle,
    tone: "active",
    detail:
      VOICE_IDLE_DETAILS[reason] ??
      "Voice is connected but not listening right now.",
  };
}

export function formatVoiceStatusLabel(voice, { error = false } = {}) {
  return resolveVoiceStatus(voice, error).label;
}

export function formatVoiceStatusDetail(voice, { error = false } = {}) {
  return resolveVoiceStatus(voice, error).detail;
}

export function formatVoiceStatusTone(voice, { error = false } = {}) {
  return resolveVoiceStatus(voice, error).tone;
}

export function formatVoiceAge(at, now = Date.now()) {
  if (typeof at !== "string" || !at.trim()) return "";
  const parsed = Date.parse(at);
  if (!Number.isFinite(parsed)) return "";
  const seconds = Math.max(0, Math.round((now - parsed) / 1000));
  if (seconds < 1) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return `${hours}h ago`;
}

export function shortRunId(runId) {
  if (typeof runId !== "string") return "";
  const trimmed = runId.trim();
  return trimmed ? trimmed.slice(0, 10) : "";
}

export function describeEventSummary(envelope) {
  if (!isObject(envelope)) return "";
  const type = typeof envelope.type === "string" ? envelope.type : "";
  const payload = isObject(envelope.payload) ? envelope.payload : {};
  const goal = typeof payload.goal === "string" ? payload.goal : "";
  const status = typeof payload.status === "string" ? payload.status : "";
  const reason =
    payload.reason !== undefined && payload.reason !== null
      ? String(payload.reason)
      : "";
  if (type === "run.started") {
    return goal ? `Task started: ${goal}` : "Task started";
  }
  if (type === "run.queued") {
    const position = Number.isInteger(payload.position)
      ? ` (#${payload.position})`
      : "";
    return goal ? `Queued: ${goal}${position}` : `Queued a task${position}`;
  }
  if (type === "run.paused") return "Run paused";
  if (type === "run.resumed") return "Run resumed";
  if (type === "run.stopped") return "Stop requested";
  if (type === "run.settled") {
    const statusText = humanizeStatus(status || "done");
    const reasonText = reason ? ` (${humanizeReason(reason)})` : "";
    return `Task finished: ${statusText}${reasonText}`;
  }
  if (type === "run.interrupted") return "Run interrupted";
  if (type === "confirm.requested") return "Approval requested";
  if (type === "confirm.resolved") {
    let answered = "answered";
    if (payload.decision === "allow" || payload.ok === true) {
      answered = "allowed";
    } else if (payload.decision === "deny" || payload.ok === false) {
      answered = "denied";
    }
    return `Approval answered: ${answered}`;
  }
  if (type === "confirm.expired") return "Approval expired";
  if (type === "voice.state") {
    if (payload.running === true) {
      return payload.listening === true ? "Voice listening" : "Voice on";
    }
    return "Voice off";
  }
  if (type === "daemon.started") return "Daemon started";
  if (type === "daemon.stopping") return "Daemon stopping";
  if (type === "resync") return "Refreshing state";
  if (type === "chat.message") return "Message";
  return type ? humanizeWords(type) : "Event";
}

export function eventTone(envelope) {
  if (!isObject(envelope)) return "neutral";
  const type = typeof envelope.type === "string" ? envelope.type : "";
  const payload = isObject(envelope.payload) ? envelope.payload : {};
  if (type === "run.started" || type === "run.resumed") return "ok";
  if (
    type === "run.stopped" ||
    type === "run.interrupted" ||
    type === "daemon.stopping" ||
    type === "confirm.requested" ||
    type === "confirm.expired"
  ) {
    return "warn";
  }
  if (type === "confirm.resolved") {
    return payload.ok === false || payload.decision === "deny" ? "warn" : "ok";
  }
  if (type === "voice.state") {
    if (
      payload.reason === "voice_error" ||
      payload.reason === "voice_child_exit"
    )
      return "error";
    return payload.running === true ? "ok" : "neutral";
  }
  if (type === "run.settled") {
    const status = typeof payload.status === "string" ? payload.status : "done";
    if (status === "done" || status === "completed") return "ok";
    if (status === "error" || status === "failed") return "error";
    return "neutral";
  }
  return "neutral";
}

export function formatConfirmSummary(pending) {
  if (!isObject(pending)) return "";
  const proposed = isObject(pending.proposed) ? pending.proposed : {};
  const rawAction =
    typeof proposed.action === "string" && proposed.action
      ? proposed.action
      : "action";
  const action =
    ACTION_LABELS[rawAction.toLowerCase()] ?? humanizeWords(rawAction);
  const target =
    proposed.target !== undefined &&
    proposed.target !== null &&
    proposed.target !== ""
      ? String(proposed.target)
      : "";
  const label =
    typeof pending.label === "string" && pending.label ? pending.label : "";
  let text = action;
  if (target) text += ` on ${target}`;
  const baseWords = text.toLowerCase();
  const labelWords = label
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const labelAddsDetail =
    labelWords.length > 0 &&
    labelWords.some((word) => !baseWords.includes(word));
  if (
    label &&
    label.toLowerCase() !== action.toLowerCase() &&
    label !== target &&
    labelAddsDetail
  ) {
    text += ` (${label})`;
  }
  return text;
}

export function formatMessageTag(message) {
  if (!isObject(message)) return "";
  const kind =
    typeof message.kind === "string" ? message.kind.toLowerCase() : "";
  if (MESSAGE_TAGS[kind]) return MESSAGE_TAGS[kind];
  const mode =
    typeof message.mode === "string" ? message.mode.toLowerCase() : "";
  if (MESSAGE_TAGS[mode]) return MESSAGE_TAGS[mode];
  return "";
}

export function createInitialState() {
  return {
    connection: "connecting",
    authRequired: false,
    snapshotLoaded: false,
    status: null,
    activeRun: null,
    lastRun: null,
    queue: [],
    pendingConfirm: null,
    voice: null,
    chat: [],
    eventsCursor: { lastSeq: 0, oldestSeq: 1 },
    events: [],
    needsSnapshot: false,
    error: null,
  };
}

function normalizeQueue(queue) {
  if (!Array.isArray(queue)) return [];
  return queue
    .filter((item) => isObject(item))
    .map((item, index) => ({
      position: Number.isInteger(item.position) ? item.position : index + 1,
      goal: typeof item.goal === "string" ? item.goal : "",
      source: typeof item.source === "string" ? item.source : "unknown",
      enqueuedAt: typeof item.enqueuedAt === "number" ? item.enqueuedAt : null,
    }));
}

function appendEvent(events, envelope) {
  const next = [...events, envelope];
  return next.length > MAX_EVENTS ? next.slice(-MAX_EVENTS) : next;
}

function normalizeMessage(raw) {
  if (!isObject(raw)) return null;
  if (typeof raw.id !== "string" || !raw.id) return null;
  const role =
    raw.role === "user" || raw.role === "assistant" || raw.role === "system"
      ? raw.role
      : "system";
  const message = {
    id: raw.id,
    role,
    kind: typeof raw.kind === "string" ? raw.kind : "reply",
    text: typeof raw.text === "string" ? raw.text : "",
    at: typeof raw.at === "number" && Number.isFinite(raw.at) ? raw.at : null,
  };
  if (typeof raw.mode === "string") message.mode = raw.mode;
  if (raw.pending === true) message.pending = true;
  return message;
}

function normalizeChatList(rawMessages) {
  if (!Array.isArray(rawMessages)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of rawMessages) {
    const message = normalizeMessage(raw);
    if (!message || seen.has(message.id)) continue;
    seen.add(message.id);
    out.push(message);
  }
  return out.length > MAX_CHAT_MESSAGES ? out.slice(-MAX_CHAT_MESSAGES) : out;
}

function appendChatMessage(chat, raw) {
  const message = normalizeMessage(raw);
  if (!message) return chat;
  const existingIndex = chat.findIndex((item) => item.id === message.id);
  if (existingIndex >= 0) {
    const next = [...chat];
    next[existingIndex] = {
      ...next[existingIndex],
      ...message,
      pending: false,
    };
    if (next[existingIndex].pending === false)
      delete next[existingIndex].pending;
    return next;
  }
  if (message.role === "user") {
    const pendingIndex = chat.findIndex(
      (item) =>
        item.pending === true &&
        item.role === "user" &&
        item.text === message.text,
    );
    if (pendingIndex >= 0) {
      const next = [...chat];
      next[pendingIndex] = message;
      return next.length > MAX_CHAT_MESSAGES
        ? next.slice(-MAX_CHAT_MESSAGES)
        : next;
    }
  }
  const next = [...chat, message];
  return next.length > MAX_CHAT_MESSAGES
    ? next.slice(-MAX_CHAT_MESSAGES)
    : next;
}

function summarizeRun(base, payload, at) {
  const source = isObject(base) ? base : {};
  const body = isObject(payload) ? payload : {};
  const status =
    typeof body.status === "string" && body.status
      ? body.status
      : typeof source.status === "string" && source.status
        ? source.status
        : "done";
  const reason =
    body.reason !== undefined ? body.reason : (source.reason ?? null);
  return {
    runId:
      body.runId !== undefined && body.runId !== null
        ? body.runId
        : (source.runId ?? null),
    goal:
      typeof body.goal === "string" && body.goal
        ? body.goal
        : typeof source.goal === "string"
          ? source.goal
          : "",
    status,
    reason: reason === undefined ? null : reason,
    steps: Number.isInteger(body.steps)
      ? body.steps
      : Number.isInteger(source.steps)
        ? source.steps
        : 0,
    lastAction:
      typeof body.lastAction === "string"
        ? body.lastAction
        : typeof source.lastAction === "string"
          ? source.lastAction
          : null,
    question:
      typeof body.question === "string" && body.question
        ? body.question
        : typeof source.question === "string" && source.question
          ? source.question
          : null,
    at: typeof at === "number" ? at : null,
  };
}

function applyRunEvent(state, envelope) {
  const payload = isObject(envelope.payload) ? envelope.payload : {};
  const type = envelope.type;
  if (type === "run.started") {
    const goal = typeof payload.goal === "string" ? payload.goal : "";
    const runId = payload.runId ?? envelope.runId ?? null;
    if (runId && state.activeRun && state.activeRun.runId === runId) {
      // A replayed run.started for the run already on screen must not wipe the
      // live step count or last action the poll refreshed.
      return state;
    }
    let queue = state.queue;
    if (queue.length > 0 && queue[0].goal === goal) {
      queue = queue.slice(1).map((item, index) => ({
        ...item,
        position: index + 1,
      }));
    }
    return {
      ...state,
      queue,
      activeRun: {
        runId,
        goal,
        source: typeof payload.source === "string" ? payload.source : "unknown",
        startedAt: envelope.at,
        status: "running",
        reason: null,
        paused: false,
        steps: 0,
        lastAction: null,
        pending: null,
        question: null,
        auditPath:
          typeof payload.auditPath === "string" ? payload.auditPath : null,
      },
    };
  }
  if (type === "run.queued") {
    const item = {
      position: Number.isInteger(payload.position)
        ? payload.position
        : state.queue.length + 1,
      goal: typeof payload.goal === "string" ? payload.goal : "",
      source: typeof payload.source === "string" ? payload.source : "unknown",
      enqueuedAt: envelope.at,
    };
    return { ...state, queue: [...state.queue, item] };
  }
  if (type === "run.paused") {
    return state.activeRun
      ? { ...state, activeRun: { ...state.activeRun, paused: true } }
      : state;
  }
  if (type === "run.resumed") {
    return state.activeRun
      ? { ...state, activeRun: { ...state.activeRun, paused: false } }
      : state;
  }
  if (type === "run.stopped") {
    if (!state.activeRun) {
      if (state.lastRun) return state;
      const lastRun = summarizeRun(
        null,
        {
          status:
            typeof payload.status === "string"
              ? payload.status
              : "stopped_by_owner",
          reason: payload.reason ?? "owner_stop",
          goal: typeof payload.goal === "string" ? payload.goal : "",
        },
        envelope.at,
      );
      return { ...state, lastRun };
    }
    const status =
      typeof payload.status === "string" ? payload.status : "stopped_by_owner";
    const reason = payload.reason ?? state.activeRun.reason ?? null;
    const nextRun = { ...state.activeRun, status, reason };
    return {
      ...state,
      activeRun: nextRun,
      lastRun: summarizeRun(nextRun, { status, reason }, envelope.at),
    };
  }
  if (type === "run.settled") {
    const base = isObject(state.activeRun) ? state.activeRun : state.lastRun;
    const lastRun = summarizeRun(base, payload, envelope.at);
    return { ...state, activeRun: null, lastRun };
  }
  if (type === "run.interrupted") {
    const base = isObject(state.activeRun) ? state.activeRun : state.lastRun;
    const body = { ...payload };
    if (typeof body.status !== "string") body.status = "interrupted";
    const lastRun = summarizeRun(base, body, envelope.at);
    return { ...state, activeRun: null, lastRun };
  }
  if (type === "confirm.requested") {
    return {
      ...state,
      pendingConfirm: {
        confirmId: payload.confirmId ?? null,
        runId: payload.runId ?? envelope.runId ?? null,
        goal: typeof payload.goal === "string" ? payload.goal : "",
        proposed: isObject(payload.proposed) ? payload.proposed : {},
        label: payload.label ?? null,
        frameSeq: payload.frameSeq ?? null,
        askedAt: payload.askedAt ?? null,
        expiresAt: payload.expiresAt ?? null,
        expired: payload.expired === true,
      },
    };
  }
  if (type === "confirm.resolved" || type === "confirm.expired") {
    if (!state.pendingConfirm) return state;
    if (
      payload.confirmId &&
      state.pendingConfirm.confirmId &&
      payload.confirmId !== state.pendingConfirm.confirmId
    ) {
      return state;
    }
    return { ...state, pendingConfirm: null };
  }
  if (type === "voice.state") {
    const next = isObject(payload.voice) ? payload.voice : payload;
    if (!isObject(next)) return state;
    const voice = { ...next };
    delete voice.reason;
    return { ...state, voice };
  }
  if (type === "daemon.stopping") {
    return { ...state, connection: "offline" };
  }
  if (type === "chat.message") {
    const message = isObject(payload.message) ? payload.message : payload;
    return { ...state, chat: appendChatMessage(state.chat, message) };
  }
  return state;
}

export function reduce(state, action) {
  if (!isObject(action)) return state;
  if (action.type === "snapshot") {
    const snapshot = isObject(action.snapshot) ? action.snapshot : {};
    const cursor = isObject(snapshot.eventsCursor) ? snapshot.eventsCursor : {};
    const chatSnapshot = isObject(snapshot.chat)
      ? normalizeChatList(snapshot.chat.messages)
      : null;
    return {
      ...state,
      connection: "connected",
      authRequired: false,
      snapshotLoaded: true,
      status: snapshot.status ?? null,
      activeRun: snapshot.activeRun ?? null,
      lastRun: isObject(snapshot.lastRun)
        ? snapshot.lastRun
        : (state.lastRun ?? null),
      queue: normalizeQueue(snapshot.queue),
      pendingConfirm: snapshot.pendingConfirm ?? null,
      voice: snapshot.voice ?? null,
      chat: chatSnapshot === null ? state.chat : chatSnapshot,
      eventsCursor: {
        lastSeq: Number.isInteger(cursor.lastSeq) ? cursor.lastSeq : 0,
        oldestSeq: Number.isInteger(cursor.oldestSeq) ? cursor.oldestSeq : 1,
      },
      needsSnapshot: false,
      error: null,
    };
  }
  if (action.type === "auth.required") {
    return { ...state, authRequired: true };
  }
  if (action.type === "auth.clear" || action.type === "login") {
    return { ...state, authRequired: false };
  }
  if (action.type === "chat.snapshot") {
    return { ...state, chat: normalizeChatList(action.messages) };
  }
  if (action.type === "chat.pending") {
    const message = isObject(action.message) ? action.message : {};
    return {
      ...state,
      chat: appendChatMessage(state.chat, { ...message, pending: true }),
    };
  }
  if (action.type === "chat.clear-pending") {
    return {
      ...state,
      chat: state.chat.filter((message) => message.pending !== true),
    };
  }
  if (action.type === "sse.open") {
    return { ...state, connection: "connected", error: null };
  }
  if (action.type === "sse.error" || action.type === "sse.closed") {
    return { ...state, connection: "reconnecting" };
  }
  if (action.type === "error") {
    return { ...state, error: action.message ?? null };
  }
  if (action.type === "event") {
    const envelope = action.envelope;
    if (!isObject(envelope) || typeof envelope.type !== "string") return state;
    const next = appendEvent(state.events, envelope);
    const lastSeq = Number.isInteger(envelope.seq)
      ? Math.max(state.eventsCursor.lastSeq, envelope.seq)
      : state.eventsCursor.lastSeq;
    const cursor = { ...state.eventsCursor, lastSeq };
    const base = { ...state, events: next, eventsCursor: cursor };
    if (envelope.type === "resync") {
      return { ...base, needsSnapshot: true };
    }
    return applyRunEvent(base, envelope);
  }
  return state;
}
