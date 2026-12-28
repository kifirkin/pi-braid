// Smart session file rotation for long-running daemon sessions.
// Prevents unbounded session file growth by rotating based on size + task boundaries.
//
// Rotation strategies:
// 1. Size-based: rotate when session file > MAX_SESSION_SIZE_BYTES
// 2. Task-based: rotate after finalize() call (task boundary detected)
// 3. Time-based: rotate after MAX_SESSION_AGE_MS since last rotation
//
// State preservation across rotations:
// - Tags/checkpoints are preserved in the new session
// - Memory stores (episodic, heuristics, tool reliability) survive via three-memory-stores
// - Key context is carried forward as a "continuation summary"

import { statSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCmState, log, buildContinuationSummary, triggerEmergencyRotation } from "./shared.js";
import { getRotationState } from "../../../../lib/state/global-state.js";
import type { RotationState } from "../../../../lib/state/global-state.js";
import {
  sendTrackedMessage,
  hasUnresolvedAdvisory,
} from "../../../../lib/utils/injection-tracker.js";
import {
  tryRestoreAppendMessage,
  clearInterceptState,
  flushPendingOwnerInputs,
  clearOwnerInputSeats,
} from "./compaction.js";
import { TURN_END, SESSION_COMPACT, SESSION_SHUTDOWN } from "../../../../lib/core/event-names.js";
import {
  MAX_SESSION_AGE_MS,
  NUDGE_COOLDOWN_TURNS,
  NUDGE_COOLDOWN_MS,
} from "../../../../lib/constants/session-thresholds.js";

const MAX_SESSION_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB
const MAX_TURNS_SINCE_ROTATION = 500; // 500 turns
// Turn count is not a size. A session that has run this many turns needs
// rotation only once its file has actually grown: below this floor the notice
// has no action behind it, and a live seat reads the same notice every 25
// turns without anything to do about it.
const ROTATION_TURNS_MIN_SIZE_BYTES = MAX_SESSION_SIZE_BYTES / 10; // 5 MB

// Advisory kind for the in-flight registry (injection-tracker). One size
// notice in flight at a time: a second one would queue behind the first on
// pi's delivery lane and land after the work it asks for.
const ROTATION_ADVISORY = "rotation";

// Rotation state provided by global-state.ts (Symbol-keyed, DRY)
function _sessionRotationState(): RotationState {
  return getRotationState();
}

function estimateSessionSize(ctx: ExtensionContext): number {
  try {
    const sm = ctx.sessionManager as {
      sessionFile?: string;
      getSessionFile?(): string | undefined;
      getBranch?(): Array<unknown>;
    };
    const filePath = sm.sessionFile ?? sm.getSessionFile?.();
    if (filePath) {
      const stat = statSync(filePath);
      return stat.size;
    }
    // Fallback: estimate from branch length
    const branch = sm.getBranch?.() ?? [];
    return branch.length * 2000; // rough estimate: 2KB per entry
  } catch {
    return 0;
  }
}

/** Count entries a model actually sees after the last persisted compaction cut. */
export function countLiveBranchEntries(branch: unknown): number {
  if (!Array.isArray(branch) || branch.length === 0) return 0;
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i] as { type?: string; firstKeptEntryId?: unknown } | null;
    if (e && e.type === "compaction") {
      if (typeof e.firstKeptEntryId === "string") {
        const idx = branch.findIndex(
          (b) => (b as { id?: string } | null)?.id === e.firstKeptEntryId,
        );
        if (idx >= 0) return branch.length - idx;
      }
      return branch.length - (i + 1);
    }
  }
  return branch.length;
}

