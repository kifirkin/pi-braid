/**
 * Three Memory Stores Extension
 *
 * Paper: 2604.14475 Evo-MedAgent
 * Key finding: Three complementary stores (Episodes + Heuristics + ToolReliability)
 * outperform single memory. MCQ accuracy 0.68 -> 0.79.
 *
 * Architecture:
 * 1. Retrospective Episodes - case-based reasoning from past tasks (episodes.ts)
 * 2. Adaptive Procedural Heuristics - priority-tagged rules that evolve (heuristics.ts)
 * 3. Tool Reliability Controller - per-tool trustworthiness tracking (tool-reliability.ts)
 *
 * Two surfaces:
 * - **Internal API** (episodes.ts / heuristics.ts / tool-reliability.ts):
 *   data-layer functions like `addEpisode`, `addPrinciple`, `recordToolCall`.
 *   Many extensions import these directly (e.g. finalize.ts adds episodes
 *   on task completion, recaller.ts retrieves them for cross-task context).
 *   Treat as infrastructure - do not move.
 * - **Agent-facing tools** live in `memory-agent-bridge/` as the unified
 *   `memory` tool (actions: recall_search|recall_list|recall_get,
 *   episodes_search|episodes_list|episodes_add,
 *   heuristics_list|heuristics_add|heuristics_evolve).
 *   The separate `memory_store` tool covers the unified semantic-memory write side.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { createLogger } from "../../../lib/core/logger.js";
import { episodesFilePath } from "../../../lib/config/braid-paths.js";
import { compactEpisodesFile, flushEpisodeAppends } from "./episodes-disk.js";

// RichEpisode is defined in ./types.ts so sub-modules can import it.

// Re-export types
export type { Episode, HeuristicRule, ToolStat, MemoryStoresState } from "./types.js";

import { createMemoryStoresState, getState } from "./state.js";

// Handler parts
import { registerSessionStartHandlers } from "./handlers/session-start.js";
import { registerRecallLoopHandlers } from "./handlers/recall-loop.js";
import { getPrioritizedHeuristics, persistHeuristics } from "./heuristics.js";
import { AGENT_END, SESSION_SHUTDOWN } from "../../../lib/core/event-names.js";

const log = createLogger("three-memory-stores");

// Extension

export default function threeMemoryStoresExtension(pi: ExtensionAPI) {
  // Agent-facing tool surface is owned by `memory-agent-bridge/` (the unified `memory` tool
  // exposes episodes_* and heuristics_* actions). This extension owns the data layer
  // (episodes, heuristics, tool-reliability) and the event-driven auto-recall loop.
  registerSessionStartHandlers(pi);
  registerRecallLoopHandlers(pi);

  // Event: agent_end
  pi.on(AGENT_END, async (_event: any, ctx: ExtensionContext) => {
    try {
      const state = getState(ctx);
      const uniqueTools = new Set(state.currentSessionTools);
      log.info(
        `Session ended: ${state.currentSessionTools.length} tool calls, ${uniqueTools.size} unique tools, ${state.episodes.length} episodes, ${state.heuristics.length} heuristics`,
      );

      for (const h of getPrioritizedHeuristics(state).slice(0, 3)) {
        log.info(`  Top heuristic: "${h.condition}" (priority: ${h.priority.toFixed(2)})`);
      }
    } catch (err) {
      // stale ctx expected after session replace/dispose
      const _staleMsg = String(err);
      if (_staleMsg.includes("stale after session replacement")) {
        log.debug("[three-mem-agent-end] stale ctx");
      } else {
        log.warn("[three-mem-agent-end] error:", err);
      }
    }
  });

  // Event: session_shutdown
  // Compaction, not a blind rewrite: the file is union-merged with the local
  // snapshot by episode id under the store lock, so episodes other live
  // processes appended during this session survive (a snapshot rewrite would
  // have erased them). Pending appends are flushed first; compaction is also
  // the fallback for any episode whose append failed.
  pi.on(SESSION_SHUTDOWN, async (_event: any, _ctx: ExtensionContext) => {
    const state = getState(_ctx);
    if (state.heuristics.length > 0) {
      await persistHeuristics(state);
    }
    if (state.episodes.length > 0) {
      try {
        await flushEpisodeAppends();
        const persisted = await compactEpisodesFile(state.episodes);
        log.debug(`Compacted episode store: ${persisted} episodes at ${episodesFilePath()}`);
      } catch (err) {
        log.warn(`Failed to persist episodes: ${err}`);
      }
    }
  });
}

// Exports

export { createMemoryStoresState, getState };
export {
  addEpisode,
  condenseInsights,
  retrieveEpisodes,
  retrieveByRUMS,
  sanitizeEpisode,
} from "./episodes.js";
export {
  addHeuristicRule,
  addPrinciple,
  evolveHeuristic,
  getPrioritizedHeuristics,
  getApplicableHeuristics,
  loadHeuristics,
  persistHeuristics,
  heuristicsFilePath,
} from "./heuristics.js";
export { recordToolCall, getToolReliability, selectBestTool } from "./tool-reliability.js";
