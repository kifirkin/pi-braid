/**
 * register-delegation-nudge - Bounded turn-end advisory when direct tool
 * volume crosses the delegation threshold without a delegation call.
 *
 * Counts direct shell/edit calls (bash, edit, write, run, filter, sink) since
 * the last subagent or orchestrate call. When the count exceeds the threshold
 * at turn end, emits one short parked whisper asking for a bounded delegation
 * on the next heavy slice. The counter resets on delegation and after an
 * emission; the burst cap bounds nudges per human turn group and the hourly
 * cap bounds the session.
 *
 * Role guard: a non-empty BRAID_SESSION_ROLE marker identifies a child or
 * delegated process. Those sessions never receive the nudge, so a subagent
 * cannot be pushed into nested delegation. The marker is set only for
 * non-seat launches; a seat starts without it.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerTurnEndHandler } from "../../../lib/events/turn-end-coordinator.js";
import { onEvent } from "../../../lib/events/event-types.js";
import { TOOL_CALL, INPUT, SESSION_COMPACT } from "../../../lib/core/event-names.js";
import { sendTrackedMessage } from "../../../lib/utils/injection-tracker.js";
import { getExtensionState } from "../../../lib/state/extension-state.js";
import { isCompactionActive } from "../../memory/context-manager/handlers/shared.js";
import { getState } from "../state.js";

export const DELEGATION_NUDGE_THRESHOLD = 10;
export const DELEGATION_NUDGE_MAX_PER_BURST = 2;
export const DELEGATION_NUDGE_MAX_PER_HOUR = 6;
export const DELEGATION_NUDGE_SOURCE = "enforcement/delegation-nudge";

const HOUR_MS = 60 * 60 * 1000;

const DIRECT_CALL_TOOLS = new Set(["bash", "edit", "write", "run", "filter", "sink"]);
const DELEGATION_TOOLS = new Set(["subagent", "orchestrate"]);

export interface DelegationNudgeState {
  directCallsSinceDelegation: number;
  nudgesThisBurst: number;
  hourlyNudges: number;
  hourlyWindowStartedAt: number;
  lastNudgeAt: number;
}

export interface DelegationNudgeDeps {
  now?: () => number;
  threshold?: number;
}

function createDelegationNudgeState(): DelegationNudgeState {
  return {
    directCallsSinceDelegation: 0,
    nudgesThisBurst: 0,
    hourlyNudges: 0,
    hourlyWindowStartedAt: 0,
    lastNudgeAt: 0,
  };
}

function getNudgeState(ctx: ExtensionContext): DelegationNudgeState {
  return getExtensionState(ctx, "enforcement/delegation-nudge", createDelegationNudgeState);
}

/**
 * The launch-time role marker is exported only into non-seat sessions; any
 * non-empty value identifies a child/delegated process for this guard.
 */
function isDelegatedRole(): boolean {
  const marker = process.env.BRAID_SESSION_ROLE;
  return typeof marker === "string" && marker.trim().length > 0;
}

function isCompacting(ctx: ExtensionContext): boolean {
  try {
    return isCompactionActive(ctx);
  } catch {
    return false;
  }
}

export function formatDelegationNudge(count: number): string {
  return (
    `Delegation check: ${count} direct shell/edit calls without a subagent. ` +
    `For the next heavy slice, delegate a bounded task with subagent ` +
    `(background: true for long work) to keep main context small.`
  );
}

export function registerDelegationNudge(pi: ExtensionAPI, deps: DelegationNudgeDeps = {}): void {
  const now = deps.now ?? (() => Date.now());
  const threshold = deps.threshold ?? DELEGATION_NUDGE_THRESHOLD;

  onEvent(pi, TOOL_CALL, (event: any, ctx: ExtensionContext) => {
    if (isDelegatedRole()) return;
    try {
      if (!getState(ctx)?.enforcementActive) return;
      const toolName = event?.toolName;
      if (typeof toolName !== "string" || !toolName) return;
      const state = getNudgeState(ctx);
      if (DELEGATION_TOOLS.has(toolName)) {
        state.directCallsSinceDelegation = 0;
        return;
      }
      if (DIRECT_CALL_TOOLS.has(toolName)) {
        state.directCallsSinceDelegation += 1;
      }
    } catch {
      // Per-session state unavailable: skip this observation.
    }
  });

  onEvent(pi, INPUT, (_event: unknown, ctx: ExtensionContext) => {
    try {
      getNudgeState(ctx).nudgesThisBurst = 0;
    } catch {
      // Non-fatal.
    }
  });

  onEvent(pi, SESSION_COMPACT, (_event: unknown, ctx: ExtensionContext) => {
    try {
      const state = getNudgeState(ctx);
      state.directCallsSinceDelegation = 0;
      state.nudgesThisBurst = 0;
    } catch {
      // Non-fatal.
    }
  });

  registerTurnEndHandler("delegation-nudge", 3, async (_event, ctx) => {
    if (isDelegatedRole()) return;
    try {
      if (!getState(ctx)?.enforcementActive) return;
      if (isCompacting(ctx)) return;
      const state = getNudgeState(ctx);
      if (state.directCallsSinceDelegation <= threshold) return;

      const currentTime = now();
      if (currentTime - state.hourlyWindowStartedAt >= HOUR_MS) {
        state.hourlyWindowStartedAt = currentTime;
        state.hourlyNudges = 0;
      }
      if (state.nudgesThisBurst >= DELEGATION_NUDGE_MAX_PER_BURST) return;
      if (state.hourlyNudges >= DELEGATION_NUDGE_MAX_PER_HOUR) return;

      const count = state.directCallsSinceDelegation;
      const delivered = sendTrackedMessage(
        pi,
        {
          customType: "enforcement",
          content: [{ type: "text", text: formatDelegationNudge(count) }],
          display: true,
        },
        { delivery: "park" },
        { type: "enforcement", source: DELEGATION_NUDGE_SOURCE },
      );
      if (!delivered) return;

      state.directCallsSinceDelegation = 0;
      state.nudgesThisBurst += 1;
      state.hourlyNudges += 1;
      state.lastNudgeAt = currentTime;
    } catch {
      // Advisory-only: never break turn end.
    }
  });
}
