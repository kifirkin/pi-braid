/**
 * The detector verdicts: the stateful tail check and the stateless sequence
 * check that share thresholds, windows, intentional-tool filter and messages.
 */

import {
  TOOL_LOOP_COOLDOWN_TURNS,
  TOOL_LOOP_THRESHOLD,
  TOOL_LOOP_WINDOW,
  hasIntentionalToolInHistory,
  hasIntentionalToolInTurns,
} from "./state.js";
import { alternationTailRun, identityTailRun } from "./tail-runs.js";
import { alternationMessage, repeatMessage } from "./messages.js";
import type {
  StatelessLoopResult,
  ToolCallLike,
  ToolCallRecord,
  ToolLoopResult,
  ToolLoopState,
} from "./types.js";

const NOT_A_LOOP: ToolLoopResult = { isLoop: false, tool: "", count: 0, message: "", pattern: "" };

/**
 * Detect a loop at the tail of a call sequence. Three shapes:
 *
 * 1. Repeat: one identity at the end of the history, TOOL_LOOP_THRESHOLD or
 *    more calls long. The common `read the same file 16 times` loop.
 * 2. Alternation: two identities oscillating strictly (A,B,A,B,...) for
 *    TOOL_LOOP_THRESHOLD or more calls. Each call is distinct from the one
 *    before it, so only the whole-window shape names this as a loop.
 * 3. Cross-turn: one identity present in TOOL_LOOP_THRESHOLD consecutive
 *    turns. Catches an agent that does other work in between but returns to
 *    the same call every turn.
 *
 * A tail of one tool name whose calls are all distinct is a chain of work and
 * matches none of the three.
 */
export function detectToolLoop(state: ToolLoopState): ToolLoopResult {
  // Cooldown gate. Only applies once we've fired at least once.
  if (
    state.lastFiredAtTurn >= 0 &&
    state.turnCount - state.lastFiredAtTurn < TOOL_LOOP_COOLDOWN_TURNS
  ) {
    return NOT_A_LOOP;
  }

  // If the agent used any intentional (metacognitive) tool anywhere in the
  // recorded window, it is deliberately engaged, not stuck in a loop. Applies
  // to all three shapes; a think/verify/finalize inside the window kills the
  // loop verdict even when the tail still repeats.
  if (hasIntentionalToolInHistory(state.history) || hasIntentionalToolInTurns(state.perTurn)) {
    return NOT_A_LOOP;
  }

  if (state.history.length >= TOOL_LOOP_THRESHOLD) {
    const repeat = identityTailRun(state.history);
    if (repeat && repeat.count >= TOOL_LOOP_THRESHOLD) {
      return {
        isLoop: true,
        tool: repeat.call.tool,
        count: repeat.count,
        message: repeatMessage(repeat.call, repeat.count, false),
        pattern: "repeat",
      };
    }

    const alternation = alternationTailRun(state.history);
    if (alternation && alternation.count >= TOOL_LOOP_THRESHOLD) {
      return {
        isLoop: true,
        tool: alternation.a.tool,
        count: alternation.count,
        message: alternationMessage(alternation.a, alternation.b, alternation.count),
        pattern: "alternation",
      };
    }
  }

  // Cross-turn: only relevant when the agent spans multiple turns. Empty
  // turns are transparent: recordTurnEnd() opens the next turn, so the newest
  // entry is empty at detection time by construction, and a turn that made no
  // tool calls carries no evidence either way. A populated turn without the
  // call ends the run.
  const populated = state.perTurn.filter((turn) => turn.calls.length > 0);
  if (populated.length >= 2) {
    let best: { call: ToolCallRecord; turns: number } | null = null;
    const seen = new Set<string>();
    for (const call of populated[0].calls) {
      if (seen.has(call.identity)) continue;
      seen.add(call.identity);
      let turns = 0;
      for (const turn of populated) {
        if (turn.calls.some((c) => c.identity === call.identity)) turns++;
        else break;
      }
      if (!best || turns > best.turns) best = { call, turns };
    }
    if (best && best.turns >= TOOL_LOOP_THRESHOLD) {
      return {
        isLoop: true,
        tool: best.call.tool,
        count: best.turns,
        message: repeatMessage(best.call, best.turns, true),
        pattern: "cross-turn",
      };
    }
  }

  return NOT_A_LOOP;
}

//
// The stateful detectToolLoop() above is for callers that record calls
// incrementally (the tool_call event handler and the failure-trace collector).
// This helper is for callers that hold a complete sequence at hand (the
// dreamer) and need no cooldown or cross-turn state. Same threshold, same
// window, same messages.
//
// It accepts recorded calls, and it accepts bare tool names for callers that
// kept only names - and a name is not a call. Sixteen identical names are
// indistinguishable from sixteen different commands under that name, which is
// exactly the false accusation this module was rewritten to stop making. A
// sequence that carries no identities therefore returns NOT a loop: the
// stateless path can only accuse when it can show the same call repeating, and
// a caller that wants that verdict must pass what recordToolCall recorded
// (ToolLoopState.history) rather than a name log.

/** Narrow a ToolCallLike to a record, or null when it is a bare name. */
function asRecord(entry: ToolCallLike): ToolCallRecord | null {
  if (typeof entry === "string") return null;
  if (!entry || typeof entry.tool !== "string" || typeof entry.identity !== "string") return null;
  return entry;
}

export function detectToolLoopFromSequence(sequence: ToolCallLike[]): StatelessLoopResult {
  if (sequence.length < TOOL_LOOP_THRESHOLD) {
    return { isLoop: false, tool: "", count: 0, message: "", pattern: "" };
  }
  // Cap to WINDOW so the check is consistent with the stateful path.
  const windowed =
    sequence.length > TOOL_LOOP_WINDOW ? sequence.slice(-TOOL_LOOP_WINDOW) : sequence;

  const records: ToolCallRecord[] = [];
  for (const entry of windowed) {
    const record = asRecord(entry);
    if (!record) {
      // A bare name is not a call: no argument evidence, no identity.
      return { isLoop: false, tool: "", count: 0, message: "", pattern: "" };
    }
    records.push(record);
  }

  // Intentional-use filter: any metacognitive tool in the windowed slice means
  // the agent is engaged, not stuck. Mirrors the stateful path.
  if (hasIntentionalToolInHistory(records)) {
    return { isLoop: false, tool: "", count: 0, message: "", pattern: "" };
  }

  const repeat = identityTailRun(records);
  if (repeat && repeat.count >= TOOL_LOOP_THRESHOLD) {
    return {
      isLoop: true,
      tool: repeat.call.tool,
      count: repeat.count,
      message: repeatMessage(repeat.call, repeat.count, false),
      pattern: "repeat",
    };
  }

  const alternation = alternationTailRun(records);
  if (alternation && alternation.count >= TOOL_LOOP_THRESHOLD) {
    return {
      isLoop: true,
      tool: alternation.a.tool,
      count: alternation.count,
      message: alternationMessage(alternation.a, alternation.b, alternation.count),
      pattern: "alternation",
    };
  }

  return { isLoop: false, tool: "", count: 0, message: "", pattern: "" };
}
