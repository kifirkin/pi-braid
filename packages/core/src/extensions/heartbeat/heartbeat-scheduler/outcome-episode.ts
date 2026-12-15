/**
 * Heartbeat Scheduler - session outcome episode handler.
 *
 * Handles agent_end: classifies the run outcome, extracts the SOP, records the
 * outcome episode through the write-quality gate, and runs or skips
 * consolidation according to session health.
 *
 * Owns the outcome write-gate cooldown (`_lastOutcomeWriteAt`), read and
 * updated only inside handleAgentEnd.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../lib/core/logger.js";
import { getState, getMemoryState } from "./state.js";
import { getSessionHealth, recordConsolidationSkip } from "../../enforcement/session-health.js";
import { extractSOP } from "../../../lib/utils/sop-extractor.js";
import type { TrajectoryEntry } from "../../../lib/utils/sop-extractor.js";
import { executeConsolidation } from "../../../lib/events/consolidation-channel.js";
import { getContextEmergencyOffloadRunner } from "../../../lib/state/global-state.js";
import { addEpisode } from "../../memory/three-memory-stores/index.js";
import { shouldWriteOutcomeEpisode } from "../../../lib/memory/write-quality.js";
import { getMemoryWriteGateConfig } from "../../../lib/config/braid-settings.js";
import { deriveProject } from "./turn-context.js";

const log = createLogger("heartbeat");

// Outcome-episode write gate.
// Review-before-write quality gate on the session_outcome sender. The hasSignal
// tripwire + settings toggle + cooldown live in lib/memory/write-quality.ts;
// lastWriteAt is owned here (module scope, survives across sessions within the
// process) so the cooldown actually throttles back-to-back session ends.
let _lastOutcomeWriteAt = 0;

export async function handleAgentEnd(_event: any, ctx: ExtensionContext): Promise<void> {
  const state = getState(ctx);
  // agent_end carries only `messages`; the run outcome is the final
  // assistant message's stopReason, classified the way pi classifies its
  // own activity outcome (agent-session _dispatchTurnEndBoundary).
  const messages = Array.isArray(_event?.messages) ? _event.messages : [];
  const lastAssistant = [...messages].reverse().find((m: any) => m?.role === "assistant");
  const outcome =
    lastAssistant?.stopReason === "aborted"
      ? "aborted"
      : lastAssistant?.stopReason === "error"
        ? "error"
        : "completed";
  log.info(
    `Session ended. Ticks: ${state.stats.totalTicks}, ` +
      `Activations: ${state.stats.totalActivations}, ` +
      `Tools: ${state.metaLearning.toolTracking.totalToolsUsed}, ` +
      `Outcome: ${outcome}`,
  );
  for (const [name, count] of Object.entries(state.stats.activationsByModule)) {
    log.info(`  ${name}: ${count} activations`);
  }

  try {
    const memState = getMemoryState(ctx);
    if (memState) {
      // agent_end carries no task descriptor; the sentinel is the fallback
      // the write gate and the recall filter already expect.
      const taskDesc = "session_outcome";
      const success = outcome === "completed";

      // Use enriched trajectory from tool_end tracking (has success/failure data)
      // Fall back to activation history if tool_end wasn't available
      const enrichedTrajectory = state.metaLearning.toolTracking.trajectory ?? [];
      const trajectory: TrajectoryEntry[] =
        enrichedTrajectory.length > 0
          ? enrichedTrajectory.map((t: any) => ({
              toolName: t.toolName,
              success: t.success,
            }))
          : state.activationHistory
              .filter((h) => h.moduleName === "tool_call" || h.reason === "tool")
              .map((h) => ({ toolName: h.moduleName, success: true }));

      // Extract SOP from the trajectory (uses LLM pattern detection when ctx available)
      const sop = await extractSOP({
        task: taskDesc,
        trajectory,
        solution: `Ticks:${state.stats.totalTicks} Tools:${state.metaLearning.toolTracking.totalToolsUsed}`,
        outcome: success ? "success" : "partial",
        ctx,
      });

      // Review-before-write quality gate (hasSignal tripwire + settings
      // toggle + cooldown) decides "is this episode worth writing?" before
      // addEpisode on this sender. The shared hasSignal suppressor lives in
      // lib/memory/write-quality.ts; the config is read fresh each event
      // (settings-over-env via braid-settings.ts). Cooldown state is owned
      // at module scope so back-to-back session ends never thrash. With the
      // toggle OFF only the literal "session_outcome" sentinel kill applies.
      const writeGate = getMemoryWriteGateConfig();
      if (shouldWriteOutcomeEpisode(writeGate, taskDesc, sop.strategicSOP, _lastOutcomeWriteAt)) {
        if (writeGate.enabled) _lastOutcomeWriteAt = Date.now(); // gated writes only
        addEpisode(
          memState,
          taskDesc,
          sop.strategicSOP,
          success ? "success" : "partial",
          sop.atomicSOP,
          ["session", "outcome", success ? "success" : "partial"],
          deriveProject(ctx), // project
          sop.strategicSOP,
          sop.functionalSOP,
          sop.atomicSOP,
        );
        log.info(
          `[heartbeat] Outcome episode recorded: ${success ? "success" : "partial"} ` +
            `(SOP: ${sop.functionalSOP.length} steps, ${sop.atomicSOP.length} tools)`,
        );
      } else {
        log.debug(
          `[heartbeat] Outcome episode skipped by write-quality gate ` +
            `(task=${JSON.stringify(taskDesc)})`,
        );
      }

      if (success) {
        // Layer 6: gate consolidation on session health.
        // When the LLM provider is unavailable (balance, auth) or the
        // session is degraded, the consolidation pipeline is a 402
        // waiting to happen. Score the candidate (so it persists) but
        // skip execution; the SessionHealthState tracks this so the
        // next healthy session drains the queue.
        const health = getSessionHealth(ctx);
        if (health.mode === "balance" || health.mode === "auth" || health.mode === "degraded") {
          // Counts consolidation skips per health mode; without it, a
          // latched auth mode runs for minutes with zero visibility.
          recordConsolidationSkip(ctx, health.mode);
          log.warn(
            `[heartbeat] Skipping consolidation: session health is ${health.mode} ` +
              `(consecutive errors: ${health.consecutiveErrors})`,
          );
          // Still record the episode - we want the history even when we can't act on it.
          // The episode will surface in the next healthy session via retrieveEpisodes().
        } else if (health.mode === "context_overflow") {
          // Health-gate exception: a context_window error latches
          // context_overflow and this gate then blocks every shrink that
          // could fix it — the consolidation pipeline (an LLM call)
          // is indeed a 402/413 waiting to happen in this mode, but the
          // emergency offloader is NOT an LLM pipeline: it is a
          // deterministic, lossless size-driven shrink (largest toolResults
          // → disk + stubs). Run it here so the session actually shrinks
          // while the mode is latched; consolidation itself stays skipped.
          const runner = getContextEmergencyOffloadRunner();
          if (runner) {
            try {
              const offload = await runner(ctx, "heartbeat-gate");
              if (offload.offloaded > 0) {
                log.warn(
                  `[heartbeat] context_overflow: emergency offload freed ` +
                    `${offload.charsSaved} chars (${offload.offloaded} oversized ` +
                    `toolResult(s) stubbed); consolidation stays skipped in this mode`,
                );
              }
            } catch (err) {
              log.warn(`[heartbeat] context_overflow emergency offload failed: ${err}`);
            }
          }
          recordConsolidationSkip(ctx, "context_overflow");
        } else {
          try {
            const result = await executeConsolidation({
              id: `ep-${Date.now()}`,
              task: taskDesc,
              outcome: "success",
              strategicSOP: sop.strategicSOP,
              functionalSOP: sop.functionalSOP,
              toolSequence: sop.atomicSOP,
            });
            if (result) {
              log.info(
                `[heartbeat] Consolidation candidate enqueued ` +
                  `(score=${result.consolidationScore.toFixed(2)})`,
              );
            }
          } catch (err) {
            log.warn(`[heartbeat] Could not score consolidation candidate: ${err}`);
          }
        }
      }
    }
  } catch (err) {
    log.warn(`[heartbeat] Could not record outcome episode: ${err}`);
  }
}