function shouldRotate(ctx: ExtensionContext): { needed: boolean; reason: string } {
  const state = _sessionRotationState();
  const size = estimateSessionSize(ctx);
  const age = Date.now() - state.lastRotationTimestamp;

  // If the agent recently took context-preserving action, suppress nudges for a grace period
  // (25 turns / ~5 min) to avoid spam during legitimate long tasks.
  if (state.actionTaken) {
    const turnsSinceAction = state.turnsSinceRotation - state.actionTakenAtTurn;
    if (turnsSinceAction < 25) {
      log.debug(
        `Rotation nudge suppressed: actionTaken=true, grace period (${turnsSinceAction}/25 turns since action)`,
      );
      return { needed: false, reason: "" };
    }
    // Grace period expired - reset actionTaken so nudges can resume if still needed
    state.actionTaken = false;
  }

  if (size > MAX_SESSION_SIZE_BYTES) {
    return {
      needed: true,
      reason: `Session file ${Math.round(size / 1024 / 1024)}MB exceeds ${Math.round(MAX_SESSION_SIZE_BYTES / 1024 / 1024)}MB limit`,
    };
  }
  if (state.turnsSinceRotation > MAX_TURNS_SINCE_ROTATION) {
    if (size > ROTATION_TURNS_MIN_SIZE_BYTES) {
      return {
        needed: true,
        reason: `${state.turnsSinceRotation} turns since last rotation (limit: ${MAX_TURNS_SINCE_ROTATION}), session file ${Math.round(size / 1024 / 1024)}MB`,
      };
    }
    return { needed: false, reason: "" };
  }
  if (age > MAX_SESSION_AGE_MS) {
    return {
      needed: true,
      reason: `Session age ${Math.round(age / 86400000)}d exceeds ${Math.round(MAX_SESSION_AGE_MS / 86400000)}d limit`,
    };
  }
  return { needed: false, reason: "" };
}

