// Loopback HTTP API and SSE transport for the controller daemon. Every request
// is checked against the loopback bind, the Host/Origin headers and the bearer
// token (header, HttpOnly session cookie) before any data endpoint runs; the
// token is never logged, echoed in an error or put in a URL by the Desk client.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { CHAT_MODES, MAX_INPUT_CHARS } from "./conversation.mjs";

export const SESSION_COOKIE = "controller_session";
export const MAX_BODY_BYTES = 65536;
export const TOKEN_FILE = "daemon.token";
export const DEFAULT_DESK_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "desk",
);
export const SSE_HEARTBEAT_MS = 15000;
export const DESK_SSE_HEARTBEAT_MS = 15000;
export const LOOPBACK_NAMES = new Set(["127.0.0.1", "localhost", "::1"]);

const STATIC_MAP = new Map([
  ["/", "index.html"],
  ["/index.html", "index.html"],
  ["/desk", "index.html"],
  ["/desk/", "index.html"],
  ["/desk/index.html", "index.html"],
  ["/app.js", "app.js"],
  ["/desk/app.js", "app.js"],
  ["/style.css", "style.css"],
  ["/desk/style.css", "style.css"],
  ["/reducer.mjs", "reducer.mjs"],
  ["/desk/reducer.mjs", "reducer.mjs"],
  ["/cockpit", "cockpit.html"],
  ["/cockpit/", "cockpit.html"],
  ["/cockpit.html", "cockpit.html"],
  ["/desk/cockpit.html", "cockpit.html"],
  ["/cockpit.css", "cockpit.css"],
  ["/desk/cockpit.css", "cockpit.css"],
  ["/cockpit.js", "cockpit.js"],
  ["/desk/cockpit.js", "cockpit.js"],
]);

const CONTENT_TYPES = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
]);

const STATIC_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Resolve the token file: configured path (relative to the state dir) or
 *  <stateDir>/daemon.token. */
export function resolveTokenPath({ stateDir, tokenFile = null }) {
  if (typeof tokenFile === "string" && tokenFile.trim()) {
    const raw = tokenFile.trim();
    return isAbsolute(raw) ? resolve(raw) : join(resolve(stateDir), raw);
  }
  return join(resolve(stateDir), TOKEN_FILE);
}

function ensureDir0700(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Existing parent directories may be owned elsewhere; the token file mode
    // is still enforced below.
  }
}

/** Read the token without creating it. Missing or empty yields null. */
export function readDaemonToken({ stateDir, tokenFile = null }) {
  const path = resolveTokenPath({ stateDir, tokenFile });
  if (!existsSync(path)) return null;
  try {
    const value = readFileSync(path, "utf8").trim();
    return value || null;
  } catch {
    return null;
  }
}

/** Load the bearer token, generating 32 random bytes when the file is absent. */
export function loadOrCreateDaemonToken({ stateDir, tokenFile = null }) {
  const path = resolveTokenPath({ stateDir, tokenFile });
  const existing = readDaemonToken({ stateDir, tokenFile });
  if (existing) return { path, token: existing, created: false };
  ensureDir0700(dirname(path));
  const token = randomBytes(32).toString("hex");
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // Creation mode already set 0600.
  }
  return { path, token, created: true };
}

/** Constant-time comparison over equal-length sha256 digests. */
export function tokensEqual(supplied, expected) {
  if (typeof supplied !== "string" || typeof expected !== "string") {
    return false;
  }
  if (!supplied || !expected) return false;
  const a = createHash("sha256").update(supplied, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

function parseCookies(header) {
  const out = {};
  const text = String(header ?? "");
  if (!text) return out;
  for (const part of text.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name) out[name] = decodeURIComponentSafe(value);
  }
  return out;
}

function decodeURIComponentSafe(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Split a Host-style authority into hostname and optional port. */
export function parseAuthority(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end < 0) return null;
    const hostname = value.slice(1, end);
    const rest = value.slice(end + 1);
    if (rest === "") return { hostname, port: null };
    if (!rest.startsWith(":")) return null;
    return { hostname, port: rest.slice(1) };
  }
  const firstColon = value.indexOf(":");
  const lastColon = value.lastIndexOf(":");
  if (firstColon >= 0 && firstColon === lastColon) {
    return {
      hostname: value.slice(0, lastColon),
      port: value.slice(lastColon + 1),
    };
  }
  if (firstColon >= 0) return null;
  return { hostname: value, port: null };
}

