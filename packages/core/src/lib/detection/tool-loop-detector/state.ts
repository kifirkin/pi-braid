/**
 * Tool-loop state and thresholds: the one set of thresholds, the per-session
 * state lifecycle, argument-identity normalization, and the intentional-tool
 * filter the detector reads.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getExtensionState } from "../../state/extension-state.js";
import { hashForDedup } from "../../utils/dedup.js";
import type { ToolCallRecord, ToolLoopState, ToolTurn } from "./types.js";

/** Minimum consecutive same-identity calls (or turns) in the recent history to flag. */
export const TOOL_LOOP_THRESHOLD = 16;

/** How many recent calls to retain in the rolling window. Must be >= TOOL_LOOP_THRESHOLD + 1. */
export const TOOL_LOOP_WINDOW = 20;

/** Minimum turns between successive loop whispers. */
export const TOOL_LOOP_COOLDOWN_TURNS = 8;

/** How many turns of per-turn history to retain. A cross-turn loop needs
 *  TOOL_LOOP_THRESHOLD consecutive turns, so the bound is turn-shaped rather
 *  than call-shaped: bounding the total call count would evict the older turns
 *  of a busy agent and hide the very run the cross-turn shape looks for. Each
 *  turn's own call list is bounded by TOOL_LOOP_WINDOW. */
export const TOOL_TURN_WINDOW = TOOL_LOOP_THRESHOLD + 4;

/** Longest argument string kept verbatim in an identity. Longer values are
 *  replaced by a digest plus their length: a heredoc command runs to thousands
 *  of characters and would otherwise be retained twenty times over, while
 *  equality - the only thing the detector reads - survives the digest. */
const MAX_IDENTITY_VALUE_CHARS = 80;

// Intentional-use filter: metacognitive tools that prove the agent is
// engaged, not stuck. If any of these appears in the recorded window, the
// agent is deliberately reflecting/verifying/closing-out, not mechanically
// repeating a tool - so 16+ reads/greps with an occasional think do not
// read as a loop.
const INTENTIONAL_TOOLS = new Set([
  "think",
  "verify",
  "verify_claim",
  "finalize",
  "hypothesize",
  "scratchpad",
  "memory",
  "memory_store",
  "repl",
]);

export function createToolLoopState(): ToolLoopState {
  return {
    perTurn: [],
    history: [],
    lastFiredAtTurn: -1,
    turnCount: 0,
  };
}

export function getToolLoopState(ctx: ExtensionContext): ToolLoopState {
  return getExtensionState(ctx, "tool-loop-detector", createToolLoopState);
}

/**
 * Normalize an argument value for equality: whitespace collapsed, object keys
 * sorted (argument order is not identity), long strings digested.
 */
function normalizeArgValue(value: unknown): unknown {
  if (typeof value === "string") {
    const collapsed = value.replace(/\s+/g, " ").trim();
    return collapsed.length > MAX_IDENTITY_VALUE_CHARS
      ? `#${hashForDedup(collapsed)}:${collapsed.length}`
      : collapsed;
  }
  if (Array.isArray(value)) return value.map(normalizeArgValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    const source = value as Record<string, unknown>;
    for (const key of Object.keys(source).sort()) {
      const normalized = normalizeArgValue(source[key]);
      if (normalized !== undefined) out[key] = normalized;
    }
    return out;
  }
  return value;
}

/**
 * Build the equality key for one tool call: the tool name plus its normalized
 * arguments. Two calls share an identity exactly when they are the same call -
 * same tool, same arguments - which is what "the agent repeated itself" means.
 *
 * A call whose arguments are absent or empty is identified by its name alone;
 * there is no argument evidence to distinguish it from another call of the
 * same tool, so they count as the same call.
 */
export function toolCallIdentity(toolName: string, input?: unknown): string {
  if (!toolName) return "";
  if (input === undefined || input === null) return toolName;
  const normalized = normalizeArgValue(input);
  const serialized = JSON.stringify(normalized);
  if (!serialized || serialized === "{}" || serialized === "null") return toolName;
  return `${toolName} ${serialized}`;
}

function openTurn(): ToolTurn {
  return { tools: new Set<string>(), calls: [] };
}

/** Drop whole turns from the oldest end past the per-turn window. */
function trimPerTurn(state: ToolLoopState): void {
  while (state.perTurn.length > TOOL_TURN_WINDOW) state.perTurn.pop();
}

/**
 * Record a tool invocation. Call this from the tool_call event handler with
 * the tool name and its arguments. Adds the call to the current (most recent)
 * turn. If no turn has started yet, creates one.
 */
export function recordToolCall(state: ToolLoopState, toolName: string, input?: unknown): void {
  if (!toolName) return;
  if (state.perTurn.length === 0) state.perTurn.push(openTurn());
  const turn = state.perTurn[0];
  turn.tools.add(toolName);

  const record: ToolCallRecord = { tool: toolName, identity: toolCallIdentity(toolName, input) };
  turn.calls.push(record);
  if (turn.calls.length > TOOL_LOOP_WINDOW) turn.calls.shift();

  trimPerTurn(state);

  state.history.push(record);
  if (state.history.length > TOOL_LOOP_WINDOW) {
    state.history.shift();
  }
}

/**
 * Record the end of a turn. Call this from the turn_end handler to
 * bump the counter and open a new turn for the next round of tool calls.
 */
export function recordTurnEnd(state: ToolLoopState): void {
  state.turnCount++;
  state.perTurn.unshift(openTurn());
  trimPerTurn(state);
}

/**
 * Mark a loop whisper as fired at the current turn. Call this after
 * actually emitting the whisper so subsequent calls to detectToolLoop
 * respect the cooldown.
 */
export function markLoopFired(state: ToolLoopState): void {
  state.lastFiredAtTurn = state.turnCount;
}

/** True when the agent showed any intentional (metacognitive) tool in the
 *  recorded history window. History is already capped at TOOL_LOOP_WINDOW. */
export function hasIntentionalToolInHistory(history: ToolCallRecord[]): boolean {
  return history.some((call) => INTENTIONAL_TOOLS.has(call.tool));
}

/** True when any per-turn tool set in the window contains an intentional tool. */
export function hasIntentionalToolInTurns(perTurn: ToolTurn[]): boolean {
  for (const turn of perTurn) {
    for (const tool of turn.tools) {
      if (INTENTIONAL_TOOLS.has(tool)) return true;
    }
  }
  return false;
}
