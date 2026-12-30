/**
 * Local HTTP + SSE surface: POST /v1/message returns immediately, deltas and
 * task lifecycle events stream over GET /v1/events, and status/tasks/stop
 * endpoints drive the CLI and voice bridges.
 */
import { createServer as createHttpServer } from "node:http";

export function createServer({
  planner,
  workerManager,
  store,
  events,
  meta = {},
}) {
  const startedAt = Date.now();
  const sseClients = new Set();
  const unsubscribe = events.subscribe((event) => {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of [...sseClients]) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  });

  const heartbeat = setInterval(() => {
    for (const res of [...sseClients]) {
      try {
        res.write(": ping\n\n");
      } catch {
        sseClients.delete(res);
      }
    }
  }, 15_000);
  heartbeat.unref?.();

  const sendJson = (res, status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(text),
    });
    res.end(text);
  };

  const readBody = (req) =>
    new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > 1_000_000) {
          reject(new Error("request body too large"));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        try {
          const raw = Buffer.concat(chunks).toString("utf8");
          resolve(raw ? JSON.parse(raw) : {});
        } catch (error) {
          reject(new Error(`invalid JSON: ${error.message}`));
        }
      });
      req.on("error", reject);
    });

  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    try {
      if (req.method === "GET" && url.pathname === "/v1/status") {
        const counts = store.taskCounts();
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          uptimeMs: Date.now() - startedAt,
          activeTurn: planner.status().active,
          activeTurnId: planner.status().activeTurnId,
          activeWorkers: workerManager.activeCount(),
          runningTasks: counts.running || 0,
          queuedTasks: counts.queued || 0,
          taskCounts: counts,
          dbPath: store.dbPath,
          model: meta.model || null,
          messageCount: store.messageCount(),
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/tasks") {
        sendJson(res, 200, {
          ok: true,
          tasks: store.listTasks({ limit: 100 }),
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write(
          `data: ${JSON.stringify({ type: "connected", ts: Date.now(), pid: process.pid })}\n\n`,
        );
        sseClients.add(res);
        req.on("close", () => {
          sseClients.delete(res);
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/message") {
        let body;
        try {
          body = await readBody(req);
        } catch (error) {
          sendJson(res, 400, { ok: false, error: error.message });
          return;
        }
        const text = String(body.text ?? "").trim();
        if (!text) {
          sendJson(res, 400, { ok: false, error: "text is required" });
          return;
        }
        const turnId =
          body.turnId ||
          `turn_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const ack = events.emit("turn_ack", {
          turnId,
          textLength: text.length,
        });
        let submitted;
        try {
          submitted = planner.submitUser({ text, turnId });
        } catch (error) {
          sendJson(res, 500, { ok: false, error: error.message });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          turnId: submitted.turnId,
          ackTs: ack.ts,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/stop") {
        sendJson(res, 200, { ok: true, stopping: true });
        setImmediate(() => meta.onStop?.());
        return;
      }

      sendJson(res, 404, { ok: false, error: "not found" });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  const close = () =>
    new Promise((resolve) => {
      clearInterval(heartbeat);
      unsubscribe?.();
      for (const res of [...sseClients]) {
        try {
          res.end();
        } catch {
          // Client may already be disconnected.
        }
      }
      sseClients.clear();
      server.close(() => resolve());
      server.closeAllConnections?.();
    });

  return { server, close, sseClients };
}
