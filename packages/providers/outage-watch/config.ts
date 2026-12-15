/**
 * Outage-watch configuration: the cross-package notify slot key, threshold
 * types and defaults, state-file paths and the braid.providers.outage resolver.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { piAgentDir } from "../state-paths";

// Cross-package notify seam
/**
 * Process-global slot the telegram package writes its outbound sender into
 * and this module reads at transition time (same seam pattern as
 * WATCHDOG_TG_SIGNAL_KEY and KEY_RING_FEEDBACK_KEY). The literal MUST stay in
 * sync with packages/telegram/src/index.ts PROVIDER_OUTAGE_NOTIFY_KEY. An
 * absent slot (telegram not loaded or no token) is not an error: the
 * transition still logs and its message text reports the missing channel.
 */
export const PROVIDER_OUTAGE_NOTIFY_KEY = "__braid_provider_outage_notify";

/** Send one plain-text line to the owner. Returns false when not delivered. */
export type ProviderOutageNotifySender = (
  text: string,
) => boolean | Promise<boolean>;

/** Read the published notifier, if any. */
export function readOutageNotifySender(): ProviderOutageNotifySender | null {
  const fn = (globalThis as Record<string, unknown>)[
    PROVIDER_OUTAGE_NOTIFY_KEY
  ];
  return typeof fn === "function" ? (fn as ProviderOutageNotifySender) : null;
}

// Config

export interface OutageConfig {
  /** Master switch; false makes the watcher an inert no-op. */
  enabled: boolean;
  /** Consecutive connectivity failures needed to open the breaker. */
  failureThreshold: number;
  /** The failure streak must fit inside this window, else it restarts. */
  failureWindowMs: number;
  /** Probe cadence while open; also the half-open cooldown for real calls. */
  probeIntervalMs: number;
  /** One probe attempt must answer within this budget. */
  probeTimeoutMs: number;
  /** A session failing for at least this long gets one stall line. */
  stallThresholdMs: number;
  /** Per-route per-status floor for the machine-global notify record. */
  notifyFloorMs: number;
}

export const DEFAULT_OUTAGE_CONFIG: OutageConfig = {
  enabled: true,
  failureThreshold: 3,
  failureWindowMs: 5 * 60 * 1000,
  probeIntervalMs: 60 * 1000,
  probeTimeoutMs: 3 * 1000,
  stallThresholdMs: 10 * 60 * 1000,
  notifyFloorMs: 60 * 1000,
};

/** One route the watcher may open a breaker for (URL is optional). */
export interface OutageRouteTarget {
  readonly providerId: string;
  /** Base URL a bounded probe can reach; absent means real-call half-open only. */
  readonly url?: string;
}

/** Settings file location, mirroring the watchdog config convention
 *  (core's `extensions/self/watchdog/config.ts`: `PI_CODING_AGENT_DIR` when
 *  set, else `~/.pi/agent`). The read deliberately accepts any override,
 *  relative included, because pi's own `getAgentDir()` passes one through and
 *  a settings read must look where pi looks. The claim path below is a WRITE
 *  and therefore stricter: it goes through `piAgentDir()`, which refuses an
 *  override that names no absolute directory, so a state file can never land
 *  beside the cwd. */
export function defaultOutageSettingsPath(): string {
  const dir =
    process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  return join(dir, "settings.json");
}

/** The machine-global notify floor record (dedupe only, never state-of-truth),
 *  or `null` when no absolute state directory can be resolved: the watcher
 *  then notifies without a claim file rather than writing one beside the cwd. */
export function defaultOutageClaimPath(): string | null {
  const dir = piAgentDir();
  return dir ? join(dir, ".provider-outage-notify.json") : null;
}

function positiveFinite(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}

function positiveInteger(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
}

/**
 * Resolve `braid.providers.outage` from a settings.json document. Every
 * field is optional and validated on its own; an absent/invalid file or
 * block, or an invalid field, falls back to the code default. No env vars.
 */
export function resolveOutageConfig(raw: unknown): OutageConfig {
  const block = (raw as { braid?: { providers?: { outage?: unknown } } } | null)
    ?.braid?.providers?.outage;
  if (!block || typeof block !== "object" || Array.isArray(block)) {
    return { ...DEFAULT_OUTAGE_CONFIG };
  }
  const b = block as Record<string, unknown>;
  const cfg: OutageConfig = { ...DEFAULT_OUTAGE_CONFIG };
  if (typeof b.enabled === "boolean") cfg.enabled = b.enabled;
  const failures = positiveInteger(b.failures);
  const windowMs = positiveFinite(b.windowMs);
  const probeIntervalMs = positiveFinite(b.probeIntervalMs);
  const probeTimeoutMs = positiveFinite(b.probeTimeoutMs);
  const stallMs = positiveFinite(b.stallMs);
  const notifyFloorMs = positiveFinite(b.notifyFloorMs);
  if (failures !== undefined) cfg.failureThreshold = failures;
  if (windowMs !== undefined) cfg.failureWindowMs = windowMs;
  if (probeIntervalMs !== undefined) cfg.probeIntervalMs = probeIntervalMs;
  if (probeTimeoutMs !== undefined) cfg.probeTimeoutMs = probeTimeoutMs;
  if (stallMs !== undefined) cfg.stallThresholdMs = stallMs;
  if (notifyFloorMs !== undefined) cfg.notifyFloorMs = notifyFloorMs;
  return cfg;
}

/** Read and resolve the settings file; never throws, absent file is defaults. */
export function loadOutageConfig(
  settingsPath: string = defaultOutageSettingsPath(),
): OutageConfig {
  let raw: unknown;
  try {
    if (existsSync(settingsPath)) {
      raw = JSON.parse(readFileSync(settingsPath, "utf-8"));
    }
  } catch {
    // Non-fatal: a corrupt settings file resolves to the defaults, exactly
    // as the other provider settings readers treat it.
  }
  return resolveOutageConfig(raw);
}
