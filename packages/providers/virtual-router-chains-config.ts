/**
 * virtual-router-chains-config.ts — `braid.providers.chains` constants, types
 * and strict settings resolver. Pure data, no I/O, no runtime state.
 */

// Defaults

/** Route-death / probe freshness window for a leg (ms). */
export const DEFAULT_CHAIN_PRIMARY_HEALTH_MS = 60_000;
/** Short cooldown for transient failures (5xx/timeout/network/overload). */
export const DEFAULT_CHAIN_LEG_COOLDOWN_MS = 60_000;
/** Medium cooldown for rate-limit failures (429 / too many requests). */
export const DEFAULT_CHAIN_RATE_LIMIT_COOLDOWN_MS = 180_000;
/** Long cooldown for hard quota/billing/401/403 failures. */
export const DEFAULT_CHAIN_QUOTA_COOLDOWN_MS = 600_000;
/** Maximum chain-initiated retry flips in one failure episode. */
export const MAX_CHAIN_RETRY_FLIPS = 3;

/**
 * Marker appended to a chain leg's failed message so pi-core's own retry
 * classifier re-runs the turn (it carries pi-ai's retry phrase "Provider
 * returned error"). Kept verbatim in one place so tests can pin its wording.
 */
export const CHAIN_RETRY_MARKER =
  " — [pi-braid-providers] Provider returned error; moving to next model in fallback chain, retrying.";

/** Provider namespace every chain virtual model is registered under. */
export const CHAIN_VIRTUAL_PROVIDER = "braid";

// Config types and resolver

export interface ModelChainLeg {
  /** Provider id owning the credentials/route that serves this leg. */
  provider: string;
  /** Physical model id to dispatch on this provider. */
  model: string;
  /** Optional API endpoint override carried on the routed model object. */
  baseUrl?: string;
}

export interface ModelChainConfig {
  /** Virtual model id registered under the `braid` namespace. */
  name: string;
  /** Ordered legs; order IS preference (primary first). */
  legs: readonly ModelChainLeg[];
  /** Freshness bound for recorded route deaths/probe verdicts (ms). */
  primaryHealthMs?: number;
  /** Short cooldown for transient failures (ms). */
  legCooldownMs?: number;
  /** Medium cooldown for rate-limit failures (ms). */
  rateLimitCooldownMs?: number;
  /** Long cooldown for hard quota/auth failures (ms). */
  quotaCooldownMs?: number;
  /** Optional friendly name shown in `/model`. */
  displayName?: string;
}

