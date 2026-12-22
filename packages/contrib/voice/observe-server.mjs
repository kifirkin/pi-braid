// HTTP and SSE transport for the voice bridge monitor: serves the UI page,
// streams live call events, keeps the last events for a late page, and replays
// a scripted session when the demo switch is set. Node built-ins only.
//
// Event record shape on the wire and in /state: { type, ts, seq, ...payload }.
// SSE frames carry the event name in the `event:` line and the record without
// `type` as JSON data. publish() accepts that record, an envelope
// { type, payload, ts?, seq? }, or emit(type, payload); ts and seq are filled
// by the server when the caller omits them.

import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const HOST = "127.0.0.1";
const DEFAULT_PORT = 8791;
const DEFAULT_RING = 500;
const UI_FILE = join(HERE, "ui", "index.html");
const DEMO_FILE = join(HERE, "ui", "demo-session.json");
const DEFAULT_TRACES_DIR = join(
  process.env.FISH_VOICE_DIR || join(homedir(), ".pi/agent/braid", "voice"),
  "traces",
);
const TRACE_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const TRACE_DEFAULT_LIMIT = 200;
const TRACE_MAX_LIMIT = 2000;

const isObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Start the observer server. Returns synchronously with a handle: `port` and
 * `url` settle once `ready` resolves, `publish`/`emit` never block or throw,
 * and `close()` resolves when the listener and every open stream are gone.
 */
