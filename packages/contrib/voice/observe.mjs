// Realtime observer for the voice bridge: stamps events (seq, ts), forwards
// them to the local observation server when it is present and to the parent
// extension over the IPC channel, and never throws into the voice path.
// Event names and payload fields are the voice event contract's.
export const DEFAULT_PORT = 8791;
export const DEFAULT_RING = 500;
// The contract caps `audio` at 20 events per second; the observer enforces it.
export const AUDIO_MIN_INTERVAL_MS = 1000 / 20;

const NOOP = Object.freeze({
  enabled: false,
  emit() {},
  close() {},
});

function noopObserver(enabled, reason) {
  return {
    enabled,
    reason,
    emit() {},
    close() {},
  };
}

/**
 * @param {object} [options]
 * @param {boolean} [options.enabled] false makes every call a no-op
 * @param {number} [options.port]
 * @param {number} [options.ring]
 * @param {object|Function} [options.server] test injection: a module-like
 *   object with a startServer function, or the start function itself
 * @param {string} [options.tracesDir] turn-trace directory passed to the server
 */
export function createObserver({
  enabled = true,
  port = DEFAULT_PORT,
  ring = DEFAULT_RING,
  server,
  tracesDir,
} = {}) {
  if (!enabled) return noopObserver(false, "disabled");
  const capacity = Number.isInteger(ring) && ring > 0 ? ring : DEFAULT_RING;
  const listenPort = Number.isFinite(Number(port))
    ? Number(port)
    : DEFAULT_PORT;

  let seq = 0;
  let closed = false;
  let handle = null;
  let lastAudioAt = 0;
  const pending = [];
  const observer = { enabled: true, emit, close };

  function forwardIpc(type, payload) {
    try {
      if (typeof process.send === "function") {
        process.send({ type: "voice-event", event: type, payload });
      }
    } catch {
      /* a parent without a channel or a closed channel is not an error */
    }
  }

  function toHandle(event) {
    if (!handle) return false;
    try {
      if (typeof handle.publish === "function") {
        handle.publish(event);
        return true;
      }
      if (typeof handle.emit === "function") {
        handle.emit(event.type, event.payload);
        return true;
      }
      if (typeof handle.push === "function") {
        handle.push(event);
        return true;
      }
    } catch {
      /* the server must not reach the voice path as an exception */
    }
    return false;
  }

  function emit(type, payload) {
    if (closed) return;
    try {
      if (typeof type !== "string" || !type) return;
      if (type === "audio") {
        const now = Date.now();
        if (now - lastAudioAt < AUDIO_MIN_INTERVAL_MS) return;
        lastAudioAt = now;
      }
      seq += 1;
      const event = {
        seq,
        ts: Date.now(),
        type,
        payload: payload && typeof payload === "object" ? payload : {},
      };
      if (!toHandle(event)) {
        pending.push(event);
        if (pending.length > capacity) pending.shift();
      }
      forwardIpc(type, event.payload);
    } catch {
      /* emit is total: a bad payload or a closed server never escapes */
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    pending.length = 0;
    const current = handle;
    handle = null;
    try {
      current?.close?.();
    } catch {
      /* closing is best effort */
    }
  }

  function resolveHandle(resolved) {
    if (!resolved) return;
    if (closed) {
      try {
        resolved.close?.();
      } catch {
        /* already closed */
      }
      return;
    }
    handle = resolved;
    for (const event of pending.splice(0, pending.length)) {
      toHandle(event);
    }
  }

  function attach(start) {
    let started;
    try {
      const options = { port: listenPort, ring: capacity };
      if (typeof tracesDir === "string" && tracesDir)
        options.tracesDir = tracesDir;
      started = start(options);
    } catch {
      return;
    }
    if (started && typeof started.then === "function") {
      Promise.resolve(started)
        .then(resolveHandle)
        .catch(() => {
          /* no usable server: the observer stays a bounded, silent buffer */
        });
      return;
    }
    resolveHandle(started);
  }

  // Dynamic import guarded so a tree without observe-server.mjs runs as a
  // buffering no-op. The buffer keeps the last `ring` events and drops the
  // oldest, exactly like the server's own ring.
  if (typeof server === "function") {
    attach(server);
  } else if (server && typeof server === "object") {
    const start =
      server.startServer ?? server.createServer ?? server.default ?? null;
    if (typeof start === "function") attach(start);
  } else if (server === undefined) {
    (async () => {
      try {
        const mod = await import("./observe-server.mjs");
        const start =
          mod.startServer ?? mod.createServer ?? mod.default ?? null;
        if (typeof start === "function" && !closed) attach(start);
      } catch {
        /* the companion server is optional */
      }
    })().catch(() => {});
  }

  return observer;
}
