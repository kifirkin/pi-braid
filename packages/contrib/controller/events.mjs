// Controller daemon event bus: one monotonically numbered JSON envelope stream
// shared by every daemon surface. The in-memory ring serves late SSE clients
// and the append-only events.jsonl keeps replay across daemon restarts; the
// file rotates at maxBytes to a single .1 generation so the bounded feed never
// becomes a second archive (per-run audit files stay the durable record).
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export const EVENT_ENVELOPE_VERSION = 1;
export const EVENTS_FILE = "events.jsonl";
export const EVENTS_ROTATED_FILE = "events.jsonl.1";
export const RESYNC_EVENT_TYPE = "resync";
export const DEFAULT_MAX_EVENT_BYTES = 16 * 1024;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positiveInt(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`events: ${name} must be a positive integer`);
  }
  return value;
}

function resolveClock(now) {
  if (typeof now === "function") return () => now();
  if (now && typeof now.now === "function") return () => now.now();
  return () => Date.now();
}

function isEnvelope(value) {
  return (
    isObject(value) &&
    Number.isInteger(value.seq) &&
    value.seq >= 1 &&
    typeof value.type === "string" &&
    typeof value.at === "number" &&
    Number.isFinite(value.at)
  );
}

function normalizeEnvelope(value) {
  return {
    v: Number.isInteger(value.v) ? value.v : EVENT_ENVELOPE_VERSION,
    seq: value.seq,
    at: value.at,
    runId: typeof value.runId === "string" ? value.runId : null,
    type: value.type,
    payload: value.payload === undefined ? null : value.payload,
  };
}

function parseEventLines(text, out) {
  for (const rawLine of String(text).split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (isEnvelope(parsed)) out.push(normalizeEnvelope(parsed));
  }
}

function readEventFile(path) {
  const out = [];
  if (!existsSync(path)) return out;
  try {
    parseEventLines(readFileSync(path, "utf8"), out);
  } catch {
    return [];
  }
  return out;
}