export interface ModelChainEntry {
  name: string;
  legs: readonly ModelChainLeg[];
  primaryHealthMs: number;
  legCooldownMs: number;
  rateLimitCooldownMs: number;
  quotaCooldownMs: number;
  displayName?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function nonNegativeFinite(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

const CHAIN_NAME_PATTERN = /^[a-zA-Z0-9._-]+$/;

/**
 * Parse `braid.providers.chains` into validated entries with named diagnostics.
 * Invalid entries are skipped with a diagnostic naming index and field; a
 * duplicate (provider, model) pair inside one chain is deduplicated keeping
 * the first, and the reserved `auto` id is refused so `braid/auto` stays owned
 * by the health router.
 */
export function resolveModelChains(raw: unknown): {
  chains: readonly ModelChainEntry[];
  diagnostics: readonly string[];
} {
  const diagnostics: string[] = [];
  if (raw === undefined) return { chains: [], diagnostics };
  if (!Array.isArray(raw)) {
    return {
      chains: [],
      diagnostics: ["chains: must be an array of model-chain objects"],
    };
  }
  const out: ModelChainEntry[] = [];
  const seenNames = new Set<string>();
  raw.forEach((entry, index) => {
    const at = `chains[${index}]`;
    if (!isRecord(entry)) {
      diagnostics.push(`${at}: must be an object`);
      return;
    }
    const name = nonEmpty(entry.name);
    if (!name || !CHAIN_NAME_PATTERN.test(name)) {
      diagnostics.push(
        `${at}.name: must be a non-empty id of letters, digits, '.', '_' or '-'`,
      );
      return;
    }
    if (name === "auto") {
      diagnostics.push(`${at}.name: "auto" is reserved for the health router`);
      return;
    }
    if (seenNames.has(name)) {
      diagnostics.push(`${at}.name: duplicate chain name "${name}"`);
      return;
    }
    seenNames.add(name);

    if (!Array.isArray(entry.legs)) {
      diagnostics.push(`${at}.legs: must be an array of chain legs`);
      return;
    }
    const legs: ModelChainLeg[] = [];
    const seenLegKeys = new Set<string>();
    entry.legs.forEach((legRaw, legIndex) => {
      const lat = `${at}.legs[${legIndex}]`;
      if (!isRecord(legRaw)) {
        diagnostics.push(`${lat}: must be an object`);
        return;
      }
      const provider = nonEmpty(legRaw.provider);
      const model = nonEmpty(legRaw.model);
      if (!provider) {
        diagnostics.push(`${lat}.provider: required non-empty string`);
      }
      if (!model) {
        diagnostics.push(`${lat}.model: required non-empty string`);
      }
      if (!provider || !model) return;
      const key = `${provider}/${model}`;
      if (seenLegKeys.has(key)) return; // duplicate leg: first occurrence wins
      seenLegKeys.add(key);
      const leg: ModelChainLeg = { provider, model };
      if (legRaw.baseUrl !== undefined) {
        if (typeof legRaw.baseUrl !== "string" || !legRaw.baseUrl.trim()) {
          diagnostics.push(`${lat}.baseUrl: must be an http(s) URL string`);
          return;
        }
        try {
          const parsed = new URL(legRaw.baseUrl);
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            diagnostics.push(`${lat}.baseUrl: must use http or https`);
            return;
          }
          leg.baseUrl = legRaw.baseUrl.trim();
        } catch {
          diagnostics.push(`${lat}.baseUrl: must be a valid URL`);
          return;
        }
      }
      legs.push(leg);
    });
    if (legs.length === 0) {
      diagnostics.push(`${at}: must carry at least one valid leg`);
      return;
    }

    const numeric = (
      field:
        | "primaryHealthMs"
        | "legCooldownMs"
        | "rateLimitCooldownMs"
        | "quotaCooldownMs",
      fallback: number,
    ): number => {
      const rawValue = entry[field];
      if (rawValue === undefined) return fallback;
      const parsed = nonNegativeFinite(rawValue);
      if (parsed === null) {
        diagnostics.push(
          `${at}.${field}: must be a non-negative finite number`,
        );
        return fallback;
      }
      return parsed;
    };
    const primaryHealthMs = numeric(
      "primaryHealthMs",
      DEFAULT_CHAIN_PRIMARY_HEALTH_MS,
    );
    const legCooldownMs = numeric(
      "legCooldownMs",
      DEFAULT_CHAIN_LEG_COOLDOWN_MS,
    );
    const rateLimitCooldownMs = numeric(
      "rateLimitCooldownMs",
      DEFAULT_CHAIN_RATE_LIMIT_COOLDOWN_MS,
    );
    const quotaCooldownMs = numeric(
      "quotaCooldownMs",
      DEFAULT_CHAIN_QUOTA_COOLDOWN_MS,
    );

    let displayName: string | undefined;
    if (entry.displayName !== undefined) {
      const parsed = nonEmpty(entry.displayName);
      if (!parsed) {
        diagnostics.push(`${at}.displayName: must be a non-empty string`);
      } else {
        displayName = parsed;
      }
    }

    out.push({
      name,
      legs,
      primaryHealthMs,
      legCooldownMs,
      rateLimitCooldownMs,
      quotaCooldownMs,
      ...(displayName ? { displayName } : {}),
    });
  });
  return { chains: out, diagnostics };
}
