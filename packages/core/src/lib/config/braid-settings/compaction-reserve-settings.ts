/**
 * Compaction-reserve coherence readers: the reserve derivation that anchors
 * pi-core's native threshold compaction to the configured context window, and
 * the once-per-process warnings for an incoherent or unappliable reserve.
 */

import { createLogger } from "../../core/logger.js";
import {
  USAGE_COMPACT_MEDIUM,
  USAGE_WHISPER_CRITICAL,
  USAGE_WHISPER_WARNING,
} from "../../detection/context-thresholds.js";
import {
  getConfiguredContextLimitTokens,
  resolveContextLimitTokens,
} from "./context-window-settings.js";
import { readSettings } from "./read-settings.js";

const _log = createLogger("braid-settings");

// ── compaction reserve coherence with the configured window ────────────

/**
 * Floor for the derived reserve: pi-core's own shipped default
 * (DEFAULT_COMPACTION_SETTINGS.reserveTokens). The reserve doubles as the
 * budget for the post-compaction summary request (pi-core caps it at 80% of
 * the reserve), so a thinner one starts failing the compaction it exists to
 * fund; the derivation never goes below it.
 */
export const MIN_COMPACTION_RESERVE_TOKENS = 16384;

/** Derived reserve for one window, with the trigger it produces. */
export interface CompactionReserveDerivation {
  /** Window − trigger, floored at MIN_COMPACTION_RESERVE_TOKENS. */
  reserveTokens: number;
  /** contextTokens above which pi-core's shouldCompact() fires. */
  triggerTokens: number;
  /** triggerTokens as a percent of the window (the coherence target). */
  triggerPercent: number;
}

/**
 * Pure resolver for the compaction reserve that puts native threshold
 * compaction at USAGE_WHISPER_CRITICAL of the window: reserve = window −
 * trigger, i.e. the same 75/25 split the usage bands already treat as
 * coherent (compaction at USAGE_WHISPER_CRITICAL, before the archiving band
 * opens at USAGE_COMPACT_MEDIUM). pi-core's shouldCompact() compares raw
 * token counts (contextTokens > contextWindow − reserveTokens), never
 * percents, so a reserve that is not a fixed share of the plumbed window
 * silently re-anchors the trigger — that is the incoherence this derives
 * away.
 *
 * Returns undefined when no reserve can be derived: a non-number, non-finite
 * or non-positive window, or a window so small that even the floor reserve
 * (MIN_COMPACTION_RESERVE_TOKENS) leaves no room to compact into. Kept pure
 * so the split is unit-testable without touching live settings.json.
 */
export function resolveCompactionReserveTokens(
  window: number | null | undefined,
): CompactionReserveDerivation | undefined {
  if (typeof window !== "number" || !Number.isFinite(window) || window <= 0) {
    return undefined;
  }
  const target = Math.round((window * USAGE_WHISPER_CRITICAL) / 100);
  const reserveTokens = Math.max(window - target, MIN_COMPACTION_RESERVE_TOKENS);
  if (reserveTokens >= window) return undefined;
  const triggerTokens = window - reserveTokens;
  return {
    reserveTokens,
    triggerTokens,
    triggerPercent: (triggerTokens / window) * 100,
  };
}

/**
 * The reserve pi-core would actually use for this model: the per-model
 * `compaction.modelOverrides[provider/id].reserveTokens` first, then
 * `compaction.reserveTokens`, else undefined (pi-core's own default, i.e.
 * MIN_COMPACTION_RESERVE_TOKENS). Reads settings fresh, like the other
 * readers.
 */
export function getConfiguredCompactionReserveTokens(
  provider?: string | null,
  modelId?: string | null,
): number | undefined {
  const compaction = readSettings().compaction;
  if (!compaction || typeof compaction !== "object") return undefined;
  const key = provider && modelId ? `${provider}/${modelId}` : undefined;
  const override = key !== undefined ? compaction.modelOverrides?.[key]?.reserveTokens : undefined;
  const candidate = typeof override === "number" ? override : compaction.reserveTokens;
  return typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0
    ? candidate
    : undefined;
}

/** Warned once per process about each compaction-reserve coherence class. */
let _warnedUnderivableCompactionReserve = false;
let _warnedIncoherentCompactionReserve = false;
let _warnedUnreachableCompactionReserve = false;

export interface CompactionReserveApplyResult {
  /** Derived reserve (window − trigger); absent when no derivation exists. */
  reserveTokens?: number;
  /** Token count at which native threshold compaction fires under the derivation. */
  triggerTokens?: number;
  /** triggerTokens as a percent of the window (target: USAGE_WHISPER_CRITICAL). */
  triggerPercent?: number;
  /** Why nothing was applied. */
  reason?: "unset" | "no-derivation" | "window-not-plumbed" | "unreachable" | "unchanged";
}

