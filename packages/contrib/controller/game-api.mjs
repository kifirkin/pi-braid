// Loopback HTTP routes for the game infrastructure layer: window target,
// cached JPEG/luma frames, MJPEG live view, reflex skill control and the panic
// release kill switch. Routes plug into api.mjs after its auth gate. Imports
// never compile or spawn the Swift helper; the helper and skill engine are
// created lazily on the first macOS route call (or injected in tests).
import { createGameHelper, GameHelperError } from "./game-helper.mjs";
import {
  createSkillEngine,
  DEFAULT_KEY_WATCHDOG_MS,
  DEFAULT_MAX_CONCURRENT_SKILLS,
  DEFAULT_STREAM_FPS,
} from "./game-skills.mjs";

export const DEFAULT_GAME_CONFIG = Object.freeze({
  enabled: true,
  streamFps: DEFAULT_STREAM_FPS,
  keyWatchdogMs: DEFAULT_KEY_WATCHDOG_MS,
  maxConcurrentSkills: DEFAULT_MAX_CONCURRENT_SKILLS,
});

export const MAX_MJPEG_CLIENTS = 3;

const GAME_ROUTE_PATHS = new Set([
  "/v1/game/target",
  "/v1/game/frame",
  "/v1/game/frame.jpg",
  "/v1/game/frames.mjpeg",
  "/v1/game/skill",
  "/v1/game/skill/stop",
  "/v1/game/skills",
  "/v1/game/release",
]);

function parseRoiParam(searchParams) {
  const raw = searchParams.get("roi");
  if (!raw) return null;
  const parts = raw.split(",").map(Number);
  if (parts.length !== 4 || !parts.every(Number.isFinite)) return null;
  return parts;
}

function parseMaxEdge(searchParams, fallback = null) {
  const raw = searchParams.get("maxEdge");
  if (raw === null || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 16 || value > 8192) return fallback;
  return value;
}

function statusForGameError(err) {
  const code = String(err?.code ?? err?.error ?? "");
  if (
    code === "screen_recording_not_granted" ||
    code === "accessibility_not_granted" ||
    code === "GAME_HELPER_UNAVAILABLE" ||
    code === "GAME_HELPER_COMPILE_FAILED" ||
    code === "UNSUPPORTED_PLATFORM"
  ) {
    return 503;
  }
  return 400;
}

