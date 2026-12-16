/**
 * Prompt-builder session state and the datetime refresh contract.
 *
 * Owns the single per-session state entry read through `getPromptState`
 * (the once-per-session whisper guard and the datetime drift-guard anchor)
 * and the pure refresh decision applied at each turn start.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getExtensionState } from "../../../lib/state/extension-state.js";

/** Datetime drift-guard window: re-anchor the agent's clock after 30 minutes. */
export const DATETIME_REFRESH_INTERVAL_MS = 30 * 60 * 1000;

/**
 * Datetime drift-guard decision (pure; exported for the fixture test).
 *
 *   anchorAt === 0  -> session start not observed yet: the system prompt's
 *                     own datetime stamp IS the first anchor (no whisper).
 *   age >= 30 min   -> inject + re-anchor (the re-anchor IS the rate limit:
 *                      exactly one refresh per 30-min window).
 *   age <  30 min   -> skip.
 *
 * Returns the new anchor (0 means "set anchor silently, no whisper").
 */
export function datetimeRefreshDecision(
  anchorAt: number,
  nowMs: number,
): { inject: boolean; newAnchor: number } {
  if (anchorAt === 0) return { inject: false, newAnchor: nowMs };
  if (nowMs - anchorAt >= DATETIME_REFRESH_INTERVAL_MS) {
    return { inject: true, newAnchor: nowMs };
  }
  return { inject: false, newAnchor: anchorAt };
}

export interface PromptBuilderState {
  insightsSent: boolean;
  /**
   * Fresh clock: epoch ms of the last
   * datetime anchor the agent saw. 0 = session start not yet observed (the
   * system prompt stamps the datetime once at session start — that stamp is
   * the first anchor). The drift guard injects a one-line datetime whisper
   * when >30 min have passed since the last anchor (rate-limited to
   * once/30min by construction — each injection re-anchors).
   */
  lastDatetimeAnchorAt: number;
}

export function getPromptState(ctx: ExtensionContext): PromptBuilderState {
  return getExtensionState(ctx, "prompt-builder", () => ({
    insightsSent: false,
    lastDatetimeAnchorAt: 0,
  }));
}
