/**
 * Session Recall Extension
 *
 * Four tools for searching, querying, analyzing, and getting stats on past pi sessions:
 *
 * Tools:
 * 1. session_search - Find relevant past sessions by keywords.
 *    Use when the user mentions something from a previous session.
 *
 * 2. session_query - Deep dive into a specific session.
 *    Use after session_search to get detailed information.
 *
 * 3. session_analyze - Multi-session LLM analysis.
 *    Use to compare patterns across sessions.
 *
 * 4. session_stats - Aggregate session statistics (count, size, by project/month).
 *    No LLM, fast.
 *
 * Storage: ~/.pi/agent/sessions/ (auto-discovered)
 *
 * Split into:
 *   - search.ts — grep-based keyword search (rg/grep/node backends)
 *   - query.ts — LLM-driven session analysis
 *   - text-utils.ts — text extraction and token estimation helpers
 *   - schema.ts — the tool's parameter schema and optional-limit reader
 *   - action-helpers.ts — helpers the search, ask and batch actions share
 *   - search-action.ts, ask-action.ts, query-action.ts, batch-action.ts,
 *     analyze-action.ts, context-action.ts, stats-action.ts — one tool action each
 *   - mid-task-recall.ts — the one-shot turn-end recall pointer
 *   - index.ts — extension factory and tool registration
 */

import { createLogger } from "../../../lib/core/logger.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { sessionSchema } from "./schema.js";
import { runSearchAction } from "./search-action.js";
import { runAskAction } from "./ask-action.js";
import { runQueryAction } from "./query-action.js";
import { runBatchAction } from "./batch-action.js";
import { runAnalyzeAction } from "./analyze-action.js";
import { runContextAction } from "./context-action.js";
import { runStatsAction } from "./stats-action.js";
import { registerMidTaskRecall } from "./mid-task-recall.js";

const log = createLogger("session-recall");

// Extension

export default function sessionRecallExtension(pi: ExtensionAPI) {
  let currentModel: Model<any> | undefined;
  pi.on("model_select", (event) => {
    currentModel = event.model;
  });

  pi.registerTool({
    name: "session",
    label: "Session",
    promptSnippet: "Access past session history — search, ask, query, analyze, stats, or context",
    description:
      "Access past session history: search, ask, query a specific session, analyze multiple, batch across sessions, stats, or context (cross-session §8 adoption aggregate). " +
      "ask answers a question from the indexed user turns and cites every hit (project, session path, line, timestamp); it refuses when the index cannot answer. " +
      "LLM-driven except search, ask, batch, stats, and context.",
    parameters: sessionSchema,
    execute: async (
      _toolCallId,
      params: any,
      signal: AbortSignal | undefined,
      _onUpdate: any,
      _ctx: any,
    ): Promise<any> => {
      try {
        switch (params?.action) {
          case "search":
            return await runSearchAction(params, _ctx);
          case "ask":
            return await runAskAction(params, _ctx);
          case "query":
            return await runQueryAction(params, _ctx, signal, currentModel);
          case "batch":
            return await runBatchAction(params, _ctx);
          case "analyze":
            return await runAnalyzeAction(params, _ctx, signal, currentModel);
          case "context":
            return await runContextAction(params, _ctx);
          case "stats":
            return await runStatsAction(params, _ctx);
          default:
            throw new Error(
              `Unknown session action: ${params?.action}. Use: search, ask, query, batch, stats, analyze, context.`,
            );
        }
      } catch (err) {
        log.error(`session tool failed: ${err}`);
        return {
          content: [{ type: "text" as const, text: `Error: ${err}` }],
          details: { error: true, action: params?.action },
        };
      }
    },
  });

  registerMidTaskRecall(pi);
}
