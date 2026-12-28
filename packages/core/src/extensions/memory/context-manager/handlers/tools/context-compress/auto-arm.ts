/**
 * Usage-driven auto-arm: queues a SUMMARIZING compaction when live usage stays
 * above the configured threshold, gated on post-cut measured usage growth and
 * a cooldown since the last completed compaction. Never arms a blind slide:
 * dropped entries get a summary (with Braid's non-lossy fallbacks).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getExtensionState } from "../../../../../../lib/state/extension-state.js";
import { formatTokensK } from "../../../../../../lib/detection/context-usage.js";
import { isCompactionActive, log } from "../../shared.js";
import {
  getAutoCompactConfig,
  type ResolvedAutoCompactConfig,
} from "../../../../../../lib/config/braid-settings.js";
import { captureUsage } from "./helpers.js";
import {
  isCompactionScheduledOrPending,
  readPendingCompactions,
  scheduleCompactionAtBatchSettle,
} from "./batch-settle.js";

/**
 * Minimum wall time since the last completed auto compaction before auto-arm
 * may queue another one. Bounded constant, not a settings key.
 */
export const AUTO_ARM_COOLDOWN_MS = 120_000;

/**
 * Percentage-point climb above the POST-CUT measured usage that must be
 * observed before auto-arm can open again. Never measured against pre-cut usage.
 */
export const AUTO_ARM_USAGE_GROWTH_PP = 10;

/** Per-session hysteresis and post-cut baseline state for auto-arm. */
interface AutoArmState {
  aboveCount: number;
  /** Wall timestamp of last completed auto compaction (or arm anchor). */
  lastAutoCompactAt: number | undefined;
  /** Live usage percent measured AFTER the compaction landed. */
  lastAutoCompactUsagePercent: number | undefined;
  /** True between auto-arm queueing and its cycle outcome. */
  pendingAutoFire: boolean;
}

function getAutoArmState(ctx: any): AutoArmState {
  return getExtensionState(ctx, "context-manager/auto-arm", () => ({
    aboveCount: 0,
    lastAutoCompactAt: undefined,
    lastAutoCompactUsagePercent: undefined,
    pendingAutoFire: false,
  }));
}

/**
 * Record a landed compaction for the auto-arm growth/cooldown gate. Measures
 * usage AFTER the compaction entry is already on the branch (`session_compact`
 * fires post-append). Never stores pre-cut usage as the post-cut baseline.
 */
export function noteCompactionLandedForAutoArm(ctx: any, now: number = Date.now()): void {
  try {
    const st = getAutoArmState(ctx);
    const usage = captureUsage(ctx);
    st.lastAutoCompactAt = now;
    st.lastAutoCompactUsagePercent = usage ? usage.percent : st.lastAutoCompactUsagePercent;
    st.pendingAutoFire = false;
    st.aboveCount = 0;
  } catch {
    /* state unavailable */
  }
}

/** A failed/aborted cycle did not cut context: never record a post-cut baseline. */
export function noteCompactionFailedForAutoArm(ctx: any): void {
  try {
    const st = getAutoArmState(ctx);
    st.pendingAutoFire = false;
    st.aboveCount = 0;
  } catch {
    /* state unavailable */
  }
}

/** Branch leaf jumped: hysteresis and post-cut baseline belong to the old path. */
export function resetAutoArmGateForBranchJump(ctx: any): void {
  try {
    const st = getAutoArmState(ctx);
    st.aboveCount = 0;
    st.lastAutoCompactUsagePercent = undefined;
    st.pendingAutoFire = false;
  } catch {
    /* state unavailable */
  }
}

