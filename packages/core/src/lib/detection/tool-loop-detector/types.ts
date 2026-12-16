/**
 * Public vocabulary of the tool-loop detector: the recorded call and turn
 * shapes, the per-session state, and the verdict result shapes.
 */

/** One recorded call: the tool, and the equality key for its arguments. */
export interface ToolCallRecord {
  tool: string;
  identity: string;
}

/** A call to score, or a bare tool name. A bare name is what a caller has when
 *  it kept only names (the dreamer's historical log): it carries no argument
 *  evidence, so it cannot show that two calls are the same call. See
 *  detectToolLoopFromSequence for what that rules out. */
export type ToolCallLike = string | ToolCallRecord;

/** One turn's recorded calls, most recent turn first in ToolLoopState.perTurn. */
export interface ToolTurn {
  /** Tool names seen in this turn - what the intentional-use filter reads. */
  tools: Set<string>;
  /** This turn's calls, oldest first, capped at TOOL_LOOP_WINDOW. */
  calls: ToolCallRecord[];
}

export interface ToolLoopState {
  /** Calls per turn, most recent turn first. Turn boundaries are kept so a
   *  cross-turn loop (the same call every turn) can be scored separately from
   *  an intra-turn repeat, whose window spans the flat history below. */
  perTurn: ToolTurn[];
  /** Ordered flat history of the last TOOL_LOOP_WINDOW calls. Used for
   *  identity-run detection: consecutive calls that are the same call,
   *  whether within one turn or across turns. */
  history: ToolCallRecord[];
  /** Turn index when we last emitted a loop whisper. -1 if never. */
  lastFiredAtTurn: number;
  /** Monotonically increasing turn counter for cooldown math. */
  turnCount: number;
}

/** Which shape of repetition produced the verdict. */
export type ToolLoopPattern = "repeat" | "alternation" | "cross-turn" | "";

export interface ToolLoopResult {
  isLoop: boolean;
  tool: string;
  count: number;
  message: string;
  pattern: ToolLoopPattern;
}

export interface StatelessLoopResult {
  isLoop: boolean;
  tool: string;
  count: number;
  message: string;
  pattern: ToolLoopPattern;
}
