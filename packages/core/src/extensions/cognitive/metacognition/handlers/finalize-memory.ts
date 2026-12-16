// Records the completed task as an episodic memory and runs the R5/R6 memory
// cascade: write-gated episode, consolidation enqueue, failure principle.
// Imported by finalize.ts (recordToMemory).

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getExtensionState } from "../../../../lib/state/extension-state.js";
import { createLogger } from "../../../../lib/core/logger.js";
import { getMemoryWriteGateConfig } from "../../../../lib/config/braid-settings.js";
import {
  describeWriteDecision,
  selectRecentEpisodes,
} from "../../../../lib/memory/write-quality.js";
import { applyWriteGateLogged } from "../../../../lib/memory/write-log.js";
import { addEpisode, addPrinciple } from "../../../memory/three-memory-stores/index.js";
import { executeConsolidation } from "../../../../lib/events/consolidation-channel.js";
import { deriveProjectIdFromCwd } from "../../../../lib/memory/past-insights.js";

const log = createLogger("finalize");

// Records the completed task as an episodic memory so future tasks can
// retrieve similar solutions via retrieveEpisodes(). Episodic-only today;
// the full cascade (episodic -> semantic -> procedural) is future work.
export async function recordToMemory(
  ctx: ExtensionContext | undefined,
  summary: string,
  completed: boolean,
): Promise<void> {
  if (!ctx) return;
  try {
    const state = getExtensionState<any>(ctx, "three-memory-stores", () => ({
      episodes: [],
      heuristics: [],
      toolStats: new Map<string, unknown>(),
      currentSessionTools: [] as string[],
      sessionStartTime: Date.now(),
    }));
    // THREE-MEMORY-STORE RECALL FIX: episodes must be tagged with the SAME
    // project identifier that recall compares against (deriveProjectIdFromCwd -
    // last 2 path segments). Storing the raw cwd (e.g. "/srv/checkouts/agents/pi-braid")
    // instead made every finalize episode look CROSS-PROJECT relative to a
    // current project "agents/pi-braid", so it was penalized/filtered wrongly.
    const project = deriveProjectIdFromCwd(ctx.cwd ?? "");
    const tags = inferTagsFromSummary(summary);
    const toolSeq = getSessionToolSequence(ctx);
    const outcome = completed ? "success" : "failure";

    const strategicSOP = extractStrategicSOP(ctx, summary);
    const functionalSOP = extractFunctionalSOP(toolSeq);
    const atomicSOP = toolSeq; // Already the atomic-level SOP

    // Review-before-write: the recorded solution template is a dead field
    // (`Outcome: success`) on purpose. The gate owns what a solution may be:
    // it repairs this one from the run's tool sequence (and rejects a run
    // with too few tools), then skips exact/near duplicates of a recent
    // same-project episode instead of writing them again. The task is the
    // signal a reader gets, and the recall labels a tool-sequence solution
    // `Steps` rather than `Solution` (solutionLabel, episodes.ts).
    const gate = applyWriteGateLogged(getMemoryWriteGateConfig(), {
      site: "finalize",
      task: summary,
      solution: `Outcome: ${outcome}`,
      toolSequence: toolSeq,
      recent: selectRecentEpisodes(state.episodes, project),
    });
    const episode = gate.write
      ? addEpisode(
          state,
          summary,
          gate.solution,
          outcome,
          toolSeq,
          tags,
          project,
          strategicSOP,
          functionalSOP,
          atomicSOP,
        )
      : null;
    if (episode) {
      log.info(`R5: Recorded episode ${episode.id} (${outcome}) for: ${summary.slice(0, 60)}`);
    } else {
      log.info(
        `R5: episode write ${describeWriteDecision(gate.decision)}: ${summary.slice(0, 60)}`,
      );
    }

    // R6: Feed successful outcomes into consolidation pipeline for hint generation.
    // This closes the loop: finalize -> episode -> consolidation -> prompt hints.
    if (completed && episode) {
      try {
        const result = await executeConsolidation({
          id: episode.id,
          task: summary,
          outcome: "success",
          project,
          strategicSOP,
          functionalSOP,
          toolSequence: atomicSOP,
        });
        if (result) {
          log.info(
            `R6: Consolidation candidate enqueued ` +
              `(score=${result.consolidationScore.toFixed(2)})`,
          );
        }
      } catch (consolErr) {
        log.debug(`R6: Consolidation skipped: ${(consolErr as Error).message}`);
      }
    }

    // On failure: extract principle and store as heuristic rule
    if (!completed) {
      const principle = extractPrinciple(ctx, summary);
      addPrinciple(state, principle, summary.slice(0, 100));
      log.info(`R5: Extracted principle from failure: ${principle.slice(0, 60)}`);
    }
  } catch (err) {
    log.debug(`R5: Memory recording skipped: ${(err as Error).message}`);
  }
}

/**
 * Extract principle from failed task.
 * MARS 2601.11974: Principle-based reflection ("What general rule should I follow?")
 *
 * The previous implementation used three fragile keyword regexes
 * (looking for "learned:" / "avoid" / "should|always|never" prefixes)
 * that always defaulted to a summary slice when no keyword matched.
 * The LLM tier does the principled extraction; the heuristic is just
 * a truncation that always succeeds and stores something useful.
 */
function extractPrinciple(_ctx: ExtensionContext, summary: string): string {
  return summary.length > 120 ? summary.slice(0, 117) + "..." : summary;
}

/**
 * Extract strategic SOP (high-level): Overall strategy from task description.
 * Simple implementation: uses the summary directly. Full extraction is future work.
 */
function extractStrategicSOP(_ctx: ExtensionContext, summary: string): string {
  return `Task: ${summary.slice(0, 200)}`;
}

/**
 * Extract functional SOP (mid-level): Key steps from tool sequence.
 * Groups consecutive tools into logical steps.
 */
function extractFunctionalSOP(toolSeq: string[]): string[] {
  if (toolSeq.length === 0) return [];

  const steps: string[] = [];
  let currentStep = "";
  let lastTool = "";

  for (const tool of toolSeq) {
    if (tool === lastTool) {
      // Part of same step, skip
      continue;
    }

    // New tool type - save previous step and start new
    if (currentStep) {
      steps.push(currentStep);
    }
    currentStep = tool;
    lastTool = tool;
  }

  if (currentStep) {
    steps.push(currentStep);
  }

  return steps.length > 0 ? steps : ["No clear steps identified"];
}

function inferTagsFromSummary(summary: string): string[] {
  const tags: string[] = [];
  const lower = summary.toLowerCase();
  if (lower.includes("fix") || lower.includes("bug")) tags.push("bug-fix");
  if (lower.includes("audit")) tags.push("audit");
  if (lower.includes("test")) tags.push("testing");
  if (lower.includes("refactor")) tags.push("refactoring");
  if (lower.includes("feature")) tags.push("feature");
  if (lower.includes("session") || lower.includes("memory")) tags.push("session-isolation");
  if (lower.includes("retry")) tags.push("retry-system");
  if (lower.includes("behavior")) tags.push("behavior-research");
  if (lower.includes("three-memory") || lower.includes("three memory")) tags.push("three-memory");
  return tags.length > 0 ? tags : ["general"];
}

function getSessionToolSequence(ctx: ExtensionContext): string[] {
  try {
    const analytics = getExtensionState<any>(ctx, "analytics", () => null);
    if (analytics?.toolCallSequence) return analytics.toolCallSequence.slice(-20);
  } catch {
    // best-effort
  }
  return [];
}