export function createGameApi({
  config = {},
  helper = null,
  skills = null,
  createHelperImpl = null,
  now = Date.now,
} = {}) {
  const cfg = { ...DEFAULT_GAME_CONFIG, ...(config ?? {}) };
  const streamFps = Number.isFinite(Number(cfg.streamFps))
    ? Math.min(30, Math.max(1, Number(cfg.streamFps)))
    : DEFAULT_STREAM_FPS;
  let localHelper = helper;
  let localSkills = skills;
  const mjpegClients = new Set();
  let closed = false;

  function getHelper() {
    if (localHelper) return localHelper;
    if (process.platform !== "darwin") {
      throw new GameHelperError(
        "game helper is only available on macOS",
        "UNSUPPORTED_PLATFORM",
      );
    }
    localHelper =
      typeof createHelperImpl === "function"
        ? createHelperImpl()
        : createGameHelper({ autoStart: true });
    return localHelper;
  }

  function getSkills() {
    if (localSkills) return localSkills;
    if (!helper && !localHelper) {
      // Creating the skill engine requires a helper; instantiate lazily.
    }
    localSkills = createSkillEngine({
      helper: getHelper(),
      maxConcurrent: cfg.maxConcurrentSkills,
    });
    return localSkills;
  }

  function getSkillsIfPresent() {
    return localSkills;
  }

  async function readJson(ctx) {
    const {
      req,
      isJsonContentType,
      readJsonBody,
      bodyLimitBytes,
      sendTooLarge,
      sendJson,
    } = ctx;
    if (typeof isJsonContentType === "function") {
      if (!isJsonContentType(req.headers?.["content-type"])) {
        sendJson(resOf(ctx), 415, {
          ok: false,
          reason: "unsupported_media_type",
        });
        return null;
      }
    }
    const parsed = await readJsonBody(req, bodyLimitBytes ?? 65536);
    if (parsed.tooLarge) {
      if (typeof sendTooLarge === "function") sendTooLarge(req, resOf(ctx));
      else
        sendJson(resOf(ctx), 413, { ok: false, reason: "payload_too_large" });
      return null;
    }
    if (parsed.parseError) {
      sendJson(resOf(ctx), 400, { ok: false, reason: "invalid_json" });
      return null;
    }
    return parsed.body ?? {};
  }

  function resOf(ctx) {
    return ctx.res;
  }

  function send(ctx, status, body) {
    if (typeof ctx.sendJson === "function") ctx.sendJson(ctx.res, status, body);
    else {
      const text = JSON.stringify(body);
      ctx.res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(text),
        "Cache-Control": "no-store",
      });
      ctx.res.end(text);
    }
  }

  async function handleTarget(ctx) {
    if (ctx.req.method !== "POST") {
      send(ctx, 405, { ok: false, reason: "method_not_allowed" });
      return;
    }
    const body = await readJson(ctx);
    if (body === null) return;
    const fields = {};
    for (const key of ["windowId", "pid", "appName", "titleSubstr"]) {
      if (body[key] !== undefined && body[key] !== null)
        fields[key] = body[key];
    }
    if (
      fields.windowId === undefined &&
      fields.pid === undefined &&
      fields.appName === undefined
    ) {
      send(ctx, 400, { ok: false, reason: "target_selector_required" });
      return;
    }
    try {
      const h = getHelper();
      if (typeof h.setWatchdog === "function") {
        try {
          await h.setWatchdog(cfg.keyWatchdogMs);
        } catch {
          // Watchdog set is advisory; the target call below is authoritative.
        }
      }
      const result = await h.target(fields);
      send(ctx, 200, { ...result, ok: true });
    } catch (err) {
      send(ctx, statusForGameError(err), {
        ok: false,
        reason: err?.code ?? "target_failed",
        error: String(err?.message ?? err),
      });
    }
  }

  async function handleFrame(ctx) {
    if (ctx.req.method !== "GET") {
      send(ctx, 405, { ok: false, reason: "method_not_allowed" });
      return;
    }
    const url = ctx.url;
    const format = (url.searchParams.get("format") ?? "jpeg").toLowerCase();
    if (!["jpeg", "luma", "rgba"].includes(format)) {
      send(ctx, 400, { ok: false, reason: "invalid_format" });
      return;
    }
    const fields = { format };
    const maxEdge = parseMaxEdge(url.searchParams);
    if (maxEdge !== null) fields.maxEdge = maxEdge;
    const roi = parseRoiParam(url.searchParams);
    if (roi !== null) fields.roi = roi;
    try {
      const result = await getHelper().frame(fields);
      send(ctx, 200, { ...result, ok: true, ageMs: result.ageMs ?? 0 });
    } catch (err) {
      send(ctx, statusForGameError(err), {
        ok: false,
        reason: err?.code ?? "frame_failed",
        error: String(err?.message ?? err),
      });
    }
  }

  async function handleFrameJpg(ctx) {
    if (ctx.req.method !== "GET" && ctx.req.method !== "HEAD") {
      send(ctx, 405, { ok: false, reason: "method_not_allowed" });
      return;
    }
    const url = ctx.url;
    const fields = { format: "jpeg" };
    const maxEdge = parseMaxEdge(url.searchParams);
    if (maxEdge !== null) fields.maxEdge = maxEdge;
    const roi = parseRoiParam(url.searchParams);
    if (roi !== null) fields.roi = roi;
    try {
      const result = await getHelper().frame(fields);
      const bytes = Buffer.from(String(result.jpegBase64 ?? ""), "base64");
      const headers = {
        "Content-Type": "image/jpeg",
        "Content-Length": bytes.length,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Width": String(result.width ?? result.pixelWidth ?? 0),
        "X-Height": String(result.height ?? result.pixelHeight ?? 0),
        "X-Age-Ms": String(result.ageMs ?? 0),
      };
      if (result.bounds) headers["X-Bounds"] = JSON.stringify(result.bounds);
      ctx.res.writeHead(200, headers);
      if (ctx.req.method === "HEAD") ctx.res.end();
      else ctx.res.end(bytes);
    } catch (err) {
      send(ctx, statusForGameError(err), {
        ok: false,
        reason: err?.code ?? "frame_failed",
        error: String(err?.message ?? err),
      });
    }
  }

  async function handleMjpeg(ctx) {
    if (ctx.req.method !== "GET") {
      send(ctx, 405, { ok: false, reason: "method_not_allowed" });
      return;
    }
    if (mjpegClients.size >= MAX_MJPEG_CLIENTS) {
      send(ctx, 429, { ok: false, reason: "too_many_streams" });
      return;
    }
    const { req, res, url } = ctx;
    const maxEdge = parseMaxEdge(url.searchParams, 960);
    res.writeHead(200, {
      "Content-Type": "multipart/x-mixed-replace; boundary=frame",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
    });
    const client = { closed: false, busy: false, timer: null };
    mjpegClients.add(client);
    const cleanup = () => {
      if (client.closed) return;
      client.closed = true;
      if (client.timer) clearInterval(client.timer);
      client.timer = null;
      mjpegClients.delete(client);
      req.removeListener("close", cleanup);
      res.removeListener("close", cleanup);
      res.removeListener("error", cleanup);
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // Socket already gone.
        }
      }
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);

    const tick = async () => {
      if (client.closed || res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      if (client.busy) return;
      client.busy = true;
      try {
        const result = await getHelper().frame({
          format: "jpeg",
          maxEdge,
        });
        if (client.closed || res.writableEnded || res.destroyed) return;
        const bytes = Buffer.from(String(result.jpegBase64 ?? ""), "base64");
        if (bytes.length === 0) return;
        res.write("--frame\r\n");
        res.write("Content-Type: image/jpeg\r\n");
        res.write(`Content-Length: ${bytes.length}\r\n\r\n`);
        res.write(bytes);
        res.write("\r\n");
      } catch {
        // A transient frame error leaves the stream open for the next tick;
        // the client can close or retry when the helper recovers.
      } finally {
        client.busy = false;
      }
    };
    const intervalMs = Math.max(50, Math.round(1000 / streamFps));
    client.timer = setInterval(() => {
      void tick();
    }, intervalMs);
    client.timer.unref?.();
    void tick();
  }

  async function handleSkillStart(ctx) {
    if (ctx.req.method !== "POST") {
      send(ctx, 405, { ok: false, reason: "method_not_allowed" });
      return;
    }
    const body = await readJson(ctx);
    if (body === null) return;
    const engine = getSkills();
    const result = engine.startSkill({
      kind: body.kind,
      params: body.params,
      profile: body.profile ?? null,
    });
    if (result.status === "rejected") {
      const status = result.error === "max_concurrent_skills" ? 409 : 400;
      send(ctx, status, { ok: false, ...result });
      return;
    }
    send(ctx, 200, { ok: true, ...result });
  }

  async function handleSkillGet(ctx) {
    if (ctx.req.method !== "GET") {
      send(ctx, 405, { ok: false, reason: "method_not_allowed" });
      return;
    }
    const id = ctx.url.searchParams.get("id");
    if (!id) {
      send(ctx, 400, { ok: false, reason: "id_required" });
      return;
    }
    const skill = getSkillsIfPresent()?.getSkill(id) ?? null;
    if (!skill) {
      send(ctx, 404, { ok: false, reason: "skill_not_found" });
      return;
    }
    send(ctx, 200, { ok: true, skill });
  }

  async function handleSkillStop(ctx) {
    if (ctx.req.method !== "POST") {
      send(ctx, 405, { ok: false, reason: "method_not_allowed" });
      return;
    }
    const body = await readJson(ctx);
    if (body === null) return;
    const engine = getSkills();
    const reason = typeof body.reason === "string" ? body.reason : "owner_stop";
    if (typeof body.id === "string" && body.id.trim()) {
      const result = await engine.stopSkill(body.id.trim(), reason);
      if (result?.ok === false) {
        send(ctx, 404, { ok: false, reason: "skill_not_found" });
        return;
      }
      send(ctx, 200, { ok: true, skill: result });
      return;
    }
    const stopped = await engine.stopAllSkills(reason);
    send(ctx, 200, { ok: true, stopped });
  }

  async function handleSkillsList(ctx) {
    if (ctx.req.method !== "GET") {
      send(ctx, 405, { ok: false, reason: "method_not_allowed" });
      return;
    }
    const list = getSkillsIfPresent()?.listSkills() ?? [];
    send(ctx, 200, { ok: true, skills: list });
  }

  async function handleRelease(ctx) {
    if (ctx.req.method !== "POST") {
      send(ctx, 405, { ok: false, reason: "method_not_allowed" });
      return;
    }
    let released = 0;
    try {
      if (localHelper && typeof localHelper.panicRelease === "function") {
        const result = await localHelper.panicRelease();
        released = Number(result?.released ?? 0);
      }
      const engine = getSkillsIfPresent();
      if (engine) {
        // stopAllSkills also calls panicRelease and stops running skills.
        await engine.stopAllSkills("panic_release");
      }
      send(ctx, 200, { ok: true, released });
    } catch (err) {
      send(ctx, statusForGameError(err), {
        ok: false,
        reason: err?.code ?? "release_failed",
        error: String(err?.message ?? err),
      });
    }
  }

  async function handleGame(ctx) {
    const { pathname } = ctx;
    if (!GAME_ROUTE_PATHS.has(pathname)) return false;
    if (cfg.enabled === false) {
      send(ctx, 503, { ok: false, reason: "game_disabled" });
      return true;
    }
    if (pathname === "/v1/game/target") await handleTarget(ctx);
    else if (pathname === "/v1/game/frame") await handleFrame(ctx);
    else if (pathname === "/v1/game/frame.jpg") await handleFrameJpg(ctx);
    else if (pathname === "/v1/game/frames.mjpeg") await handleMjpeg(ctx);
    else if (pathname === "/v1/game/skill") {
      if (ctx.req.method === "GET") await handleSkillGet(ctx);
      else await handleSkillStart(ctx);
    } else if (pathname === "/v1/game/skill/stop") await handleSkillStop(ctx);
    else if (pathname === "/v1/game/skills") await handleSkillsList(ctx);
    else if (pathname === "/v1/game/release") await handleRelease(ctx);
    return true;
  }

  async function close() {
    if (closed) return;
    closed = true;
    for (const client of [...mjpegClients]) {
      if (client.timer) clearInterval(client.timer);
      client.timer = null;
      client.closed = true;
    }
    mjpegClients.clear();
    if (localSkills && typeof localSkills.close === "function") {
      try {
        await localSkills.close();
      } catch {
        // Closing an already-idle engine has nothing left to clean.
      }
    }
    if (localHelper && typeof localHelper.close === "function") {
      try {
        await localHelper.close();
      } catch {
        // A helper that never spawned needs no close.
      }
    }
  }

  return {
    config: cfg,
    handleGame,
    getHelper,
    getSkills,
    close,
    mjpegClientCount: () => mjpegClients.size,
  };
}

let defaultGameApi = null;

/** Route dispatcher plug for api.mjs. Pass a shared `api` instance from the
 *  daemon, or omit it for a module-level singleton (CLI/tests). */
export async function mountGameRoutes(ctx = {}) {
  const api =
    ctx.api ??
    defaultGameApi ??
    (defaultGameApi = createGameApi({
      config: ctx.config,
      helper: ctx.helper,
      skills: ctx.skills,
    }));
  return api.handleGame(ctx);
}

export function resetDefaultGameApi() {
  const previous = defaultGameApi;
  defaultGameApi = null;
  return previous;
}