export function registerRotationHandlers(pi: ExtensionAPI): void {
  pi.on(TURN_END, async (_event: any, ctx: ExtensionContext) => {
    try {
      const state = _sessionRotationState();
      state.turnsSinceRotation++;

      const { needed, reason } = shouldRotate(ctx);

      if (!needed) return;

      // NUDGE DEDUPLICATION: suppress duplicate nudges within cooldown
      const currentTurn = state.turnsSinceRotation;

      // If we already nudged this turn, skip (prevents rapid-fire during single turn)
      // Deep-branch whisper to the agent (if needed). Fires BEFORE the
      // rotation-nudge check so a deep branch always gets a whisper,
      // independent of whether the session also needs rotation. The
      // throttle (NUDGE_COOLDOWN_TURNS / NUDGE_COOLDOWN_MS) keeps it to
      // one whisper per cooldown period — a per-turn log.warn would spam
      // the operator console on a deep branch. The advice is for the agent
      // (use context_tag / context_compress / finalize) so it goes
      // through sendTrackedMessage.
      try {
        const sm = ctx.sessionManager as { getBranch?(): unknown[] };
        const branch = sm.getBranch?.() ?? [];
        const liveDepth = countLiveBranchEntries(branch);
        if (liveDepth > 150) {
          const timeSinceDeepBranchWhisper = state.lastDeepBranchWhisperTimestamp
            ? Date.now() - state.lastDeepBranchWhisperTimestamp
            : Infinity;
          if (
            state.lastDeepBranchWhisperTurn !== currentTurn &&
            (currentTurn - state.lastDeepBranchWhisperTurn >= NUDGE_COOLDOWN_TURNS ||
              timeSinceDeepBranchWhisper >= NUDGE_COOLDOWN_MS)
          ) {
            state.lastDeepBranchWhisperTurn = currentTurn;
            state.lastDeepBranchWhisperTimestamp = Date.now();
            try {
              sendTrackedMessage(
                pi,
                {
                  customType: "context",
                  display: true,
                  content: [
                    {
                      type: "text" as const,
                      text: [
                        "## Session Branch Depth Notice",
                        "",
                        `The live branch context holds ${liveDepth} entries after the last compaction boundary (compacted-away file history is not counted).`,
                        "",
                        "To keep the live context compact while continuing your current task:",
                        "1. **`context_compress(action='compact')`** - summarize older context and keep the summary",
                        "2. **`context_navigate(action='tag')`** - checkpoint milestones before compacting",
                        "",
                        "Never call `finalize()` just to reduce context: it marks the task complete and does not compact it.",
                      ].join("\n"),
                    },
                  ],
                },
                { delivery: "park", deliverAs: "followUp" },
                { type: "context", source: "context-manager/deep-branch" },
              );
            } catch (err) {
              log.error("deep-branch whisper failed:", err);
            }
          }
        }
      } catch {
        // Nudge bookkeeping reads optional enforcement state; without it the
        // deep-branch enhancement is skipped and the base nudge path runs.
      }

      if (state.lastNudgeTurn === currentTurn) return;

      // Suppress nudge if: not enough turns passed (<50) AND too soon since last nudge (<5 min)
      const timeSinceNudge = state.lastNudgeTimestamp
        ? Date.now() - state.lastNudgeTimestamp
        : Infinity;
      const turnsSinceNudge = currentTurn - state.lastNudgeTurn;
      if (turnsSinceNudge < NUDGE_COOLDOWN_TURNS && timeSinceNudge < NUDGE_COOLDOWN_MS) {
        log.debug(
          `Nudge suppressed: ${turnsSinceNudge} turns, ${Math.round(timeSinceNudge / 1000)}s since last`,
        );
        return;
      }

      // Refuse to stack: while an earlier notice is still in flight (handed
      // to pi but not yet appended), a second notice would queue behind it
      // and arrive after the work it asks for. Leave the nudge state
      // untouched so the emission retries at the next `turn_end` once the
      // first one lands; the cooldown above still paces retries.
      if (hasUnresolvedAdvisory(ROTATION_ADVISORY)) {
        log.debug("Rotation nudge skipped: a previous notice is still in flight");
        return;
      }

      state.lastNudgeTurn = currentTurn;
      state.lastNudgeTimestamp = Date.now();
      state.nudgeCount++;
      state.actionTaken = false; // reset for next cycle

      log.info(`Session rotation nudge #${state.nudgeCount}: ${reason}`);

      state.continuationSummary = buildContinuationSummary(ctx);
      state.pendingRotation = true;

      // Advisory-only delivery: ALWAYS park on the steer lane and NEVER wake
      // an idle session (`triggerTurn: true`). Waking an idle agent just to
      // tell it the JSONL file grew starts a fresh paid LLM turn whose sole
      // output is reacting to a size notice - and that extra turn can itself
      // hit provider socket errors and trigger model-fallback cascades right
      // after compaction/settle.
      const deliveryOptions = { delivery: "park" as const, deliverAs: "steer" };

      // Notify agent - ONCE - with identity-framed language (not compliance directives)
      sendTrackedMessage(
        pi,
        {
          customType: "context",
          display: true,
          content: [
            {
              type: "text" as const,
              text: [
                "## Session Size Notice",
                "",
                reason,
                "",
                "Note: session JSONL file size includes compacted-away history on disk and is not itself model context.",
                "First check live context usage (`context_inspect(detail='quick')`, cold tool: tool_search first): if live context tokens are comfortable, keep working and ignore this notice.",
                "If older live context is heavy:",
                "1. **`context_compress(action='compact')`** - summarize older context while keeping a summary",
                "2. **`context_compress(action='archive', ...)`** - archive a completed range with a summary",
                "3. **`memory_store(...)`** - preserve critical facts before compacting",
                "",
                "Do not call `finalize()` for context relief: it marks the task complete and does not compact context.",
                "Running `context_compress` resets this session counter; until then only a 25-turn cooldown applies.",
              ].join("\n"),
            },
          ],
        },
        deliveryOptions,
        { type: "context", source: "context-manager/rotation", advisory: ROTATION_ADVISORY },
      );
    } catch (err) {
      log.error("turn_end rotation check error:", err);
    }
  });

  pi.on("tool_result", async (event: any, _ctx: ExtensionContext) => {
    try {
      if (!event?.toolName) return;
      const state = _sessionRotationState();
      const contextTools = new Set([
        "memory_store",
        "context_navigate",
        "context_compress",
        "scratchpad",
        "finalize",
      ]);
      if (contextTools.has(event.toolName)) {
        state.actionTaken = true;
        state.actionTakenAtTurn = state.turnsSinceRotation;
        log.info(`Rotation action recorded: ${event.toolName} at turn ${state.turnsSinceRotation}`);
      }
      if (event.toolName === "context_compress" && !event.isError) {
        state.turnsSinceRotation = 0;
        state.lastNudgeTurn = 0;
        state.lastNudgeTimestamp = 0;
        state.nudgeCount = 0;
        state.pendingRotation = false;
        log.info("Rotation turn counter reset by context_compress");
      }
    } catch (err) {
      log.error("tool_end action tracking error:", err);
    }
  });

  pi.on("tool_result", async (event: any, ctx: ExtensionContext) => {
    try {
      if (event?.toolName !== "finalize") return;

      const state = _sessionRotationState();
      if (!state.pendingRotation) return;

      // Rotation triggered by finalize - task boundary detected
      state.pendingRotation = false;
      state.rotationCount++;
      state.lastRotationTimestamp = Date.now();
      state.turnsSinceRotation = 0;
      state.lastNudgeTurn = 0;
      state.lastNudgeTimestamp = 0;
      state.nudgeCount = 0;
      state.actionTaken = false;

      // Reset compaction retry guards to prevent stale state
      const cmState = getCmState(ctx);
      cmState.compactionRetryActive = false;
      cmState.overflowRetryActive = false;

      log.info(`Session rotation triggered at task boundary (rotation #${state.rotationCount})`);

      // Store continuation summary as memory for next session
      sendTrackedMessage(
        pi,
        {
          customType: "context",
          content: [
            {
              type: "text" as const,
              text: [
                "## [..] Session Rotated",
                "",
                `Rotation #${state.rotationCount} completed at task boundary.`,
                "Key context has been preserved in memory stores.",
                "Use the `memory` tool to retrieve relevant context.",
              ].join("\n"),
            },
          ],
          display: true,
        },
        { delivery: "park", deliverAs: "steer" },
        { type: "context", source: "context-manager/rotation" },
      );
    } catch (err) {
      log.error("tool_end rotation error:", err);
    }
  });
}

