/**
 * memory tool - Unified memory access across three domains
 *
 * Factory pattern: createMemoryTool(memory, initPromise, recordMemoryToolCall)
 * returns a tool descriptor object with 9 action handlers:
 *   recall_search|recall_list|recall_get|episodes_search|episodes_list|
 *   episodes_add|heuristics_list|heuristics_add|heuristics_evolve
 *
 * The parameter schema lives in memory-tool-schema.ts, shared helpers in
 * memory-tool-shared.ts, and the action handlers in one sibling module per
 * memory domain (recall, episodes, heuristics).
 */

import type { Type } from "typebox";
import type { AgentToolResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CognitiveMemory } from "../../../lib/memory/index.js";
import { memoryToolParameters, type MemoryToolParams } from "./memory-tool-schema.js";
import { positiveLimit } from "./memory-tool-shared.js";
import { runRecallGet, runRecallList, runRecallSearch } from "./memory-tool-recall.js";
import { runEpisodesAdd, runEpisodesList, runEpisodesSearch } from "./memory-tool-episodes.js";
import {
  runHeuristicsAdd,
  runHeuristicsEvolve,
  runHeuristicsList,
} from "./memory-tool-heuristics.js";

interface MemoryToolDesc {
  name: string;
  label: string;
  promptSnippet: string;
  description: string;
  parameters: ReturnType<typeof Type.Object>;
  execute: (
    toolCallId: string,
    params: any,
    signal: unknown,
    onUpdate: unknown,
    ctx: ExtensionContext | undefined,
  ) => Promise<AgentToolResult<unknown>>;
}

export function createMemoryTool(
  memory: CognitiveMemory,
  initPromise: Promise<void> | null,
  recordMemoryToolCall: (ctx: ExtensionContext | undefined, tool: string) => void,
): MemoryToolDesc {
  return {
    name: "memory",
    label: "Memory",
    promptSnippet: "Unified memory: recall, episodes, heuristics",
    description:
      "Unified memory: recall_* semantic search, episodes_* case-based history, heuristics_* procedural rules.",
    parameters: memoryToolParameters,

    execute: async (
      _toolCallId: string,
      params: MemoryToolParams,
      _signal: unknown,
      _onUpdate: unknown,
      ctx: ExtensionContext | undefined,
    ): Promise<AgentToolResult<unknown>> => {
      // Record per-action: e.g. "memory:recall_search", "memory:episodes_add".
      // The action may be undefined if the caller sent a malformed request;
      // record as "memory:unknown" in that case so it's still counted.
      recordMemoryToolCall(ctx, `memory:${params?.action ?? "unknown"}`);
      // One read at the boundary; every limit-consuming branch below uses it.
      const limit = positiveLimit(params?.limit);
      try {
        switch (params?.action) {
          // recall_*
          case "recall_search":
            return runRecallSearch({ memory, initPromise, params, limit, ctx });
          case "recall_list":
            return runRecallList({ memory, initPromise, params, limit, ctx });
          case "recall_get":
            return runRecallGet({ memory, initPromise, params, limit, ctx });

          // episodes_*
          case "episodes_search":
            return runEpisodesSearch({ memory, initPromise, params, limit, ctx });
          case "episodes_list":
            return runEpisodesList({ memory, initPromise, params, limit, ctx });
          case "episodes_add":
            return runEpisodesAdd({ memory, initPromise, params, limit, ctx });

          // heuristics_*
          case "heuristics_list":
            return runHeuristicsList({ memory, initPromise, params, limit, ctx });
          case "heuristics_add":
            return runHeuristicsAdd({ memory, initPromise, params, limit, ctx });
          case "heuristics_evolve":
            return runHeuristicsEvolve({ memory, initPromise, params, limit, ctx });

          default:
            throw new Error(
              `Unknown memory action: ${params?.action}. Use: recall_search|recall_list|recall_get|episodes_search|episodes_list|episodes_add|heuristics_list|heuristics_add|heuristics_evolve.`,
            );
        }
      } catch (err) {
        return {
          content: [{ type: "text", text: `Error: ${err}` }],
          details: { error: true, action: params?.action },
        };
      }
    },
  };
}
