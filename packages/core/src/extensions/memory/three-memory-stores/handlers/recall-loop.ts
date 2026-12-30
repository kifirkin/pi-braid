/**
 * Three Memory Stores - tool_result and turn_end auto-recall loop.
 *
 * Owns the per-tool-call bookkeeping (reliability stats, error recall, family
 * hints) and the turn-end episode and semantic cross-recall.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../../lib/core/logger.js";
import { getExtensionState } from "../../../../lib/state/extension-state.js";
import { sendTrackedMessage } from "../../../../lib/utils/injection-tracker.js";
import { fenceMemoryContext } from "../../../../lib/utils/memory-fence.js";
import { getCognitiveMemory } from "../../../../lib/memory/index.js";
import { MEMORY_RECALL_MIN_COVERAGE } from "../../../../lib/memory/constants.js";
import { deriveProjectIdFromCwd } from "../../../../lib/memory/past-insights.js";
import { retrieveByRUMS, buildRecallQuery } from "../episodes.js";
import { recordToolCall } from "../tool-reliability.js";
import {
  allowFamilyHint,
  createFamilyHintGate,
  formatSuggestion,
  noteTurn,
  suggestAlternative,
} from "../../../../lib/tools/tool-families.js";
import { whisperRecall, AUTO_RECALL_ENABLED, RECALL_COOLDOWN_MS } from "./whisper-recall.js";
import { TURN_END } from "../../../../lib/core/event-names.js";
import { getState } from "../state.js";
import {
  createRecallDedupeState,
  filterRecallBatch,
  recordRecallInjections,
  type RecallItem,
} from "../../../../lib/memory/recall-dedupe.js";

const log = createLogger("three-memory-stores");

export function registerRecallLoopHandlers(pi: ExtensionAPI): void {
  // (whisperRecall and its constants are in ./whisper-recall.ts)

  // Event: tool_result
  pi.on("tool_result", async (event: any, ctx: ExtensionContext) => {
    try {
      const state = getState(ctx);
      const toolName = event?.toolName ?? "unknown";
      const isError = Boolean(event?.isError);

      state.currentSessionTools.push(toolName);
      // One string per tool_result, never trimmed; consumers read
      // only slice(-5) (task-type inference). Cap 50 = 10x the lookback.
      if (state.currentSessionTools.length > 50) {
        state.currentSessionTools = state.currentSessionTools.slice(-50);
      }
      const taskType = inferTaskType(ctx, toolName);
      // pi tool_result carries no duration (ToolResultEvent); the stat keeps
      // recordToolCall's default instead of a fabricated sample.
      recordToolCall(state, toolName, taskType, !isError);
      const project = deriveProject(ctx);

      if (state.lastSkillType && state.lastSkillType !== taskType) {
        state.skillTransitionCount++;
        if (state.skillTransitionCount === 3 && state.episodes.length > 0) {
          const relevant = retrieveByRUMS(
            state,
            buildRecallQuery(`${taskType} solution approach`, state.lastTurnSubject ?? []),
            1,
            state.currentSessionId,
            project,
            "current",
          );
          if (relevant.length > 0 && relevant[0].similarity > 0.4) {
            whisperRecall(
              state,
              ctx,
              pi,
              `Approach hint for ${taskType} tasks:`,
              relevant,
              project,
            );
          }
        }
      }
      state.lastSkillType = taskType;

      if (isError) {
        state.recentErrors.push(`${toolName}:${taskType}`);
        if (state.recentErrors.length > 5) state.recentErrors.shift();

        const errorQuery = buildRecallQuery(
          `${toolName} ${taskType} failure error`,
          state.lastTurnSubject ?? [],
        );
        const similarFailures = retrieveByRUMS(
          state,
          errorQuery,
          2,
          state.currentSessionId,
          deriveProject(ctx),
          "current",
        );
        if (similarFailures.length > 0 && similarFailures[0].similarity > 0.35) {
          whisperRecall(
            state,
            ctx,
            pi,
            `Similar past issue with ${toolName}:`,
            similarFailures,
            project,
          );
        }

        // bash is never the tool to abandon: it runs anything, so a swipe
        // against it is not advice a reader can act on.
        if (toolName !== "bash") {
          // `taskType` groups the statistics; only a declared substitute may be
          // named (lib/tools/tool-families.ts). The suggestion carries its own
          // sample, so the body prints the counts the claim rests on and thin
          // data cannot reach a reader.
          const suggestion = suggestAlternative({
            stats: state.toolStats.values(),
            tool: toolName,
            taskType,
          });
          const hintGate = getExtensionState(ctx, "tool-family-hints", createFamilyHintGate);
          if (suggestion && allowFamilyHint(hintGate, suggestion.family)) {
            sendTrackedMessage(
              pi,
              {
                // This body is TOOL-RELIABILITY ANALYTICS
                // (a stats-driven recommendation), not memory recall. True
                // family is analytics; the envelope derives from the source
                // below, so both say analytics.
                customType: "analytics",
                display: true,
                content: [{ type: "text", text: formatSuggestion(suggestion) }],
              },
              // An advisory hint rides the next turn; it does not create one.
              { delivery: "park", deliverAs: "steer" },
              // type "heartbeat" (not "other") keeps the _braidInjected /
              // _braidSource decoration; heartbeat is the analytics-alert
              // type (see heartbeat/analytics). Source root "analytics" so
              // envelope family == body family.
              { type: "heartbeat", source: "analytics/reliability" },
            );
          }
        }
      }
    } catch (err) {
      log.error("[three-mem-tool-end] error:", err);
    }
  });

  // Event: turn_end
  pi.on(TURN_END, async (_event: unknown, ctx: ExtensionContext) => {
    try {
      const state = getState(ctx);
      // The family-rate-limit clock runs on completed turns, so it advances
      // before this handler's own early returns can skip it.
      noteTurn(getExtensionState(ctx, "tool-family-hints", createFamilyHintGate));
      state.assistantTurns = (state.assistantTurns ?? 0) + 1;
      if (!AUTO_RECALL_ENABLED || state.currentSessionTools.length < 3) return;

      const now = Date.now();
      if (now - state.lastRecallTime < RECALL_COOLDOWN_MS) return;

      // Use a stable aggregated query: the subject of the turn, plus the most
      // frequent task type across recent tools (not the last tool alone, which
      // changes every turn and causes query instability). The subject is what
      // makes two turns' recalls differ; without it the query was the same
      // string for every turn of a class and the same entries won every time.
      const recentTools = state.currentSessionTools.slice(-5);
      const toolTypes = recentTools.map((t: string) => inferTaskType(ctx, t));
      const dominantType =
        toolTypes.filter((t: string) => t === toolTypes[0]).length >= 3 ? toolTypes[0] : "general";
      const lastError = state.recentErrors[state.recentErrors.length - 1] ?? "";
      const errorTool = lastError.split(":")[0] ?? "";
      // Only add "solution"/"error" terms when there's actually an error to reference;
      // otherwise those words match every episode and decide nothing.
      const stableQuery = buildRecallQuery(
        errorTool ? `${dominantType} ${errorTool} solution error` : `${dominantType} task pattern`,
        state.lastTurnSubject ?? [],
      );
      const project = deriveProject(ctx);
      const relevant = retrieveByRUMS(
        state,
        stableQuery,
        1,
        state.currentSessionId,
        project,
        "current",
      );

      if (relevant.length > 0 && relevant[0].similarity > 0.4) {
        whisperRecall(state, ctx, pi, `Past solution might apply:`, relevant, project);
      }

      // Cross-search semantic memory for relevant insights
      // Uses a separate cooldown so it doesn't interfere with episode recall's timer.
      if (now - state.lastSemanticRecallTime < RECALL_COOLDOWN_MS) return;
      state.lastSemanticRecallTime = now;
      try {
        const cm = getCognitiveMemory();
        const semanticResults = await cm.recall(stableQuery, {
          type: undefined,
          limit: 2,
          currentProject: project,
          projectScope: "current",
          // This read ends up in the turn's context, so it has to be justified:
          // an entry matching less than half of what was asked is not an answer
          // to it. See MEMORY_RECALL_MIN_COVERAGE.
          minCoverage: MEMORY_RECALL_MIN_COVERAGE,
        });

        // Filter: only surface highly relevant results (adjusted relevance > 1.5)
        // and skip ephemeral types (episodic, procedural) - only goal/pattern,semantic,insight
        const relevantTypes = new Set(["goal", "pattern", "semantic", "insight"]);
        let filtered = semanticResults.filter(
          (r: any) => r.relevance > 1.5 && relevantTypes.has(r.memory.type),
        );
        if (filtered.length === 0) return;

        const resultHashes = filtered.map(
          (r: any) => `${r.memory.id}:${r.memory.content.slice(0, 40)}`,
        );
        const prevHashes = state.lastSemanticRecallHashes;
        if (
          resultHashes.length > 0 &&
          (resultHashes.length !== prevHashes.length ||
            !resultHashes.every((h: string, i: number) => h === prevHashes[i]))
        ) {
          const dedupe = (state.recallDedupe ??= createRecallDedupeState());
          const turn = state.assistantTurns ?? 0;
          const batch: Array<RecallItem & { result: any }> = filtered.map((r: any) => ({
            id: String(r.memory.id ?? ""),
            content: String(r.memory.content ?? ""),
            result: r,
          }));
          const decision = filterRecallBatch(dedupe, batch, now, turn);
          if (decision.skipped) return;
          filtered = decision.items.map((item) => item.result);
          state.lastSemanticRecallHashes = resultHashes;
          recordRecallInjections(dedupe, decision.items.slice(0, 1), now, turn);

          const lines: string[] = [`Related memory:`];
          for (const r of filtered.slice(0, 1)) {
            // Whisper truncation fix: semantic entries are
            // paragraph-length; 80 chars made the whisper useless AND left
            // no retrieval handle. Render 300 chars with explicit ellipsis
            // plus the entry id (mirrors memory-tool.ts's bounded pattern)
            // so the agent can fetch the full text via memory recall_get.
            lines.push(
              `  [${r.memory.type}] ${r.memory.content.slice(0, 300).replace(/\n/g, " ")}${r.memory.content.length > 300 ? "…" : ""} (id: ${r.memory.id})`,
            );
          }
          sendTrackedMessage(
            pi,
            {
              customType: "memory",
              display: true,
              // Recalled semantic entries are fenced non-user context.
              content: [{ type: "text", text: fenceMemoryContext(lines.join("\n")) }],
            },
            { delivery: "park", deliverAs: "steer" },
            { type: "memory", source: "three-memory-stores/cross-recall" },
          );
        }
      } catch {
        /* semantic memory unavailable */
      }
    } catch (err) {
      log.error("[three-mem-turn-end] error:", err);
    }
  });
}

/** Derive a short project id from the current working directory. */
function deriveProject(ctx: ExtensionContext): string {
  return typeof ctx.cwd === "string" ? deriveProjectIdFromCwd(ctx.cwd) : "unknown";
}

function inferTaskType(_ctx: ExtensionContext, _toolName: string): string {
  const toolTypeMap: Record<string, string> = {
    read: "file_read",
    write: "file_write",
    edit: "file_edit",
    bash: "command_execution",
    grep: "search",
    find: "search",
    think: "reasoning",
    memory: "memory_access",
  };
  return toolTypeMap[_toolName] || "general";
}