function isLoopbackName(hostname) {
  return LOOPBACK_NAMES.has(String(hostname ?? "").toLowerCase());
}

/** Reject a non-loopback Host header or a non-loopback Origin, including a
 *  mismatched loopback port. */
export function requestOriginAllowed(req, actualPort) {
  const host = parseAuthority(req?.headers?.host);
  if (!host || !isLoopbackName(host.hostname)) return false;
  const origin = req?.headers?.origin;
  if (origin !== undefined) {
    let url;
    try {
      url = new URL(String(origin));
    } catch {
      return false;
    }
    if (url.protocol !== "http:") return false;
    if (!isLoopbackName(url.hostname)) return false;
    const originPort = url.port ? Number(url.port) : 80;
    if (
      Number.isInteger(actualPort) &&
      actualPort > 0 &&
      originPort !== actualPort
    ) {
      return false;
    }
  }
  return true;
}

function bearerToken(req) {
  const header = req?.headers?.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

export function requestAuthorized(req, token) {
  const headerToken = bearerToken(req);
  if (headerToken !== null && tokensEqual(headerToken, token)) return true;
  const cookies = parseCookies(req?.headers?.cookie);
  const cookieToken = cookies[SESSION_COOKIE];
  return typeof cookieToken === "string" && tokensEqual(cookieToken, token);
}

function sendJson(res, status, body, extraHeaders = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": Buffer.byteLength(text),
    ...extraHeaders,
  });
  res.end(text);
}