/**
 * Derive the compaction reserve that makes pi-core's native threshold
 * compaction fire at the SAME share of the window braid's usage bands assume.
 * applyConfiguredContextWindow() gives pi-core the braid window; this pairs
 * with it, because pi-core then decides WHEN to compact from its own
 * independent `compaction.reserveTokens` (a fixed token count, default
 * 16384) - untouched, that count re-anchors the trigger to an arbitrary
 * percent of the plumbed window. The window here is the effective one the
 * plumb writes or keeps (`min(cap, true window)` when the true window is
 * known), never the raw cap, so the two sides cannot size against different
 * windows.
 *
 * The derivation is computed, but it cannot be APPLIED from an extension on
 * pi 1.0.2: ctx.sessionManager is pi-core's session manager and carries no
 * settings object, and the ExtensionAPI's only settings surface,
 * getSettings(), returns a structuredClone of the effective settings - a
 * write would never reach pi-core's compaction reader. The operator-facing
 * warning is therefore the channel: it fires once per process and spells out
 * the value to set.
 *
 * Warnings (each once per process): an incoherent CONFIGURED reserve (its
 * trigger falls outside the USAGE_WHISPER_WARNING..USAGE_COMPACT_MEDIUM band
 * the usage layers work in) and an unappliable reserve - the owner has to set
 * the value by hand.
 */
export function applyCompactionReserveTokens(ctx: unknown): CompactionReserveApplyResult {
  const configured = getConfiguredContextLimitTokens();
  if (configured === undefined) return { reason: "unset" };
  const model = (
    ctx as { model?: { contextWindow?: number; id?: string; provider?: string } } | undefined
  )?.model;
  // Same effective window the plumb writes or keeps (see
  // applyConfiguredContextWindow): min(cap, true window) when the true window
  // is known, the cap alone otherwise. The raw cap would size a reserve
  // against a window pi-core never sees whenever the ceiling binds.
  const window = resolveContextLimitTokens(configured, model?.contextWindow) ?? configured;
  const derivation = resolveCompactionReserveTokens(window);
  if (!derivation) {
    if (!_warnedUnderivableCompactionReserve) {
      _warnedUnderivableCompactionReserve = true;
      _log.warn(
        "braid.context.contextLimitTokens leaves no room for a compaction reserve " +
          "(a 25% reserve does not fit and pi-core's own floor consumes the whole " +
          "window) - native threshold compaction keeps its defaults.",
        { window, floorReserve: MIN_COMPACTION_RESERVE_TOKENS },
      );
    }
    return { reason: "no-derivation" };
  }
  const { reserveTokens, triggerTokens, triggerPercent } = derivation;
  const configuredReserve =
    getConfiguredCompactionReserveTokens(model?.provider, model?.id) ??
    MIN_COMPACTION_RESERVE_TOKENS;
  const configuredTrigger = window - configuredReserve;
  const configuredPercent = (configuredTrigger / window) * 100;
  const belowBand = configuredPercent <= USAGE_WHISPER_WARNING;
  const aboveBand = configuredPercent >= USAGE_COMPACT_MEDIUM;
  if (
    configuredReserve !== reserveTokens &&
    (belowBand || aboveBand) &&
    !_warnedIncoherentCompactionReserve
  ) {
    _warnedIncoherentCompactionReserve = true;
    const where = belowBand
      ? `before the ${USAGE_WHISPER_WARNING}% warning band`
      : `inside the archiving band (${USAGE_COMPACT_MEDIUM}%+), where braid archives instead`;
    _log.warn(
      `Compaction reserve ${configuredReserve} is incoherent with the ${window}-token ` +
        `window: native compaction fires at ${configuredTrigger} tokens ` +
        `(${configuredPercent.toFixed(1)}%), ${where} - the coherent reserve is ` +
        `${reserveTokens} (trigger ${triggerTokens}, ${triggerPercent.toFixed(1)}%).`,
      {
        window,
        configuredReserve,
        configuredTrigger,
        configuredPercent,
        derivedReserve: reserveTokens,
        derivedTrigger: triggerTokens,
      },
    );
  }
  if (model && typeof model === "object" && model.contextWindow !== window) {
    return { reason: "window-not-plumbed", reserveTokens, triggerTokens, triggerPercent };
  }
  if (configuredReserve === reserveTokens) {
    return { reason: "unchanged", reserveTokens, triggerTokens, triggerPercent };
  }
  // No writable settings handle exists to steer: pi-core hands the extension a
  // session manager without settings, and getSettings() returns a copy. The
  // warning is the honest channel - it names the value for the operator once
  // per process.
  if (!_warnedUnreachableCompactionReserve) {
    _warnedUnreachableCompactionReserve = true;
    _log.warn(
      "Native threshold compaction cannot be re-anchored from an extension here: " +
        "pi-core exposes no writable settings handle (ctx.sessionManager carries none; " +
        `pi.getSettings() returns a copy), so the derived reserve ` +
        `${reserveTokens} was not applied to the ${window}-token window (reserve stays ` +
        `${configuredReserve}, trigger ${configuredTrigger}). Set ` +
        `compaction.reserveTokens = ${reserveTokens} in settings.json for a ` +
        `${triggerPercent.toFixed(1)}% trigger.`,
      { window, configuredReserve, derivedReserve: reserveTokens, derivedTrigger: triggerTokens },
    );
  }
  return { reason: "unreachable", reserveTokens, triggerTokens, triggerPercent };
}
