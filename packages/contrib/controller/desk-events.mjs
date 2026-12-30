// Realtime desk event hub for the Skydive Cockpit: a bounded in-memory ring
// with monotonic sequence numbers plus a fan-out of SSE subscribers. The hub
// translates controller event-bus envelopes and live loop tap events into the
// desk namespace; nothing here is persisted to events.jsonl.
import {
  MAX_DESK_EVENTS,
  appendEvent,
  buildDeskSnapshot,
  formatSseFrame,
  normalizeDeskEvent,
} from "./desk-event-reducer.mjs";

export const DESK_PASSTHROUGH_TYPES = new Set([
  "run.started",
  "run.queued",
  "run.paused",
  "run.resumed",
  "run.stopped",
  "run.settled",
  "run.interrupted",
  "confirm.requested",
  "confirm.resolved",
  "confirm.expired",
  "planner.decision",
  "planner.error",
  "perceive.error",
  "action.executed",
  "verify.result",
  "telemetry.updated",
  "mission.updated",
  "takeover.changed",
  "safety.mode",
  "speed.changed",
]);

export const DESK_LOOP_TYPES = new Set([
  "planner.decision",
  "planner.error",
  "perceive.error",
  "action.executed",
  "verify.result",
  "run.phase",
  "telemetry.updated",
  "mission.updated",
]);

export function createDeskEventHub({
  maxEvents = MAX_DESK_EVENTS,
  maxClients = 16,
  now = () => Date.now(),
} = {}) {
  let seq = 0;
  let ring = [];
  const subscribers = new Set();

  function emit(type, payload = {}, { runId = null, at = null } = {}) {
    if (typeof type !== "string" || !type.trim()) return null;
    const event = normalizeDeskEvent(
      {
        seq: seq + 1,
        at: Number.isFinite(at) ? at : now(),
        runId,
        type: type.trim(),
        payload: payload && typeof payload === "object" ? payload : {},
      },
      { seq: seq + 1, at: now() },
    );
    if (!event) return null;
    seq = event.seq;
    ring = appendEvent(ring, event, maxEvents);
    for (const subscriber of [...subscribers]) subscriber.offer(event);
    return event;
  }

  /** Fold one controller event-bus envelope into the desk ring. Noisy chat,
   *  voice and heartbeat types are skipped so the 500-event ring stays useful. */
  function ingestEnvelope(envelope) {
    if (!envelope || typeof envelope !== "object") return null;
    const type = typeof envelope.type === "string" ? envelope.type : "";
    if (!DESK_PASSTHROUGH_TYPES.has(type)) return null;
    return emit(type, envelope.payload, {
      runId: typeof envelope.runId === "string" ? envelope.runId : null,
      at: Number.isFinite(envelope.at) ? envelope.at : now(),
    });
  }

  /** Fold one live loop tap event emitted from createLiveSession. */
  function ingestLoopEvent(raw, ctx = {}) {
    if (!raw || typeof raw !== "object") return null;
    const type = typeof raw.type === "string" ? raw.type : "";
    if (!DESK_LOOP_TYPES.has(type)) return null;
    const payload =
      raw.payload && typeof raw.payload === "object" ? raw.payload : {};
    return emit(type, payload, {
      runId:
        typeof raw.runId === "string"
          ? raw.runId
          : typeof ctx.runId === "string"
            ? ctx.runId
            : null,
      at: Number.isFinite(raw.at) ? raw.at : now(),
    });
  }

  /** Subscribe to the ring after `after` (default 0 replays the retained
   *  backlog), then live events. Returns null at the concurrent client cap. */
  function subscribe({ after = 0, queue = 512 } = {}) {
    if (subscribers.size >= maxClients) return null;
    const afterSeq = Number.isInteger(after) && after >= 0 ? after : 0;
    const oldest = ring.length > 0 ? ring[0].seq : seq + 1;
    const items = [];
    const waiters = [];
    let closed = false;
    if (afterSeq < oldest - 1 && afterSeq > 0) {
      items.push({
        seq: oldest > 0 ? oldest - 1 : 0,
        at: now(),
        runId: null,
        type: "desk.resync",
        payload: { reason: "replay_gap", oldestSeq: oldest },
      });
    }
    for (const event of ring) {
      if (event.seq > afterSeq) items.push(event);
    }
    const limit = Number.isInteger(queue) && queue > 0 ? queue : 512;
    while (items.length > limit) items.shift();

    function offer(event) {
      if (closed) return;
      if (waiters.length > 0) {
        waiters.shift()(event);
        return;
      }
      items.push(event);
      while (items.length > limit) items.shift();
    }

    function next() {
      if (items.length > 0) return Promise.resolve(items.shift());
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => waiters.push(resolve));
    }

    function close() {
      if (closed) return;
      closed = true;
      items.length = 0;
      subscribers.delete(subscriber);
      while (waiters.length > 0) waiters.shift()(null);
    }

    const subscriber = {
      offer,
      next,
      close,
      get size() {
        return items.length;
      },
      get closed() {
        return closed;
      },
    };
    subscribers.add(subscriber);
    return subscriber;
  }

  function snapshot(options = {}) {
    const oldestSeq = ring.length > 0 ? ring[0].seq : seq + 1;
    return buildDeskSnapshot({
      ...options,
      events: [...ring],
      lastSeq: seq,
      oldestSeq,
    });
  }

  function close() {
    for (const subscriber of [...subscribers]) subscriber.close();
    subscribers.clear();
  }

  return {
    emit,
    ingestEnvelope,
    ingestLoopEvent,
    subscribe,
    snapshot,
    formatSseFrame,
    close,
    get lastSeq() {
      return seq;
    },
    get ring() {
      return [...ring];
    },
    get clientCount() {
      return subscribers.size;
    },
    get maxClients() {
      return maxClients;
    },
  };
}
