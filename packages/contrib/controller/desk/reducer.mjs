// Pure state reducer for the standalone Controller Desk. The module has no DOM
// or network access so node tests can drive every transition directly and the
// browser app stays a thin render layer over reduce().
export const MAX_EVENTS = 100;
export const MAX_CHAT_MESSAGES = 200;

export function createInitialState() {
  return {
    connection: "connecting",
    snapshotLoaded: false,
    status: null,
    activeRun: null,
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

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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

function applyRunEvent(state, envelope) {
  const payload = isObject(envelope.payload) ? envelope.payload : {};
  const type = envelope.type;
  if (type === "run.started") {
    const goal = typeof payload.goal === "string" ? payload.goal : "";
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
        runId: payload.runId ?? envelope.runId ?? null,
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
    if (!state.activeRun) return state;
    return {
      ...state,
      activeRun: {
        ...state.activeRun,
        status:
          typeof payload.status === "string"
            ? payload.status
            : "stopped_by_owner",
        reason: payload.reason ?? state.activeRun.reason ?? null,
      },
    };
  }
  if (type === "run.settled" || type === "run.interrupted") {
    return { ...state, activeRun: null };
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
      snapshotLoaded: true,
      status: snapshot.status ?? null,
      activeRun: snapshot.activeRun ?? null,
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