export function startServer(options = {}) {
  const requestedPort =
    Number.isInteger(options.port) && options.port >= 0
      ? options.port
      : DEFAULT_PORT;
  const capacity =
    Number.isInteger(options.ring) && options.ring > 0
      ? options.ring
      : DEFAULT_RING;
  const demo =
    options.demo === undefined
      ? process.env.FISH_VOICE_UI_DEMO === "1"
      : Boolean(options.demo);
  const demoFile = options.demoFile ?? DEMO_FILE;
  const tracesDir =
    typeof options.tracesDir === "string" && options.tracesDir
      ? options.tracesDir
      : DEFAULT_TRACES_DIR;

  const records = [];
  const clients = new Map();
  const demoTimers = new Set();
  let clientSerial = 0;
  let dropped = 0;
  let replaying = false;
  let closing = null;
  let localSeq = 0;

  function normalize(input, maybePayload) {
    let type;
    let payload;
    let ts;
    let seq;
    if (typeof input === "string") {
      type = input;
      payload = isObject(maybePayload) ? maybePayload : {};
    } else if (isObject(input)) {
      type = typeof input.type === "string" ? input.type : null;
      if (isObject(input.payload)) {
        payload = input.payload;
      } else {
        const {
          type: _type,
          payload: _payload,
          ts: _ts,
          seq: _seq,
          ...rest
        } = input;
        payload = rest;
      }
      if (Number.isFinite(input.ts)) ts = input.ts;
      if (Number.isFinite(input.seq)) seq = input.seq;
    } else {
      return null;
    }
    if (!type) return null;
    ts = ts ?? Date.now();
    if (seq === undefined) {
      localSeq += 1;
      seq = localSeq;
    } else if (seq > localSeq) {
      localSeq = seq;
    }
    return { ...payload, type, ts, seq };
  }

  function publish(input, maybePayload) {
    let record;
    try {
      record = normalize(input, maybePayload);
    } catch {
      return null;
    }
    if (!record) return null;
    records.push(record);
    if (records.length > capacity) {
      records.splice(0, records.length - capacity);
    }
    broadcast(record);
    return record;
  }

  function emit(type, payload) {
    return publish({ type, payload: isObject(payload) ? payload : {} });
  }

  function broadcast(record) {
    if (clients.size === 0) return;
    const { type, ...data } = record;
    const frame = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of [...clients.values()]) {
      if (client.res.destroyed || client.res.writableEnded) {
        clients.delete(client.id);
        continue;
      }
      if (client.pending) {
        dropped += 1;
        continue;
      }
      try {
        const ok = client.res.write(frame);
        if (!ok) client.pending = true;
      } catch {
        dropped += 1;
        clients.delete(client.id);
        try {
          client.res.destroy();
        } catch {}
      }
    }
  }

  function writeJson(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Length": Buffer.byteLength(text),
    });
    res.end(text);
  }

  async function readTraceFile(day) {
    const path = join(tracesDir, `${day}.jsonl`);
    let text = "";
    try {
      text = await readFile(path, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return [];
      return [];
    }
    const rows = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line));
      } catch {
        /* a torn trace line is skipped */
      }
    }
    return rows;
  }

  async function serveTraces(url, res) {
    const dayParam = url.searchParams.get("day");
    const day = dayParam ?? new Date().toISOString().slice(0, 10);
    if (!TRACE_DAY_RE.test(day)) {
      writeJson(res, 400, { error: "invalid day" });
      return;
    }
    const rawLimit = url.searchParams.get("limit");
    const limitNumber = rawLimit === null ? NaN : Number(rawLimit);
    const limit =
      Number.isInteger(limitNumber) && limitNumber > 0
        ? Math.min(TRACE_MAX_LIMIT, limitNumber)
        : TRACE_DEFAULT_LIMIT;
    const rows = await readTraceFile(day);
    writeJson(res, 200, rows.reverse().slice(0, limit));
  }

  async function serveTrace(traceId, res) {
    let id = traceId;
    try {
      id = decodeURIComponent(traceId);
    } catch {
      writeJson(res, 400, { error: "bad trace id" });
      return;
    }
    if (!id) {
      writeJson(res, 404, { error: "not found" });
      return;
    }
    let files = [];
    try {
      files = (await readdir(tracesDir)).filter((name) =>
        name.endsWith(".jsonl"),
      );
    } catch {
      files = [];
    }
    const matches = [];
    for (const file of files.sort()) {
      const rows = await readTraceFile(file.slice(0, -".jsonl".length));
      for (const row of rows) {
        if (row && row.trace_id === id) matches.push(row);
      }
    }
    if (matches.length === 0) {
      writeJson(res, 404, { error: "not found" });
      return;
    }
    matches.sort((a, b) => (a.t0 ?? 0) - (b.t0 ?? 0));
    writeJson(res, 200, matches);
  }

  async function servePage(res) {
    try {
      const html = await readFile(UI_FILE);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      });
      res.end(html);
    } catch {
      writeJson(res, 404, { error: "ui page not found" });
    }
  }

  function serveEvents(req, res) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    req.socket?.setNoDelay?.(true);
    const client = { id: (clientSerial += 1), res, pending: false };
    clients.set(client.id, client);
    res.on("drain", () => {
      client.pending = false;
    });
    const remove = () => {
      clients.delete(client.id);
    };
    req.on("close", remove);
    res.on("close", remove);
    res.on("error", remove);
  }

  function startDemoReplay() {
    let rows = [];
    try {
      const parsed = JSON.parse(readFileSync(demoFile, "utf8"));
      if (Array.isArray(parsed)) rows = parsed;
    } catch {
      rows = [];
    }
    if (rows.length === 0) return;
    replaying = true;
    let at = 0;
    let remaining = rows.length;
    for (const row of rows) {
      const delay = Number.isFinite(row?.delayMs)
        ? Math.max(0, row.delayMs)
        : 0;
      at += delay;
      const timer = setTimeout(() => {
        demoTimers.delete(timer);
        publish(row?.type, row?.payload);
        remaining -= 1;
        if (remaining <= 0) replaying = false;
      }, at);
      timer.unref?.();
      demoTimers.add(timer);
    }
  }

  const server = createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" });
      res.end();
      return;
    }
    let pathname = "/";
    let url;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
      pathname = url.pathname;
    } catch {
      writeJson(res, 400, { error: "bad request" });
      return;
    }
    if (pathname === "/") {
      void servePage(res);
      return;
    }
    if (pathname === "/events") {
      serveEvents(req, res);
      return;
    }
    if (pathname === "/state") {
      writeJson(res, 200, records);
      return;
    }
    if (pathname === "/traces") {
      void serveTraces(url, res);
      return;
    }
    if (pathname.startsWith("/trace/")) {
      void serveTrace(pathname.slice("/trace/".length), res);
      return;
    }
    if (pathname === "/health") {
      writeJson(res, 200, {
        ok: true,
        clients: clients.size,
        dropped,
        demo,
        replaying,
      });
      return;
    }
    writeJson(res, 404, { error: "not found" });
  });

  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  ready.catch(() => {});

  const handle = {
    host: HOST,
    port: requestedPort,
    url: `http://${HOST}:${requestedPort}/`,
    ring: records,
    tracesDir,
    server,
    ready,
    publish,
    push: publish,
    onEvent: publish,
    emit,
    stats: () => ({
      clients: clients.size,
      dropped,
      events: records.length,
      demo,
      replaying,
    }),
    close() {
      if (closing) return closing;
      closing = new Promise((resolve) => {
        for (const timer of demoTimers) clearTimeout(timer);
        demoTimers.clear();
        replaying = false;
        for (const client of clients.values()) {
          try {
            client.res.end();
            client.res.destroy();
          } catch {}
        }
        clients.clear();
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      return closing;
    },
  };

  server.on("error", (error) => {
    rejectReady(error);
  });
  server.listen(requestedPort, HOST, () => {
    const address = server.address();
    const actual =
      typeof address === "object" && address ? address.port : requestedPort;
    handle.port = actual;
    handle.url = `http://${HOST}:${actual}/`;
    if (demo) startDemoReplay();
    resolveReady(handle);
  });

  return handle;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const handle = startServer({
    port: Number(process.env.FISH_VOICE_UI_PORT || DEFAULT_PORT),
    ring: DEFAULT_RING,
  });
  handle.ready
    .then((running) => {
      const label = running.stats().demo ? "demo replay" : "live events";
      console.log(`voice ui: ${running.url} (${label})`);
    })
    .catch((error) => {
      console.error(`voice ui failed to start: ${error?.message ?? error}`);
      process.exitCode = 1;
    });
  const stop = () => {
    void handle.close().then(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