function dedupeSorted(events) {
  const bySeq = new Map();
  for (const event of events) {
    if (!bySeq.has(event.seq)) bySeq.set(event.seq, event);
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * Bound one envelope by serialized size. A payload past the budget is replaced
 * with a truncated marker plus a bounded preview so no single event can blow
 * up the ring or the on-disk log. The envelope keys stay fixed.
 */
function boundEnvelope({ seq, at, runId, type, payload }, maxEventBytes) {
  const base = {
    v: EVENT_ENVELOPE_VERSION,
    seq,
    at,
    runId: typeof runId === "string" ? runId : null,
    type,
    payload: payload === undefined ? null : payload,
  };
  let json = JSON.stringify(base);
  if (Buffer.byteLength(json) <= maxEventBytes) {
    return { envelope: base, json };
  }
  const minimalBase = { ...base, payload: null };
  const overhead = Buffer.byteLength(JSON.stringify(minimalBase));
  const budget = Math.max(0, maxEventBytes - overhead - 64);
  let preview = Buffer.from(json, "utf8").subarray(0, budget).toString("utf8");
  while (preview.length > 0) {
    const candidate = {
      ...base,
      payload: { truncated: true, preview },
    };
    const candidateJson = JSON.stringify(candidate);
    if (Buffer.byteLength(candidateJson) <= maxEventBytes) {
      return { envelope: candidate, json: candidateJson };
    }
    preview = preview.slice(0, Math.floor(preview.length * 0.8));
  }
  const minimal = { ...base, payload: { truncated: true } };
  return { envelope: minimal, json: JSON.stringify(minimal) };
}

/**
 * Create the event bus over a state directory. Reopening recovers the last
 * sequence number and the newest ring window from the on-disk log so a
 * restarted daemon keeps numbering monotonically.
 */
export function createEventBus({
  stateDir,
  ringSize = 2000,
  maxBytes = 4 * 1024 * 1024,
  clientQueue = 256,
  maxEventBytes = DEFAULT_MAX_EVENT_BYTES,
  now = null,
} = {}) {
  if (typeof stateDir !== "string" || !stateDir.trim()) {
    throw new Error("events: stateDir must be a non-empty string");
  }
  const limitRing = positiveInt(ringSize, 2000, "ringSize");
  const limitBytes = positiveInt(maxBytes, 4 * 1024 * 1024, "maxBytes");
  const limitEventBytes = positiveInt(
    maxEventBytes,
    DEFAULT_MAX_EVENT_BYTES,
    "maxEventBytes",
  );
  const defaultQueue = positiveInt(clientQueue, 256, "clientQueue");
  const clock = resolveClock(now);

  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  const logPath = join(stateDir, EVENTS_FILE);
  const rotatedPath = join(stateDir, EVENTS_ROTATED_FILE);
  const staleSecondRotation = `${logPath}.2`;
  if (existsSync(staleSecondRotation))
    rmSync(staleSecondRotation, { force: true });

  let ring = [];
  let lastSeq = 0;
  const recovered = dedupeSorted([
    ...readEventFile(rotatedPath),
    ...readEventFile(logPath),
  ]);
  if (recovered.length > 0) {
    lastSeq = recovered[recovered.length - 1].seq;
    ring = recovered.slice(-limitRing);
  }

  const subscribers = new Set();

  function readDiskEvents() {
    return dedupeSorted([
      ...readEventFile(rotatedPath),
      ...readEventFile(logPath),
    ]);
  }

  function oldestAvailableSeq() {
    const disk = readDiskEvents();
    const candidates = [];
    if (ring.length > 0) candidates.push(ring[0].seq);
    if (disk.length > 0) candidates.push(disk[0].seq);
    return candidates.length > 0 ? Math.min(...candidates) : lastSeq + 1;
  }

  function appendToLog(json) {
    const line = `${json}\n`;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (existsSync(logPath)) {
      let size = null;
      try {
        size = statSync(logPath).size;
      } catch {
        size = null;
      }
      if (size !== null && size > 0 && size + lineBytes > limitBytes) {
        rmSync(rotatedPath, { force: true });
        rmSync(staleSecondRotation, { force: true });
        renameSync(logPath, rotatedPath);
        try {
          chmodSync(rotatedPath, 0o600);
        } catch {
          // A chmod failure does not affect replay correctness.
        }
      }
    }
    writeFileSync(logPath, line, { flag: "a", mode: 0o600 });
    try {
      chmodSync(logPath, 0o600);
    } catch {
      // Mode is set at creation; a readonly filesystem is the only miss.
    }
  }

  function makeResync({
    reason,
    oldestSeq = null,
    dropped = null,
    seq = null,
  } = {}) {
    const payload = { reason: String(reason ?? "replay_gap") };
    if (Number.isInteger(oldestSeq)) payload.oldestSeq = oldestSeq;
    if (Number.isInteger(dropped)) payload.dropped = dropped;
    return {
      v: EVENT_ENVELOPE_VERSION,
      seq: Number.isInteger(seq) ? seq : lastSeq,
      at: clock(),
      runId: null,
      type: RESYNC_EVENT_TYPE,
      payload,
    };
  }

  function emit(type, payload = null, { runId = null, at = null } = {}) {
    if (typeof type !== "string" || !type.trim()) {
      throw new Error("events: type must be a non-empty string");
    }
    const seq = lastSeq + 1;
    const atValue =
      typeof at === "number" && Number.isFinite(at) ? at : clock();
    const { envelope, json } = boundEnvelope(
      { seq, at: atValue, runId, type, payload },
      limitEventBytes,
    );
    lastSeq = seq;
    ring.push(envelope);
    while (ring.length > limitRing) ring.shift();
    appendToLog(json);
    for (const subscriber of [...subscribers]) subscriber.offer(envelope);
    return envelope;
  }

  function computeReplay(sinceSeq) {
    if (!Number.isInteger(sinceSeq) || sinceSeq < 0) {
      return { events: [], resync: null };
    }
    if (sinceSeq >= lastSeq) {
      if (sinceSeq === lastSeq) return { events: [], resync: null };
      return {
        events: [],
        resync: makeResync({
          reason: "replay_gap",
          oldestSeq: oldestAvailableSeq(),
        }),
      };
    }
    const floor = oldestAvailableSeq();
    if (sinceSeq < floor - 1) {
      return {
        events: [],
        resync: makeResync({ reason: "replay_gap", oldestSeq: floor }),
      };
    }
    const retained = dedupeSorted([...readDiskEvents(), ...ring]);
    const events = retained.filter(
      (event) => event.seq > sinceSeq && event.seq <= lastSeq,
    );
    let expected = sinceSeq + 1;
    for (const event of events) {
      if (event.seq !== expected) {
        return {
          events: [],
          resync: makeResync({ reason: "replay_gap", oldestSeq: floor }),
        };
      }
      expected++;
    }
    if (events.length === 0 || events[events.length - 1].seq !== lastSeq) {
      return {
        events: [],
        resync: makeResync({ reason: "replay_gap", oldestSeq: floor }),
      };
    }
    return { events, resync: null };
  }

  function subscribe({ queue = defaultQueue, onOverflow = null } = {}) {
    const limit = positiveInt(queue, defaultQueue, "queue");
    const items = [];
    const waiters = [];
    let closed = false;
    let slow = false;
    let dropped = 0;

    function hand(item) {
      if (waiters.length > 0) {
        const waiter = waiters.shift();
        waiter(item);
        return;
      }
      items.push(item);
    }

    function takeItem(item) {
      if (
        item &&
        item.type === RESYNC_EVENT_TYPE &&
        item.payload?.reason === "slow_client"
      ) {
        slow = false;
        dropped = 0;
      }
      return item;
    }

    function offer(envelope) {
      if (closed) return;
      // After an overflow the subscriber keeps dropping until the resync
      // marker is delivered, so its next events come strictly after the
      // snapshot reload the marker asks for.
      if (slow) {
        dropped++;
        return;
      }
      if (items.length >= limit) {
        dropped += items.length + 1;
        items.length = 0;
        slow = true;
        const resync = makeResync({
          reason: "slow_client",
          dropped,
        });
        hand(resync);
        if (typeof onOverflow === "function") {
          try {
            onOverflow({ dropped, seq: resync.seq });
          } catch {
            // A consumer callback must not break fan-out to other clients.
          }
        }
        return;
      }
      hand(envelope);
    }

    function next() {
      if (items.length > 0) return Promise.resolve(takeItem(items.shift()));
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => {
        waiters.push((item) => resolve(takeItem(item)));
      });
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
      get slow() {
        return slow;
      },
      get dropped() {
        return dropped;
      },
    };
    subscribers.add(subscriber);
    return subscriber;
  }

  function close() {
    for (const subscriber of [...subscribers]) subscriber.close();
  }

  return {
    stateDir,
    logPath,
    rotatedPath,
    ringSize: limitRing,
    maxBytes: limitBytes,
    maxEventBytes: limitEventBytes,
    emit,
    replay: computeReplay,
    subscribe,
    oldestAvailableSeq,
    makeResync,
    close,
    get lastSeq() {
      return lastSeq;
    },
    get ring() {
      return [...ring];
    },
    get clientCount() {
      return subscribers.size;
    },
  };
}
