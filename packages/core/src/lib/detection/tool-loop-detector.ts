/**
 * Tool Loop Detector - single source of truth for "agent stuck repeating
 * the same call".
 *
 * One detector, one threshold, one window, one cooldown, one remedy.
 * Consumers (turn-outcome, dreamer, policy-rules) call detectToolLoop()
 * and either emit the unified whisper or just observe the verdict; none
 * runs its own detector. Separate detectors with separate thresholds
 * firing into the same whisper channel in the same turn hand the agent
 * contradictory remedies ("think", "switch tool", "add reflection").
 *
 * The LLM-based check in turn-outcome is kept as a higher-confidence
 * path: if the heuristic says "no loop" but the LLM sees a subtle
 * pattern (different tools, no progress), the LLM can still fire.
 * The two paths share a tryClaim-based dedup so only ONE whisper
 * per loop event reaches the agent.
 *
 * IDENTITY, NOT NAME. A recorded call carries the tool name and an
 * identity built from the arguments (toolCallIdentity). Sixteen `bash`
 * calls running sixteen different commands are a chain of work: the agent
 * is exploring, testing, committing, and nothing repeats. Sixteen runs of
 * the same command are a repeat, and sixteen turns of that same command
 * are a loop across turns. Name-only counting could not tell those apart,
 * which is why the detector used to accuse a chain of work at the same
 * threshold as a repeat. Measured over 672 stored accusations before the
 * change: 667 had a tail of twenty distinct calls under one name, none was
 * an identical repeat.
 *
 * STATE LIFECYCLE:
 *   - getToolLoopState(ctx) returns the per-session state via
 *     getExtensionState. Resets on session_start, no manual reset
 *     needed.
 *   - recordToolCall(state, toolName, input) is called from the tool_call
 *     event handler with the call's arguments.
 *   - recordTurnEnd() is called from turn_end to bump the counter
 *     used for cooldown comparison.
 *   - detectToolLoop() reads the state and returns the verdict.
 *
 * THRESHOLDS (one of each - change here, change everywhere):
 *   - TOOL_LOOP_THRESHOLD: 16 consecutive calls with one identity, or 16
 *     strictly alternating calls of two identities, or one identity across
 *     16 consecutive turns
 *   - TOOL_LOOP_WINDOW: 20 calls of history kept
 *   - TOOL_LOOP_COOLDOWN_TURNS: 8 turns between emissions
 *   - TOOL_TURN_WINDOW: 20 turns of per-turn history kept (the cross-turn
 *     shape needs 16 consecutive turns, so this bound is in turns)
 *
 * 16 catches the same call returning sixteen times. It does not catch a chain
 * of work that happens to use one tool, which is the whole point of the
 * identity rule: reading several files, running a build, a commit, and a grep
 * are different calls.
 *
 * Only this file decides a loop. The whisper that reaches the agent is the
 * enforcement handler's, driven by this verdict; the analytics and dreamer
 * paths keep their observations and deliver nothing. If any intentional
 * (metacognitive) tool - think, verify, verify_claim, finalize,
 * hypothesize, scratchpad, memory, memory_store, repl - appears anywhere
 * in the recorded window, the agent is engaged, not stuck, and
 * detectToolLoop()/detectToolLoopFromSequence() return NOT a loop.
 * Per-episode single delivery is enforced here by markLoopFired() + the
 * 8-turn TOOL_LOOP_COOLDOWN_TURNS gate, and the whisper never wakes the
 * agent (triggerTurn:false, see enforcement/handlers/turn-end-handler.ts).
 *
 * The whisper states what was observed - the same call, with identical
 * arguments, repeated - and never claims the absence of progress, which
 * this module cannot see.
 *
 * Split into parts under `./tool-loop-detector/`: `types.ts` (call, turn,
 * state and result shapes), `state.ts` (thresholds, state lifecycle, identity
 * and intentional-tool filter), `tail-runs.ts` (identity and alternation tail
 * lengths), `messages.ts` (whisper text), `detect.ts` (both verdicts) and
 * `index.ts` (the public re-export surface). The export surface of this path
 * is unchanged.
 */
export * from "./tool-loop-detector/index.js";
