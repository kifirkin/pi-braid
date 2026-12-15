// Recall action handlers for the memory tool: recall_search, recall_list and
// recall_get (semantic recall plus the episode fallback lookup).

import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { CognitiveMemoryEntry, CognitiveMemoryType } from "../../../lib/memory/index.js";
import { formatMemoryEntry, formatMemoryTimestamp } from "../../../lib/memory/index.js";
import { deriveProjectIdFromCwd } from "../../../lib/memory/past-insights.js";
import { addEvidence } from "../../../lib/store/evidence-pool.js";
import { getExtensionState } from "../../../lib/state/extension-state.js";
import type { MemoryStoresState } from "../three-memory-stores/index.js";
import { createMemoryStoresState, retrieveByRUMS } from "../three-memory-stores/index.js";
import { solutionLabel } from "../three-memory-stores/episodes.js";
import {
  log,
  parseTimeFilter,
  relevanceReason,
  RETIRED_SHOWN,
  type MemoryToolArgs,
} from "./memory-tool-shared.js";

export async function runRecallSearch(args: MemoryToolArgs): Promise<AgentToolResult<unknown>> {
  const { memory, initPromise, params, limit, ctx } = args;
  if (!params.query) {
    return {
      content: [{ type: "text", text: "action=recall_search requires 'query' parameter" }],
      details: { error: true, action: "recall_search" },
    };
  }
  await initPromise;
  const type = params.memoryType === "all" ? undefined : (params.memoryType as CognitiveMemoryType);
  const currentProject = typeof ctx?.cwd === "string" ? deriveProjectIdFromCwd(ctx.cwd) : undefined;
  let sessionId: string | undefined;
  try {
    sessionId = ctx?.sessionManager?.getSessionId?.();
  } catch {
    /* stale ctx */
  }
  const results = await memory.recall(params.query, {
    type,
    limit,
    tags: params.tags,
    currentProject,
    projectScope: params.projectScope as "current" | "all" | undefined,
    currentSessionId: sessionId,
    accessBoost: 5,
    // Retired rows are asked for so the answer can say a match was
    // retired instead of silently dropping it. The bound is the
    // caller's: a retirement note covers the matches in it.
    includeSuperseded: true,
  });
  const since = parseTimeFilter(params.since);
  const until = parseTimeFilter(params.until);
  const filteredResults = results.filter((r: { memory: { timestamp: number } }) => {
    if (since && r.memory.timestamp < since) return false;
    if (until && r.memory.timestamp > until) return false;
    return true;
  });
  // A superseded memory is not an answer: it is shown as a
  // retirement note so the reader knows the fact was replaced.
  const retiredResults = filteredResults.filter(
    (r: { memory: { supersededBy?: string } }) => r.memory.supersededBy,
  );
  const liveResults = filteredResults.filter(
    (r: { memory: { supersededBy?: string } }) => !r.memory.supersededBy,
  );
  const annotatedResults = liveResults.map(
    (r: {
      memory: {
        type: string;
        tags: string[];
        utility: number;
        timestamp: number;
        accessCount: number;
        id: string;
        content: string;
      };
      relevance: number;
    }) => ({
      ...r,
      relevanceReason: relevanceReason({ ...r, currentProject }),
    }),
  );
  let episodeResults: Array<{
    task: string;
    solution: string;
    outcome: string;
    similarity: number;
  }> = [];
  if (ctx) {
    try {
      const threeMem = getExtensionState<MemoryStoresState>(
        ctx,
        "three-memory-stores",
        createMemoryStoresState,
      );
      if (threeMem.episodes.length > 0) {
        // Apply the same since/until filter to episodes that
        // we apply to semantic memories above. Without this,
        // a recall_search with since=,
        // until= returned episodes from 2026 (the
        // filter only applied to the semantic path).
        const projectId = deriveProjectIdFromCwd(ctx?.cwd ?? "");
        const userProjectScope = params.projectScope as "current" | "all" | undefined;
        // The tool contract says projectScope defaults to
        // "current": pass the project into retrieveByRUMS unless the
        // caller explicitly set projectScope="all" — otherwise a
        // plain recall_search runs the RUMS retrieval with no
        // project filtering and cross-project episodes rank into
        // results as if they were current-project memory.
        const effectiveScope = userProjectScope ?? "current";
        const episodes = retrieveByRUMS(
          threeMem,
          params.query!,
          limit ?? 3,
          threeMem.currentSessionId,
          effectiveScope === "current" ? projectId : undefined,
          effectiveScope,
        ).filter((ep: { timestamp: number }) => {
          if (since && ep.timestamp < since) return false;
          if (until && ep.timestamp > until) return false;
          return true;
        });
        episodeResults = episodes.map(
          (ep: {
            task: string;
            solution: string;
            outcome: string;
            similarity?: number;
            _crossProject?: boolean;
          }) => ({
            task: ep.task,
            solution: ep.solution.slice(0, 500),
            outcome: ep.outcome,
            similarity: ep.similarity ?? 0,
            _crossProject: ep._crossProject ?? false,
          }),
        );
      }
    } catch {
      /* three-memory-stores not available */
    }
  }
  if (filteredResults.length > 0 && ctx) {
    // Dedupe addEvidence by memory id+type: re-adding the same
    // evidence on every appearance of the same content biases the
    // relevance pool toward frequently-searched memories.
    const seen = new Set<string>();
    for (const r of liveResults.slice(0, 3)) {
      const key = `${r.memory.type}:${r.memory.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      addEvidence(ctx, r.memory.content, "memory", r.memory.content, r.relevance);
    }
  }
  const lines: string[] = [];
  if (annotatedResults.length > 0) {
    lines.push(`Found ${annotatedResults.length} semantic memories:`);
    for (const r of annotatedResults.slice(0, limit ?? 5)) {
      lines.push(
        `  [${r.memory.type}] ${r.memory.content.slice(0, 300)}... (${r.relevanceReason}, id: ${r.memory.id})`,
      );
    }
  }
  if (retiredResults.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(
      `Retired by supersession (excluded from answers): ${retiredResults
        .slice(0, RETIRED_SHOWN)
        .map(
          (r: { memory: { id: string; supersededBy?: string } }) =>
            `${r.memory.id} (superseded by ${r.memory.supersededBy})`,
        )
        .join(", ")}`,
    );
  }
  if (episodeResults.length > 0) {
    if (lines.length > 0 && filteredResults.length > 0) lines.push("");
    lines.push(`Found ${episodeResults.length} related episodes:`);
    for (const ep of episodeResults) {
      const icon =
        ep.outcome === "success" ? "[ok]" : ep.outcome === "failure" ? "[fail]" : "[warn]";
      const sol = ep.solution ? ` ${solutionLabel(ep.solution)}: ${ep.solution}` : "";
      const crossProjectMark = (ep as { _crossProject?: boolean })._crossProject
        ? " [CROSS-PROJECT]"
        : "";
      lines.push(
        `  ${icon} [episodic] ${ep.task}${sol} (similarity: ${ep.similarity.toFixed(2)})${crossProjectMark}`,
      );
    }
  }
  if (lines.length === 0) {
    lines.push("No matching memories found. Consider trying a broader search.");
  }
  return {
    content: [{ type: "text", text: lines.join("\n") }],
    details: {
      count: annotatedResults.length + episodeResults.length,
      retired: retiredResults
        .slice(0, RETIRED_SHOWN)
        .map((r: { memory: { id: string; supersededBy?: string } }) => ({
          id: r.memory.id,
          supersededBy: r.memory.supersededBy,
        })),
      relevanceReasons: annotatedResults
        .slice(0, limit ?? 5)
        .map((r: { memory: { id: string }; relevanceReason: string; relevance: number }) => ({
          id: r.memory.id,
          reason: r.relevanceReason,
          relevance: Math.round(r.relevance * 100) / 100,
        })),
    },
  };
}

export function runRecallList(args: MemoryToolArgs): AgentToolResult<unknown> {
  const { memory, params, limit, ctx } = args;
  const listLimit = limit ?? 20;
  const currentProject =
    ctx && typeof ctx.cwd === "string" ? deriveProjectIdFromCwd(ctx.cwd) : undefined;
  const allMemories = memory.getAll(listLimit);
  // Filter to current-project entries (or legacy entries without a projectId).
  const memories = currentProject
    ? allMemories.filter(
        (m: CognitiveMemoryEntry) => !m.projectId || m.projectId === currentProject,
      )
    : allMemories;
  const showFull = params.full ?? false;
  const lines: string[] = [];
  if (memories.length > 0) {
    lines.push("Semantic memories:");
    lines.push(
      memories.map((m: CognitiveMemoryEntry) => `- ${formatMemoryEntry(m, showFull)}`).join("\n"),
    );
  }
  if (ctx) {
    try {
      const threeMem = getExtensionState<MemoryStoresState>(
        ctx,
        "three-memory-stores",
        createMemoryStoresState,
      );
      const recent = threeMem.episodes
        .slice()
        .sort((a: { timestamp: number }, b: { timestamp: number }) => b.timestamp - a.timestamp)
        .slice(0, Math.min(listLimit, 5));
      if (recent.length > 0) {
        if (lines.length > 0) lines.push("");
        lines.push(`Recent episodes (${threeMem.episodes.length} total):`);
        for (const ep of recent) {
          const icon =
            ep.outcome === "success" ? "[ok]" : ep.outcome === "failure" ? "[fail]" : "[warn]";
          const time = new Date(ep.timestamp).toLocaleDateString();
          lines.push(`  ${icon} [id:${ep.id}] ${time} - ${ep.task.slice(0, 60)}`);
        }
      }
    } catch {
      /* three-memory-stores not available */
    }
  }
  if (lines.length === 0) {
    lines.push("No memories stored yet.");
  }
  return {
    content: [{ type: "text", text: lines.join("\n") }],
    details: { memories: memories as CognitiveMemoryEntry[] },
  };
}

export async function runRecallGet(args: MemoryToolArgs): Promise<AgentToolResult<unknown>> {
  const { memory, initPromise, params, ctx } = args;
  if (!params.id) {
    return {
      content: [{ type: "text", text: "action=recall_get requires 'id' parameter" }],
      details: { error: true, action: "recall_get" },
    };
  }
  await initPromise;
  const m = await memory.getById(params.id);
  if (!m && ctx) {
    try {
      const threeMem = getExtensionState<MemoryStoresState>(
        ctx,
        "three-memory-stores",
        createMemoryStoresState,
      );
      const ep = threeMem.episodes.find((e: { id: string }) => e.id === params.id);
      if (ep) {
        const time = formatMemoryTimestamp(ep.timestamp);
        const tags = ep.tags?.length ? ` [${ep.tags.join(", ")}]` : "";
        return {
          content: [
            {
              type: "text",
              text: `[episodic] ${time}${tags}\n  Task: ${ep.task}\n  Solution: ${ep.solution}\n  Outcome: ${ep.outcome}`,
            },
          ],
          details: {
            found: true,
            entryType: "episode", // explicit discriminator, not a synthesized CognitiveMemoryEntry
            memory: {
              id: ep.id,
              content: `${ep.task}: ${ep.solution}`,
              type: "episodic",
              tags: ep.tags ?? [],
              timestamp: ep.timestamp,
            },
          },
        };
      }
    } catch (err) {
      // Surface the failure instead of swallowing it.
      log.warn(`[memory-agent-bridge] three-memory-stores lookup failed: ${err}`);
    }
  }
  if (!m) {
    return {
      content: [{ type: "text", text: `Memory ${params.id} not found` }],
      details: { found: false },
    };
  }
  const time = formatMemoryTimestamp(m.timestamp);
  const tags = m.tags.length > 0 ? ` [${m.tags.join(", ")}]` : "";
  const source = m.source ? `\n  Source: ${m.source}` : "";
  const retired = m.supersededBy ? `\n  RETIRED: superseded by ${m.supersededBy}` : "";
  return {
    content: [
      {
        type: "text",
        text: `[${m.type}] ${time}${tags}${retired}\n  ${m.content}${source}`,
      },
    ],
    details: { found: true, memory: m },
  };
}