function sendText(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sessionCookieHeader(token) {
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/`;
}

function readJsonBody(req, limit) {
  return new Promise((resolveBody) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      resolveBody({ tooLarge: true });
      return;
    }
    const chunks = [];
    let total = 0;
    let done = false;
    function finish(result) {
      if (done) return;
      done = true;
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
      resolveBody(result);
    }
    function onData(chunk) {
      total += chunk.length;
      if (total > limit) {
        finish({ tooLarge: true });
        return;
      }
      chunks.push(chunk);
    }
    function onEnd() {
      if (done) return;
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        finish({ parseError: true });
        return;
      }
      if (!isObject(parsed)) {
        finish({ parseError: true });
        return;
      }
      finish({ body: parsed });
    }
    function onError() {
      finish({ parseError: true });
    }
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

function isJsonContentType(header) {
  const value = String(header ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  return value === "application/json";
}

function parseSince(req, url) {
  const fromQuery = url.searchParams.get("since");
  const fromHeader =
    req.headers["last-event-id"] !== undefined
      ? String(req.headers["last-event-id"])
      : null;
  const raw =
    fromQuery !== null && fromQuery !== ""
      ? fromQuery
      : fromHeader !== null
        ? fromHeader
        : null;
  if (raw === null) return { since: null };
  const value = raw.trim();
  if (!/^\d+$/.test(value)) return { error: "invalid_since" };
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return { error: "invalid_since" };
  return { since: parsed };
}

function staticFile(deskDir, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return { status: 400, reason: "bad_path" };
  }
  if (
    decoded.includes("\0") ||
    decoded.includes("\\") ||
    decoded.split("/").some((segment) => segment === ".." || segment === ".")
  ) {
    return { status: 403, reason: "forbidden_path" };
  }
  const relative = STATIC_MAP.get(decoded);
  if (!relative) return { status: 404, reason: "not_found" };
  const root = resolve(deskDir);
  const filePath = resolve(root, relative);
  if (filePath !== join(root, relative)) {
    return { status: 403, reason: "forbidden_path" };
  }
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    return { status: 404, reason: "not_found" };
  }
  let realRoot;
  let realFile;
  try {
    realRoot = realpathSync(root);
    realFile = realpathSync(filePath);
  } catch {
    return { status: 404, reason: "not_found" };
  }
  if (
    realFile !== join(realRoot, relative) &&
    !realFile.startsWith(realRoot + sep)
  ) {
    return { status: 403, reason: "forbidden_path" };
  }
  const type =
    CONTENT_TYPES.get(relative.slice(relative.lastIndexOf("."))) ??
    "application/octet-stream";
  return { status: 200, filePath: realFile, contentType: type };
}

/**
 * Build the API handler over a daemon surface. `daemon` supplies snapshot(),
 * statusSnapshot(), submitGoal(body), answerConfirm(body), voiceStart() and
 * voiceStop(); the handler owns
 * request security, static assets, SSE delivery, heartbeats and slow-client
 * resyncs.
 */
export function createApiHandler({
  daemon,
  token,
  getPort = () => 0,
  heartbeatMs = SSE_HEARTBEAT_MS,
  deskHeartbeatMs = DESK_SSE_HEARTBEAT_MS,
  clientQueue = 256,
  deskDir = DEFAULT_DESK_DIR,
  bodyLimitBytes = MAX_BODY_BYTES,
  conversation = null,
  game = null,
  now = Date.now,
} = {}) {
  if (!daemon) throw new Error("api: daemon surface is required");
  if (typeof token !== "string" || !token) {
    throw new Error("api: bearer token is required");
  }
  const limitHeartbeat =
    Number.isFinite(heartbeatMs) && heartbeatMs > 0
      ? heartbeatMs
      : SSE_HEARTBEAT_MS;
  const sseClients = new Set();
  const deskSseClients = new Set();
  const chatHandler = conversation ?? null;
  const limitDeskHeartbeat =
    Number.isFinite(deskHeartbeatMs) && deskHeartbeatMs > 0
      ? deskHeartbeatMs
      : DESK_SSE_HEARTBEAT_MS;

  function closeSseClients() {
    for (const client of [...sseClients, ...deskSseClients]) {
      try {
        client.close();
      } catch {
        // A client already closing needs no second close.
      }
    }
    sseClients.clear();
    deskSseClients.clear();
  }

  function serveEvents(req, res, url) {
    const sinceResult = parseSince(req, url);
    if (sinceResult.error) {
      sendJson(res, 400, { ok: false, reason: sinceResult.error });
      return;
    }
    const since = sinceResult.since;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
    });
    res.write(": connected\n\n");

    const subscriber = daemon.events.subscribe({ queue: clientQueue });
    let closed = false;
    let lastSentSeq = 0;
    let heartbeat = null;

    function writeFrame(envelope) {
      if (closed || res.writableEnded) return;
      res.write(`id: ${envelope.seq}\ndata: ${JSON.stringify(envelope)}\n\n`);
      lastSentSeq = Math.max(lastSentSeq, envelope.seq);
    }

    function cleanup() {
      if (closed) return;
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      subscriber.close();
      sseClients.delete(client);
      req.removeListener("close", cleanup);
      res.removeListener("close", cleanup);
      res.removeListener("error", cleanup);
    }

    const client = {
      close() {
        cleanup();
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.end();
          } catch {
            // Socket already gone.
          }
        }
      },
      subscriber,
    };
    sseClients.add(client);
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);

    heartbeat = setInterval(() => {
      if (closed || res.writableEnded) return;
      res.write(`: hb ${now()}\n\n`);
    }, limitHeartbeat);
    heartbeat.unref?.();

    if (since !== null) {
      const replayed = daemon.events.replay(since);
      for (const envelope of replayed.events) {
        if (envelope.seq > lastSentSeq) writeFrame(envelope);
      }
      if (replayed.resync) {
        writeFrame(replayed.resync);
      }
    }

    (async () => {
      try {
        while (!closed) {
          const envelope = await subscriber.next();
          if (!envelope) break;
          if (envelope.type !== "resync" && envelope.seq <= lastSentSeq) {
            continue;
          }
          writeFrame(envelope);
          if (res.writableEnded) break;
        }
      } catch {
        // The connection dropped; cleanup below ends the subscription.
      } finally {
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.end();
          } catch {
            // Socket already gone.
          }
        }
        cleanup();
      }
    })();
  }

  function parseAfter(req, url) {
    const fromQuery = url.searchParams.get("after");
    const fromHeader =
      req.headers["last-event-id"] !== undefined
        ? String(req.headers["last-event-id"])
        : null;
    const raw =
      fromQuery !== null && fromQuery !== ""
        ? fromQuery
        : fromHeader !== null
          ? fromHeader
          : null;
    if (raw === null) return { after: 0 };
    const value = raw.trim();
    if (!/^\d+$/.test(value)) return { error: "invalid_after" };
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) return { error: "invalid_after" };
    return { after: parsed };
  }

  function serveDeskEvents(req, res, url) {
    const candidate =
      typeof daemon.deskEvents === "function"
        ? daemon.deskEvents()
        : daemon.deskEvents;
    const hub =
      candidate && typeof candidate.subscribe === "function" ? candidate : null;
    if (!hub) {
      sendJson(res, 503, { ok: false, reason: "desk_events_unavailable" });
      return;
    }
    const parsed = parseAfter(req, url);
    if (parsed.error) {
      sendJson(res, 400, { ok: false, reason: parsed.error });
      return;
    }
    const subscriber = hub.subscribe({ after: parsed.after, queue: 512 });
    if (!subscriber) {
      sendJson(res, 429, { ok: false, reason: "too_many_clients" });
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
    });
    res.write(": connected\n\n");
    let closed = false;
    let heartbeat = null;
    function cleanup() {
      if (closed) return;
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      subscriber.close();
      deskSseClients.delete(client);
      req.removeListener("close", cleanup);
      res.removeListener("close", cleanup);
      res.removeListener("error", cleanup);
    }
    const client = {
      close() {
        cleanup();
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.end();
          } catch {
            // Socket already gone.
          }
        }
      },
    };
    deskSseClients.add(client);
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
    heartbeat = setInterval(() => {
      if (closed || res.writableEnded) return;
      res.write(`: hb ${now()}\n\n`);
    }, limitDeskHeartbeat);
    heartbeat.unref?.();
    (async () => {
      try {
        while (!closed) {
          const event = await subscriber.next();
          if (!event) break;
          if (res.writableEnded || res.destroyed) break;
          res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
        }
      } catch {
        // Connection dropped; cleanup ends the subscription.
      } finally {
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.end();
          } catch {
            // Socket already gone.
          }
        }
        cleanup();
      }
    })();
  }

  async function handle(req, res) {
    try {
      const actualPort = Number(getPort()) || 0;
      if (!requestOriginAllowed(req, actualPort)) {
        sendJson(res, 403, { ok: false, reason: "forbidden_origin" });
        return;
      }
      let url;
      try {
        url = new URL(req.url ?? "/", "http://127.0.0.1");
      } catch {
        sendJson(res, 400, { ok: false, reason: "bad_url" });
        return;
      }
      const pathname = url.pathname;

      if (pathname === "/v1/session" && req.method === "POST") {
        if (!isJsonContentType(req.headers["content-type"])) {
          sendJson(res, 415, { ok: false, reason: "unsupported_media_type" });
          return;
        }
        const parsed = await readJsonBody(req, bodyLimitBytes);
        if (parsed.tooLarge) {
          sendTooLarge(req, res);
          return;
        }
        if (parsed.parseError) {
          sendJson(res, 400, { ok: false, reason: "invalid_json" });
          return;
        }
        const supplied = parsed.body.token;
        if (!tokensEqual(supplied, token)) {
          sendJson(res, 401, { ok: false, reason: "invalid_token" });
          return;
        }
        sendJson(
          res,
          200,
          { ok: true },
          { "Set-Cookie": sessionCookieHeader(token) },
        );
        return;
      }

      const queryRelocated =
        req.method === "GET" &&
        pathname === "/" &&
        url.searchParams.has("token");
      if (queryRelocated) {
        if (!tokensEqual(url.searchParams.get("token"), token)) {
          sendJson(res, 401, { ok: false, reason: "invalid_token" });
          return;
        }
        res.writeHead(302, {
          Location: "/",
          "Set-Cookie": sessionCookieHeader(token),
          "Cache-Control": "no-store",
        });
        res.end();
        return;
      }

      if (pathname.startsWith("/v1/")) {
        if (!requestAuthorized(req, token)) {
          sendJson(res, 401, { ok: false, reason: "unauthorized" });
          return;
        }
        if (
          game &&
          typeof game.handleGame === "function" &&
          pathname.startsWith("/v1/game/")
        ) {
          const handled = await game.handleGame({
            req,
            res,
            pathname,
            url,
            readJsonBody,
            sendJson,
            isJsonContentType,
            bodyLimitBytes,
            sendTooLarge,
          });
          if (handled) return;
        }
        if (pathname === "/v1/snapshot" && req.method === "GET") {
          sendJson(res, 200, daemon.snapshot());
          return;
        }
        if (pathname === "/v1/status" && req.method === "GET") {
          sendJson(res, 200, daemon.statusSnapshot());
          return;
        }
        if (pathname === "/v1/events" && req.method === "GET") {
          serveEvents(req, res, url);
          return;
        }
        if (pathname === "/v1/desk/state" && req.method === "GET") {
          if (typeof daemon.deskState !== "function") {
            sendJson(res, 503, { ok: false, reason: "desk_state_unavailable" });
            return;
          }
          sendJson(res, 200, daemon.deskState());
          return;
        }
        if (pathname === "/v1/desk/events" && req.method === "GET") {
          serveDeskEvents(req, res, url);
          return;
        }
        if (pathname === "/v1/desk/screen.jpg" && req.method === "GET") {
          if (typeof daemon.deskScreenJpeg !== "function") {
            sendJson(res, 503, { ok: false, reason: "screen_unavailable" });
            return;
          }
          const result = await daemon.deskScreenJpeg();
          const status = Number.isInteger(result?.status) ? result.status : 503;
          const body = Buffer.isBuffer(result?.body)
            ? result.body
            : Buffer.from(String(result?.body ?? ""));
          res.writeHead(status, {
            "Content-Type":
              result?.contentType ??
              (status === 200
                ? "image/jpeg"
                : "application/json; charset=utf-8"),
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Content-Length": body.length,
          });
          res.end(body);
          return;
        }
        if (pathname === "/v1/chat" && req.method === "GET") {
          if (!chatHandler || typeof chatHandler.snapshot !== "function") {
            sendJson(res, 503, { ok: false, reason: "chat_unavailable" });
            return;
          }
          sendJson(res, 200, { ok: true, chat: chatHandler.snapshot() });
          return;
        }
        if (pathname === "/v1/chat" && req.method === "POST") {
          if (!chatHandler || typeof chatHandler.handle !== "function") {
            sendJson(res, 503, { ok: false, reason: "chat_unavailable" });
            return;
          }
          if (!isJsonContentType(req.headers["content-type"])) {
            sendJson(res, 415, { ok: false, reason: "unsupported_media_type" });
            return;
          }
          const parsed = await readJsonBody(req, bodyLimitBytes);
          if (parsed.tooLarge) {
            sendTooLarge(req, res);
            return;
          }
          if (parsed.parseError) {
            sendJson(res, 400, { ok: false, reason: "invalid_json" });
            return;
          }
          const body = parsed.body;
          const text = typeof body.text === "string" ? body.text.trim() : "";
          if (!text) {
            sendJson(res, 400, { ok: false, reason: "text_required" });
            return;
          }
          if (text.length > MAX_INPUT_CHARS) {
            sendJson(res, 400, { ok: false, reason: "text_too_long" });
            return;
          }
          const mode = body.mode === undefined ? "auto" : body.mode;
          if (
            typeof mode !== "string" ||
            (!CHAT_MODES.includes(mode) && mode !== "task")
          ) {
            sendJson(res, 400, { ok: false, reason: "invalid_mode" });
            return;
          }
          let result;
          try {
            result = await chatHandler.handle({ text, mode });
          } catch {
            sendJson(res, 500, { ok: false, reason: "chat_failed" });
            return;
          }
          const snapshot =
            typeof chatHandler.snapshot === "function"
              ? chatHandler.snapshot()
              : { messages: [] };
          sendJson(res, 200, {
            ok: true,
            result,
            messages: Array.isArray(snapshot?.messages)
              ? snapshot.messages
              : [],
          });
          return;
        }
        if (pathname === "/v1/goals" && req.method === "POST") {
          if (!isJsonContentType(req.headers["content-type"])) {
            sendJson(res, 415, { ok: false, reason: "unsupported_media_type" });
            return;
          }
          const parsed = await readJsonBody(req, bodyLimitBytes);
          if (parsed.tooLarge) {
            sendTooLarge(req, res);
            return;
          }
          if (parsed.parseError) {
            sendJson(res, 400, { ok: false, reason: "invalid_json" });
            return;
          }
          const result = await daemon.submitGoal(parsed.body);
          sendJson(res, result.status, result.body);
          return;
        }
        if (
          (pathname === "/v1/voice/start" || pathname === "/v1/voice/stop") &&
          req.method === "POST"
        ) {
          const handler =
            pathname === "/v1/voice/start"
              ? daemon.voiceStart
              : daemon.voiceStop;
          if (typeof handler !== "function") {
            sendJson(res, 503, { ok: false, reason: "voice_unavailable" });
            return;
          }
          const result =
            pathname === "/v1/voice/start"
              ? await handler({})
              : await handler();
          sendJson(res, result.status, result.body);
          return;
        }
        if (pathname === "/v1/confirm" && req.method === "POST") {
          if (!isJsonContentType(req.headers["content-type"])) {
            sendJson(res, 415, { ok: false, reason: "unsupported_media_type" });
            return;
          }
          const parsed = await readJsonBody(req, bodyLimitBytes);
          if (parsed.tooLarge) {
            sendTooLarge(req, res);
            return;
          }
          if (parsed.parseError) {
            sendJson(res, 400, { ok: false, reason: "invalid_json" });
            return;
          }
          const result = await daemon.answerConfirm(parsed.body);
          sendJson(res, result.status, result.body);
          return;
        }
        const known =
          pathname === "/v1/snapshot" ||
          pathname === "/v1/status" ||
          pathname === "/v1/events" ||
          pathname === "/v1/desk/state" ||
          pathname === "/v1/desk/events" ||
          pathname === "/v1/desk/screen.jpg" ||
          pathname === "/v1/goals" ||
          pathname === "/v1/confirm" ||
          pathname === "/v1/chat" ||
          pathname === "/v1/voice/start" ||
          pathname === "/v1/voice/stop";
        sendJson(res, known ? 405 : 404, {
          ok: false,
          reason: known ? "method_not_allowed" : "not_found",
        });
        return;
      }

      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { ok: false, reason: "method_not_allowed" });
        return;
      }
      const asset = staticFile(deskDir, pathname);
      if (asset.status !== 200) {
        sendText(res, asset.status, `${asset.reason}\n`);
        return;
      }
      const data = readFileSync(asset.filePath);
      res.writeHead(200, {
        "Content-Type": asset.contentType,
        "Content-Length": data.length,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": STATIC_CSP,
      });
      if (req.method === "HEAD") res.end();
      else res.end(data);
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, reason: "internal_error" });
      } else if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          // Connection already closed.
        }
      }
    }
  }

  function sendTooLarge(req, res) {
    res.writeHead(413, {
      "Content-Type": "application/json; charset=utf-8",
      Connection: "close",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify({ ok: false, reason: "payload_too_large" }));
    // Drain whatever the client still sends; the connection closes with the
    // response and the oversized body is never buffered past the cap.
    req.resume();
  }

  return {
    handle,
    closeSseClients,
    clientCount: () => sseClients.size,
  };
}
