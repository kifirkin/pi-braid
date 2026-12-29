// TCP connect timeout for pi-core's global HTTP dispatcher.
//
// pi-core `configureHttpDispatcher` builds an undici `EnvHttpProxyAgent` with
// `connect: { autoSelectFamilyAttemptTimeout: 2000 }` and no `connect.timeout`,
// which leaves undici's default 10,000ms TCP connect timeout
// (undici `lib/core/connect.js`: `timeout = timeout == null ? 10e3 : timeout`).
// Under VPN/tunnel routes and congested mobile links, 10s cuts legitimate TCP
// handshakes with `UND_ERR_CONNECT_TIMEOUT` (observed in the high-load review
// across kimi-coding and commandcode turns). Raising only `connect.timeout` to
// 25s (20-30s band) preserves every other dispatcher setting pi-core chose.

import { createLogger } from "../../../lib/core/logger.js";
import { readSettingsFile } from "../../../lib/config/per-tool-settings.js";

const log = createLogger("http-connect-timeout");

export const DEFAULT_HTTP_CONNECT_TIMEOUT_MS = 25_000;
export const DEFAULT_HTTP_IDLE_TIMEOUT_MS = 300_000;
export const MIN_HTTP_CONNECT_TIMEOUT_MS = 5_000;
export const MAX_HTTP_CONNECT_TIMEOUT_MS = 120_000;
const DEFAULT_AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS = 2_000;

/** Track dispatchers installed by braid so repeated hooks never rebuild them. */
const appliedDispatchers = new WeakSet<object>();

export function resolveHttpConnectTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
  settings: Record<string, unknown> = {},
): number {
  const envRaw = env.BRAID_HTTP_CONNECT_TIMEOUT_MS;
  const pick = (raw: unknown): number | undefined => {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw === "string" && raw.trim().toLowerCase() === "disabled") return 0;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };
  const raw = pick(envRaw) ?? pick(settings.httpConnectTimeoutMs);
  if (raw === undefined) return DEFAULT_HTTP_CONNECT_TIMEOUT_MS;
  if (raw === 0) return 0;
  if (raw < 0) return DEFAULT_HTTP_CONNECT_TIMEOUT_MS;
  return Math.min(
    MAX_HTTP_CONNECT_TIMEOUT_MS,
    Math.max(MIN_HTTP_CONNECT_TIMEOUT_MS, Math.floor(raw)),
  );
}

export function resolveHttpIdleTimeoutMsForDispatcher(
  settings: Record<string, unknown> = {},
): number {
  const raw = Number(settings.httpIdleTimeoutMs);
  if (Number.isFinite(raw) && raw >= 0) return Math.floor(raw);
  return DEFAULT_HTTP_IDLE_TIMEOUT_MS;
}

export function buildConnectDispatcherOptions(
  bodyTimeoutMs: number,
  connectTimeoutMs: number,
): Record<string, unknown> {
  return {
    allowH2: false,
    proxyTunnel: true,
    bodyTimeout: bodyTimeoutMs,
    headersTimeout: bodyTimeoutMs,
    connect: {
      autoSelectFamilyAttemptTimeout: DEFAULT_AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS,
      timeout: connectTimeoutMs,
    },
  };
}

export interface UndiciLike {
  EnvHttpProxyAgent: new (opts: Record<string, unknown>) => object;
  getGlobalDispatcher(): object | undefined;
  setGlobalDispatcher(dispatcher: object): void;
}

/**
 * Replace pi-core's global dispatcher with an equivalent `EnvHttpProxyAgent`
 * carrying `connect.timeout = connectTimeoutMs`. Does NOT call `undici.install()`
 * (global fetch stays pi-core's). Old dispatcher is left for in-flight requests
 * and idle keep-alive expiry rather than aborted mid-request. Never throws.
 */
export function applyHttpConnectTimeoutWithUndici(
  undici: UndiciLike,
  options: {
    connectTimeoutMs?: number;
    bodyTimeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    settings?: Record<string, unknown>;
  } = {},
): { applied: boolean; connectTimeoutMs: number; reason: string } {
  const settings = options.settings ?? readSettingsFile();
  const connectTimeoutMs =
    options.connectTimeoutMs ?? resolveHttpConnectTimeoutMs(options.env ?? process.env, settings);
  if (!(connectTimeoutMs > 0)) {
    return { applied: false, connectTimeoutMs, reason: "disabled" };
  }
  const bodyTimeoutMs = options.bodyTimeoutMs ?? resolveHttpIdleTimeoutMsForDispatcher(settings);
  try {
    const current = undici.getGlobalDispatcher();
    if (current && appliedDispatchers.has(current)) {
      return { applied: false, connectTimeoutMs, reason: "already_applied" };
    }
    const next = new undici.EnvHttpProxyAgent(
      buildConnectDispatcherOptions(bodyTimeoutMs, connectTimeoutMs),
    );
    undici.setGlobalDispatcher(next);
    appliedDispatchers.add(next);
    return { applied: true, connectTimeoutMs, reason: "applied" };
  } catch (err) {
    log.debug("[http-connect-timeout] apply failed (non-fatal):", err);
    return { applied: false, connectTimeoutMs, reason: "error" };
  }
}

export async function applyHttpConnectTimeout(
  options: {
    connectTimeoutMs?: number;
    bodyTimeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    settings?: Record<string, unknown>;
  } = {},
): Promise<{ applied: boolean; connectTimeoutMs: number; reason: string }> {
  try {
    // Loaded dynamically so environments without resolvable undici degrade
    // to pi-core's own dispatcher rather than failing extension load.
    const undici = (await import("undici")) as unknown as UndiciLike;
    return applyHttpConnectTimeoutWithUndici(undici, options);
  } catch (err) {
    log.debug("[http-connect-timeout] undici load failed (non-fatal):", err);
    return { applied: false, connectTimeoutMs: 0, reason: "unavailable" };
  }
}
