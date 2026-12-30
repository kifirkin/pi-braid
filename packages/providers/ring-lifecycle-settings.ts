/**
 * Settings reader for the braid.providers blocks: probe freshness, the
 * ordered model-fallback list, the route-table transition diagnostics, and
 * the throttled emission of those diagnostics at session_start. Reads the
 * owner-owned settings file fresh on every call; no provider state.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createThrottledLogger } from "./log";
import { piAgentDir } from "./state-paths";
import {
  resolveModelChains,
  type ModelChainEntry,
} from "./virtual-router-chains";
import {
  resolveFallbackConfig,
  resolveLastResortMap,
  resolveRoutesConfig,
  type FallbackConfig,
  type RouteConfig,
} from "./ring-lifecycle-config";

// Probe steering
// A route whose probe MEASURED it as unable must not be engaged while that
// measurement still describes the route. The engine consults the recorded
// verdict at engage time and skips only what is both measured unable AND
// fresh; `degraded` stays eligible (a route with a small but spendable balance
// can still serve), and a route with no recorded probe is never skipped. The
// freshness bound is settings, not a code constant, so the owner can move it
// without a build.

/**
 * Default freshness bound (ms) for a recorded probe verdict. 15 minutes: far
 * below the ~5-10$/day quota window a Venice-class route resets over, so a
 * verdict stays actionable for a working block without pinning a route out of
 * the rotation for the rest of the day.
 */
export const DEFAULT_PROBE_FRESHNESS_MS = 900_000;

/**
 * A recorded probe verdict as the engine consumes it: pure data. Structurally
 * the persisted `lastProbe`, declared here so the engine never imports the
 * state store (`readRouteState` is the only reader; the caller resolves the
 * verdict and hands it over).
 */
export interface RouteProbeVerdict {
  /** Probe-layer vocabulary; only `"unavailable"` is acted on here. */
  state: string;
  /** Epoch ms the probe ran. */
  at: number;
  /** Why the probe could not read a healthy state (never a secret). */
  reason?: string;
}

/**
 * Pure resolver for braid.providers.probeFreshnessMs. Absent → the default.
 * A non-number or non-finite value is an inert malformed scalar: the default
 * stands and `diagnostic` names it (never dropped silently). `0` or a negative
 * value is the EXPLICIT off switch — the probe is ignored entirely — and
 * survives resolution verbatim.
 */
export function resolveProbeFreshnessMs(raw: unknown): {
  value: number;
  diagnostic?: string;
} {
  if (raw === undefined) return { value: DEFAULT_PROBE_FRESHNESS_MS };
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return {
      value: DEFAULT_PROBE_FRESHNESS_MS,
      diagnostic: "probeFreshnessMs: must be a finite number",
    };
  }
  return { value: raw };
}

/** The braid.providers blocks this package consumes, resolved fresh per call. */
export interface ProvidersSettings {
  fallback: FallbackConfig | null;
  /** source provider id → last-resort leg provider id; empty when unset/invalid. */
  lastResort: ReadonlyMap<string, string>;
  /** The ordered route table (empty when the routes key is absent or malformed). */
  routes: readonly RouteConfig[];
  /** True when the routes key is present in settings, even if it resolved empty. */
  routesConfigured: boolean;
  /**
   * Ordered model ids the key-class walk may move a turn to when no route
   * serves the dead turn's model id (`braid.providers.modelFallback`). Empty
   * when unset: the walk then behaves exactly as it does without the feature.
   */
  modelFallback: readonly string[];
  /**
   * The pi-level default model id (`settings.defaultModel`), read from the
   * same document because the virtual health router resolves its logical base
   * model through the route table and has no per-request anchor before the
   * session's first response. Null when the file carries none.
   */
  defaultModel: string | null;
  /**
   * How long (ms) a recorded `unavailable` probe verdict stays actionable at
   * engage time. `0` or negative disables probe steering entirely.
   */
  probeFreshnessMs: number;
  /**
   * Ordered model fallback chains (`braid.providers.chains`). Each valid chain
   * registers a selectable virtual model under the `braid` namespace. Empty
   * when unset or all entries invalid.
   */
  chains: readonly ModelChainEntry[];
  /**
   * Named, non-silent diagnostics for the current settings: skipped route
   * entries and the transition warnings below. The extension emits them once
   * the notify sink exists (see emitProvidersSettingsDiagnostics).
   */
  diagnostics: readonly string[];
}

function emptyProvidersSettings(): ProvidersSettings {
  return {
    fallback: null,
    lastResort: new Map(),
    routes: [],
    routesConfigured: false,
    modelFallback: [],
    defaultModel: null,
    probeFreshnessMs: DEFAULT_PROBE_FRESHNESS_MS,
    chains: [],
    diagnostics: [],
  };
}

/**
 * Pure resolver for braid.providers.modelFallback: an ordered list of model ids
 * the key-class walk may move a turn to when no route serves the dead turn's
 * model id. Absent → empty, so the feature is off and the walk is unchanged. A
 * non-array is inert with ONE diagnostic; each entry must be a non-empty string
 * (trimmed), an invalid entry is dropped and named by index, and duplicates are
 * dropped because a repeated id could only be asked twice. Order is preserved
 * because it is the owner's preference order.
 */
export function resolveModelFallback(raw: unknown): {
  value: string[];
  diagnostics: string[];
} {
  if (raw === undefined) return { value: [], diagnostics: [] };
  if (!Array.isArray(raw)) {
    return {
      value: [],
      diagnostics: ["modelFallback: must be an array of model ids"],
    };
  }
  const value: string[] = [];
  const diagnostics: string[] = [];
  raw.forEach((entry, index) => {
    if (typeof entry !== "string" || !entry.trim()) {
      diagnostics.push(`modelFallback[${index}]: must be a non-empty model id`);
      return;
    }
    const id = entry.trim();
    if (!value.includes(id)) value.push(id);
  });
  return { value, diagnostics };
}