/**
 * Usage-driven auto-arm, called from the heartbeat tick (a `turn_end` cadence).
 * Only QUEUES a summarizing compaction on the shared batch-settle scheduler;
 * it fires at `agent_settled` while `ctx.isIdle()`. All of these must hold:
 *   - `usage.percent >= armPercent` for `confirmTicks` consecutive observations
 *     above threshold with all gates open;
 *   - no compaction active, queued, or in flight;
 *   - `AUTO_ARM_COOLDOWN_MS` elapsed since the last completed auto compaction;
 *   - after a completed auto compaction with a measured post-cut baseline,
 *     `usage.percent >= lastAutoCompactUsagePercent + AUTO_ARM_USAGE_GROWTH_PP`.
 */
export function maybeArmAutoCompaction(
  pi: ExtensionAPI,
  ctx: any,
  now: number = Date.now(),
): { armed: boolean; reason: string } {
  const config: ResolvedAutoCompactConfig = getAutoCompactConfig();
  if (!config.enabled) return { armed: false, reason: "disabled" };
  if (isCompactionActive(ctx)) return { armed: false, reason: "compaction-active" };
  if (readPendingCompactions(ctx).length > 0 || isCompactionScheduledOrPending(ctx)) {
    return { armed: false, reason: "already-pending" };
  }
  const usage = captureUsage(ctx);
  if (!usage) return { armed: false, reason: "usage-unavailable" };
  const st = getAutoArmState(ctx);
  if (usage.percent < config.armPercent) {
    st.aboveCount = 0;
    return { armed: false, reason: `below-arm-percent (${usage.percent.toFixed(1)}%)` };
  }

  if (st.lastAutoCompactAt !== undefined && now - st.lastAutoCompactAt < AUTO_ARM_COOLDOWN_MS) {
    const remainingSec = Math.ceil((AUTO_ARM_COOLDOWN_MS - (now - st.lastAutoCompactAt)) / 1000);
    const reason =
      `cooldown (${remainingSec}s remaining; ${usage.percent.toFixed(1)}% now` +
      (st.lastAutoCompactUsagePercent !== undefined
        ? `, ${st.lastAutoCompactUsagePercent.toFixed(1)}% post-cut`
        : "") +
      `)`;
    log.info(`[context-compress] Auto-arm refused: ${reason}`);
    return { armed: false, reason };
  }

  if (
    st.lastAutoCompactUsagePercent !== undefined &&
    usage.percent < st.lastAutoCompactUsagePercent + AUTO_ARM_USAGE_GROWTH_PP
  ) {
    const reason =
      `cooling-down (${usage.percent.toFixed(1)}% now vs ` +
      `${st.lastAutoCompactUsagePercent.toFixed(1)}% post-cut baseline; ` +
      `needs +${AUTO_ARM_USAGE_GROWTH_PP}pp above post-cut usage)`;
    log.info(`[context-compress] Auto-arm refused: ${reason}`);
    return { armed: false, reason };
  }

  st.aboveCount += 1;
  if (st.aboveCount < config.confirmTicks) {
    return { armed: false, reason: `warming ${st.aboveCount}/${config.confirmTicks}` };
  }

  const queued = scheduleCompactionAtBatchSettle(pi, ctx, {}, { kind: "compact" });
  st.aboveCount = 0;
  if (queued !== "queued") {
    const reason = "compact-refused (already-pending)";
    log.info(`[context-compress] Auto-arm refused: ${reason}`);
    return { armed: false, reason };
  }

  // Cooldown anchor is set on COMPLETION (`noteCompactionLandedForAutoArm`);
  // between arm and landing the non-empty pending queue blocks re-arming.
  // Pre-cut usage.percent is never stored as the post-cut baseline.
  st.pendingAutoFire = true;
  log.info(
    `[context-compress] Auto-arm: usage sustained at ${usage.percent.toFixed(1)}% ` +
      `(>= ${config.armPercent}% for ${config.confirmTicks} observations) — summarizing compaction queued ` +
      `(window ${formatTokensK(usage.contextWindow)}), fires when the run settles and the session is idle.`,
  );
  return { armed: true, reason: `usage ${usage.percent.toFixed(1)}% sustained` };
}
