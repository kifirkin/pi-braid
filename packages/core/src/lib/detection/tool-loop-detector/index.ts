/**
 * Public surface of the tool-loop detector, re-exported from its parts:
 * thresholds, state lifecycle and identity, verdicts, and their result types.
 */

export {
  TOOL_LOOP_COOLDOWN_TURNS,
  TOOL_LOOP_THRESHOLD,
  TOOL_LOOP_WINDOW,
  TOOL_TURN_WINDOW,
  createToolLoopState,
  getToolLoopState,
  markLoopFired,
  recordToolCall,
  recordTurnEnd,
  toolCallIdentity,
} from "./state.js";
export { detectToolLoop, detectToolLoopFromSequence } from "./detect.js";
export type {
  StatelessLoopResult,
  ToolCallLike,
  ToolCallRecord,
  ToolLoopPattern,
  ToolLoopResult,
  ToolLoopState,
  ToolTurn,
} from "./types.js";
