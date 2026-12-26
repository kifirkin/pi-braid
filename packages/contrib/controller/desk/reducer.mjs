// Pure state reducer for the standalone Controller Desk. The module has no DOM
// or network access so node tests can drive every transition directly and the
// browser app stays a thin render layer over reduce().
export const MAX_EVENTS = 100;

export function createInitialState() {
  return {
    connection: "connecting",
    snapshotLoaded: false,
    status: null,
    activeRun: null,
    queue: [],
    pendingConfirm: null,
    voice: null,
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
  return state;
}

export function reduce(state, action) {
  if (!isObject(action)) return state;
  if (action.type === "snapshot") {
    const snapshot = isObject(action.snapshot) ? action.snapshot : {};
    const cursor = isObject(snapshot.eventsCursor) ? snapshot.eventsCursor : {};
    return {
      ...state,
      connection: "connected",
      snapshotLoaded: true,
      status: snapshot.status ?? null,
      activeRun: snapshot.activeRun ?? null,
      queue: normalizeQueue(snapshot.queue),
      pendingConfirm: snapshot.pendingConfirm ?? null,
      voice: snapshot.voice ?? null,
      eventsCursor: {
        lastSeq: Number.isInteger(cursor.lastSeq) ? cursor.lastSeq : 0,
        oldestSeq: Number.isInteger(cursor.oldestSeq) ? cursor.oldestSeq : 1,
      },
      needsSnapshot: false,
      error: null,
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
