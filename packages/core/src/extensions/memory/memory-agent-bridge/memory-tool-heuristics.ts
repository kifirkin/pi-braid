// Heuristic action handlers for the memory tool: heuristics_list,
// heuristics_add and heuristics_evolve.

import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { textResult } from "../../../lib/utils/extension-utils.js";
import {
  addHeuristicRule,
  evolveHeuristic,
  getApplicableHeuristics,
  getPrioritizedHeuristics,
} from "../three-memory-stores/index.js";
import { getThreeMem, type MemoryToolArgs } from "./memory-tool-shared.js";

export function runHeuristicsList(args: MemoryToolArgs): AgentToolResult<unknown> {
  const { params, ctx } = args;
  const state = getThreeMem(ctx);
  if (!state) return textResult("No heuristics found.");
  const rules = params.context
    ? getApplicableHeuristics(state, params.context)
    : getPrioritizedHeuristics(state);
  if (rules.length === 0) return textResult("No heuristics found.");
  const lines: string[] = [`Heuristics (${rules.length} total):\n`];
  for (const rule of rules) {
    lines.push(`[${rule.priority.toFixed(2)}] ${rule.condition}`);
    lines.push(`   -> ${rule.action}`);
    lines.push(`   Success rate: ${(rule.successRate * 100).toFixed(0)}% (${rule.uses} uses)`);
    lines.push("");
  }
  return textResult(lines.join("\n"));
}

export function runHeuristicsAdd(args: MemoryToolArgs): AgentToolResult<unknown> {
  const { params, ctx } = args;
  if (!params.condition || !params.action_text) {
    return textResult("Error: condition and action_text are required for action=heuristics_add");
  }
  const state = getThreeMem(ctx);
  if (!state) return textResult("Error: three-memory-stores not available");
  const rule = addHeuristicRule(state, params.condition, params.action_text);
  return textResult(
    `Heuristic added: "${params.condition}" -> "${params.action_text}" [${rule.id}]`,
  );
}

export function runHeuristicsEvolve(args: MemoryToolArgs): AgentToolResult<unknown> {
  const { params, ctx } = args;
  if (!params.rule_id || params.success === undefined) {
    return textResult("Error: rule_id and success are required for action=heuristics_evolve");
  }
  const state = getThreeMem(ctx);
  if (!state) return textResult("Error: three-memory-stores not available");
  evolveHeuristic(state, params.rule_id, params.success);
  return textResult(`Heuristic evolved: ${params.rule_id} (success: ${params.success})`);
}