// Cleans up retry guards and compaction state when session ends.
// Prevents stale state from leaking between sessions.

export function registerSessionShutdownHandler(pi: ExtensionAPI): void {
  pi.on(SESSION_COMPACT, async () => {
    try {
      const state = _sessionRotationState();
      state.turnsSinceRotation = 0;
      state.lastNudgeTurn = 0;
      state.lastNudgeTimestamp = 0;
      state.nudgeCount = 0;
      state.pendingRotation = false;
      state.actionTaken = true;
      state.actionTakenAtTurn = 0;
    } catch {
      /* counter reset is best-effort */
    }
  });

  pi.on(SESSION_SHUTDOWN, async (_event: unknown, ctx: ExtensionContext) => {
    log.debug("Session shutdown: clearing compaction retry state and intercept");
    const cmState = getCmState(ctx);
    cmState.compactionRetryActive = false;
    cmState.overflowRetryActive = false;

    // CRITICAL: Clear intercept state to prevent stale intercept on next session.
    // The intercept was set up during compaction. If session ends without
    // proper cleanup (e.g., crash, force quit), the intercept could remain
    // active in the new session.
    // A seat still undelivered at shutdown is written into the session before
    // the bookkeeping goes: the durable entry survives either way, but the
    // session entry is what a resumed branch replays.
    flushPendingOwnerInputs(ctx, "shutdown");
    tryRestoreAppendMessage(ctx);
    clearInterceptState(ctx);
    clearOwnerInputSeats(ctx);
  });
}

// Export for use in compaction retry guard
export { triggerEmergencyRotation, buildContinuationSummary };
