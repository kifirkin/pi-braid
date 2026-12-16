// Episode action handlers for the memory tool: episodes_search, episodes_list
// and episodes_add.

import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { deriveProjectIdFromCwd } from "../../../lib/memory/past-insights.js";
import { getMemoryWriteGateConfig } from "../../../lib/config/braid-settings.js";
import { applyWriteGateLogged } from "../../../lib/memory/write-log.js";
import { selectRecentEpisodes } from "../../../lib/memory/write-quality.js";
import { textResult } from "../../../lib/utils/extension-utils.js";
import type { Episode } from "../three-memory-stores/index.js";
import { addEpisode, retrieveEpisodes } from "../three-memory-stores/index.js";
import { flushEpisodeAppends } from "../three-memory-stores/episodes-disk.js";
import { solutionLabel } from "../three-memory-stores/episodes.js";
import { getThreeMem, log, type MemoryToolArgs } from "./memory-tool-shared.js";

export function runEpisodesSearch(args: MemoryToolArgs): AgentToolResult<unknown> {
  const { params, limit, ctx } = args;
  if (!params.query) {
    return {
      content: [{ type: "text", text: "action=episodes_search requires 'query' parameter" }],
      details: { error: true, action: "episodes_search" },
    };
  }
  const state = getThreeMem(ctx);
  if (!state) return textResult("No episodes stored yet.");
  const episodeLimit = limit ?? 3;
  const episodes = retrieveEpisodes(
    state,
    params.query,
    episodeLimit,
    deriveProjectIdFromCwd(ctx?.cwd ?? ""),
  );
  if (episodes.length === 0)
    return textResult("No relevant episodes found. Consider trying broader search.");

  const lines: string[] = [`Found ${episodes.length} relevant episodes:\n`];
  for (const ep of episodes) {
    const outcomeIcon =
      ep.outcome === "success" ? "[ok]" : ep.outcome === "failure" ? "[fail]" : "[warn]";
    const ageMinutes = Math.round((Date.now() - ep.timestamp) / 60000);
    const provenance = `[MEMORY project=${ep.project || "unknown"} age=${ageMinutes}m ago]`;
    const confTag =
      (ep as { memoryConfidence?: number }).memoryConfidence != null
        ? ` conf=${((ep as { memoryConfidence?: number }).memoryConfidence! * 100).toFixed(0)}%`
        : "";
    const crossTag = (ep as { _crossSession?: boolean })._crossSession ? " [CROSS-SESSION]" : "";
    const qualityTag = ep.quality != null ? ` quality=${(ep.quality * 100).toFixed(0)}%` : "";
    lines.push(
      `${provenance}${confTag}${qualityTag}${crossTag} ${outcomeIcon} [${ep.outcome}] ${ep.task}`,
    );
    lines.push(
      `   ${solutionLabel(ep.solution)}: ${ep.solution.slice(0, 500)}${ep.solution.length > 500 ? "..." : ""}`,
    );
    lines.push(`   Tools: ${ep.toolSequence.join(" -> ")}`);
    lines.push(`   Similarity: ${(ep.similarity * 100).toFixed(0)}%`);
    lines.push("");
  }
  return textResult(lines.join("\n"));
}

export function runEpisodesList(args: MemoryToolArgs): AgentToolResult<unknown> {
  const { ctx } = args;
  const state = getThreeMem(ctx);
  if (!state || state.episodes.length === 0) return textResult("No episodes stored.");
  const lines: string[] = [`Episodes (${state.episodes.length} total):\n`];
  for (const ep of state.episodes.slice(-10).reverse()) {
    const outcomeIcon =
      ep.outcome === "success" ? "[ok]" : ep.outcome === "failure" ? "[fail]" : "[warn]";
    lines.push(`${outcomeIcon} ${ep.task.slice(0, 60)}...`);
  }
  return textResult(lines.join("\n"));
}

export async function runEpisodesAdd(args: MemoryToolArgs): Promise<AgentToolResult<unknown>> {
  const { params, ctx } = args;
  if (!params.task || !params.solution || !params.outcome) {
    return textResult("Error: task, solution, and outcome are required for action=episodes_add");
  }
  const state = getThreeMem(ctx);
  if (!state) return textResult("Error: three-memory-stores not available");
  const project = deriveProjectIdFromCwd(ctx?.cwd ?? "");
  // Agent-explicit write: a suppressed candidate is reported with
  // its reason or the id of the episode it duplicates — never a
  // silent drop.
  const gate = applyWriteGateLogged(getMemoryWriteGateConfig(), {
    site: "episodesAdd",
    task: params.task,
    solution: params.solution,
    recent: selectRecentEpisodes(state.episodes, project),
  });
  if (!gate.write) {
    const decision = gate.decision;
    if (decision.action === "skip-dup") {
      return textResult(
        `Episode already stored: [${decision.existingId}] ` +
          `(${decision.match} match). Not written again.`,
      );
    }
    return textResult(
      `Episode not stored: ` +
        (decision.action === "reject" ? decision.reason : "suppressed by the write gate"),
    );
  }
  const episode = addEpisode(
    state,
    params.task,
    gate.solution,
    params.outcome as Episode["outcome"],
    [],
    params.tags ?? [],
    project,
  );
  // The result text says "Episode added" — make it disk-true: the
  // append lands before the agent is told the episode exists. A
  // failed append degrades to a note (the episode is in the
  // in-memory store; the shutdown compaction retries it).
  try {
    await flushEpisodeAppends();
  } catch (flushErr) {
    log.warn(`episodes_add append flush failed: ${flushErr}`);
  }
  return textResult(
    `Episode added: "${params.task.slice(0, 50)}..." (${params.outcome}) [${episode.id}]`,
  );
}
