// Live screen image provider for the Skydive Cockpit. It first tries the game
// stream frame endpoint on loopback (when the game infra is installed), then
// falls back to the controller's existing ScreenCaptureKit capture helper.
// Missing screen permission returns a structured 503 JSON body instead of
// throwing, so the Cockpit can show a clear message.
import { readFileSync } from "node:fs";
import { createCaptureAdapter } from "./adapters.mjs";

export const GAME_FRAME_PROBE_TIMEOUT_MS = 600;
export const DEFAULT_CAPTURE_INTERVAL_MS = 120;
export const DEFAULT_SCREEN_EDGE = 1280;
export const DEFAULT_SCREEN_QUALITY = 75;
export const SCREEN_STATUS_CACHE_MS = 10000;

function jsonError(status, reason) {
  return {
    status,
    contentType: "application/json; charset=utf-8",
    body: Buffer.from(JSON.stringify({ ok: false, reason })),
  };
}

export function createDeskScreenProvider({
  getPort = () => 0,
  getToken = () => null,
  fetchImpl = globalThis.fetch,
  captureFactory = (options) => createCaptureAdapter(options),
  now = () => Date.now(),
  gameProbeMs = GAME_FRAME_PROBE_TIMEOUT_MS,
  minCaptureIntervalMs = DEFAULT_CAPTURE_INTERVAL_MS,
  maxEdge = DEFAULT_SCREEN_EDGE,
  jpegQuality = DEFAULT_SCREEN_QUALITY,
} = {}) {
  let capture = null;
  let captureStatus = null;
  let captureStatusAt = -Infinity;
  let lastCapture = null;
  let captureInFlight = null;

  async function gameFrame() {
    const port = Number(getPort());
    const token = getToken();
    if (
      !Number.isInteger(port) ||
      port <= 0 ||
      typeof token !== "string" ||
      !token
    ) {
      return null;
    }
    if (typeof fetchImpl !== "function") return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), gameProbeMs);
    timer.unref?.();
    try {
      const response = await fetchImpl(
        `http://127.0.0.1:${port}/v1/game/frame.jpg`,
        {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        },
      );
      if (!response || response.ok !== true) return null;
      const type = String(response.headers?.get?.("content-type") ?? "");
      if (type && !type.startsWith("image/")) return null;
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length === 0) return null;
      return {
        status: 200,
        contentType: type || "image/jpeg",
        body: buffer,
        source: "game",
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function captureAdapterStatus() {
    const time = now();
    if (
      captureStatus !== null &&
      time - captureStatusAt < SCREEN_STATUS_CACHE_MS
    ) {
      return captureStatus;
    }
    try {
      if (!capture) capture = captureFactory({ maxEdge, jpegQuality });
      captureStatus =
        typeof capture.status === "function" ? capture.status() : null;
    } catch {
      captureStatus = null;
    }
    captureStatusAt = time;
    return captureStatus;
  }

  async function captureFrame() {
    const time = now();
    if (lastCapture && time - lastCapture.at < minCaptureIntervalMs) {
      return lastCapture.result;
    }
    if (captureInFlight) return captureInFlight;
    captureInFlight = (async () => {
      try {
        if (!capture) capture = captureFactory({ maxEdge, jpegQuality });
        const status = captureAdapterStatus();
        if (status && status.screenRecording === false) {
          return jsonError(503, "screen_recording_not_granted");
        }
        if (typeof capture.capture !== "function") {
          return jsonError(503, "capture_unavailable");
        }
        const captured = await capture.capture({ maxEdge, jpegQuality });
        const path =
          captured && captured.image && typeof captured.image.path === "string"
            ? captured.image.path
            : null;
        if (!path) return jsonError(503, "capture_missing");
        const bytes = readFileSync(path);
        if (!bytes || bytes.length === 0) {
          return jsonError(503, "capture_empty");
        }
        const result = {
          status: 200,
          contentType: "image/jpeg",
          body: bytes,
          source: "capture",
          width: captured.image.width ?? null,
          height: captured.image.height ?? null,
        };
        lastCapture = { at: now(), result };
        return result;
      } catch (err) {
        const reason =
          typeof err?.reason === "string" && err.reason
            ? err.reason
            : typeof err?.code === "string" && err.code
              ? err.code
              : "capture_unavailable";
        return jsonError(503, reason);
      } finally {
        captureInFlight = null;
      }
    })();
    return captureInFlight;
  }

  async function screenJpeg() {
    const game = await gameFrame();
    if (game) return game;
    return captureFrame();
  }

  return { screenJpeg, gameFrame, captureFrame };
}