/**
 * Read the whole braid.providers object from pi's agent directory settings
 * (`piAgentDir()`, honoring `PI_CODING_AGENT_DIR`), fresh on every call
 * (mirrors braid-settings.ts read-fresh; the file is owner-owned
 * — this only READS it). Never throws; absent/invalid → null / empty.
 *
 * Transition semantics (routes vs the legacy fallback/lastResort keys):
 *   - routes present → it wins. The legacy blocks are ignored (resolved to
 *     null / empty) and ONE diagnostic names them as ignored.
 *   - routes absent → the legacy blocks resolve exactly as before, plus ONE
 *     diagnostic naming the replacement routes shape when any legacy key is
 *     set (nothing to migrate ⇒ no warning).
 * `braid.providers.probeFreshnessMs` and `braid.providers.modelFallback` are
 * sibling keys, resolved in both branches: an unusable value leaves the
 * default in place plus ONE diagnostic.
 * Emission is deliberately NOT done here: this reader runs before the notify
 * sink is bound, so the extension emits `diagnostics` at session_start (see
 * emitProvidersSettingsDiagnostics).
 */
export function readProvidersSettingsFromSettings(): ProvidersSettings {
  try {
    const dir = piAgentDir();
    if (!dir) return emptyProvidersSettings();
    const file = join(dir, "settings.json");
    if (!existsSync(file)) return emptyProvidersSettings();
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as {
      defaultModel?: unknown;
      braid?: { providers?: unknown };
    };
    const defaultModel =
      typeof parsed?.defaultModel === "string" && parsed.defaultModel.trim()
        ? parsed.defaultModel.trim()
        : null;
    const providersRaw = parsed?.braid?.providers;
    const providers =
      providersRaw &&
      typeof providersRaw === "object" &&
      !Array.isArray(providersRaw)
        ? (providersRaw as Record<string, unknown>)
        : undefined;
    const routesConfigured = !!providers && "routes" in providers;
    const probeFreshness = resolveProbeFreshnessMs(providers?.probeFreshnessMs);
    const modelFallback = resolveModelFallback(providers?.modelFallback);
    const chainsResolved = resolveModelChains(providers?.chains);
    if (routesConfigured && providers) {
      const resolved = resolveRoutesConfig(providers.routes);
      const ignored: string[] = [];
      if (resolveFallbackConfig(providers.fallback))
        ignored.push("braid.providers.fallback");
      if (resolveLastResortMap(providers.lastResort).size > 0)
        ignored.push("braid.providers.lastResort");
      const diagnostics = [...resolved.diagnostics];
      if (probeFreshness.diagnostic)
        diagnostics.push(probeFreshness.diagnostic);
      diagnostics.push(...modelFallback.diagnostics);
      diagnostics.push(...chainsResolved.diagnostics);
      if (ignored.length > 0) {
        diagnostics.unshift(
          `braid.providers.routes is set — ignoring legacy ${ignored.join(" and ")}; ` +
            `the ordered routes array is the only source of provider registration order. Remove the legacy key(s).`,
        );
      }
      return {
        fallback: null,
        lastResort: new Map(),
        routes: resolved.routes,
        routesConfigured: true,
        modelFallback: modelFallback.value,
        defaultModel,
        probeFreshnessMs: probeFreshness.value,
        chains: chainsResolved.chains,
        diagnostics,
      };
    }
    const fallback = resolveFallbackConfig(providers?.fallback);
    const lastResort = resolveLastResortMap(providers?.lastResort);
    const diagnostics: string[] = [];
    if (fallback || lastResort.size > 0) {
      diagnostics.push(
        `braid.providers.routes is not set — braid.providers.fallback/lastResort still drive the legacy path. ` +
          `Replace them with the ordered routes array, e.g. "routes":[{"provider":"<id>","keys":"<ENV_PREFIX>"}, ...]; ` +
          `route order is the rotation order.`,
      );
    }
    if (probeFreshness.diagnostic) diagnostics.push(probeFreshness.diagnostic);
    diagnostics.push(...modelFallback.diagnostics);
    diagnostics.push(...chainsResolved.diagnostics);
    return {
      fallback,
      lastResort,
      routes: [],
      routesConfigured: false,
      modelFallback: modelFallback.value,
      defaultModel,
      probeFreshnessMs: probeFreshness.value,
      chains: chainsResolved.chains,
      diagnostics,
    };
  } catch {
    return emptyProvidersSettings();
  }
}

// One throttled sink per distinct diagnostic string: the same diagnostic is
// loud once per window and silent on repeats, while different diagnostics never
// suppress each other. Bounded by the number of distinct settings diagnostics.
const settingsDiagnosticLogs = new Map<
  string,
  ReturnType<typeof createThrottledLogger>
>();

/**
 * Emit settings diagnostics (skipped route entries + transition warnings) once
 * per distinct message per throttle window. Called by the extension at
 * session_start, after the notify sink is bound — the reader itself stays
 * silent on purpose (it runs before the sink exists; see
 * readProvidersSettingsFromSettings).
 */
export function emitProvidersSettingsDiagnostics(
  diagnostics: readonly string[],
): void {
  for (const diagnostic of diagnostics) {
    let log = settingsDiagnosticLogs.get(diagnostic);
    if (!log) {
      log = createThrottledLogger();
      settingsDiagnosticLogs.set(diagnostic, log);
    }
    log.occurrence(
      "warn",
      "providers/settings",
      `[pi-braid-providers] ${diagnostic}`,
    );
  }
}
