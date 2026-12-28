/**
 * Turn End Handler - main enforcement loop.
 *
 * Fires on turn_end: error burst detection, context overflow, redundancy,
 * critical signals, orphan chain detection, claim tracking, L2 signal bundling.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../lib/core/logger.js";
import { detectMissingVerification, recordCodeChange } from "../detection/verification.js";
import {
  type TurnAnalysisContext,
  detectRedundancySignal,
  handleCriticalSignals,
} from "./turn-analysis.js";
import { detectOrphanChains } from "./orphan-chains.js";
import { getNudgeManager } from "../nudge-manager.js";
import { runL2SessionSignals } from "./turn-end-l2.js";
import { getState, ERROR_BURST_THRESHOLD } from "../state.js";
import {
  recordTurnEnd,
  detectToolLoop,
  getToolLoopState,
  markLoopFired,
} from "../../../lib/detection/tool-loop-detector.js";
import { getStopReason, getMessageContent } from "../../../lib/state/extension-state.js";
import { type TurnState } from "../types.js";
import { validateTurn } from "../validation.js";
import { sendEnforcementWhisper } from "../whisper.js";
import { knownFiles, loadFileContent } from "../similarity.js";
import { enforcementSignals, SIGNAL_KEYS } from "../signals.js";

const log = createLogger("enforcement:turn-end");

// Block types that carry a tool call. pi normalizes assistant content to the
// first; the other spellings are accepted so an unrecognized block shape is
// read as a delivered tool call rather than as an empty turn.
const TOOL_CALL_BLOCK_TYPES = new Set(["toolCall", "tool_call", "tool_use"]);

/** `{input, output}` from a message's usage record, or null when it has none. */
function usageCounts(message: object): { input: number; output: number } | null {
  const usage = (message as { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") return null;
  const count = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) ? value : 0;
  return {
    input: count((usage as { input?: unknown }).input),
    output: count((usage as { output?: unknown }).output),
  };
}

/**
 * Whether a turn's assistant message is a completion the provider delivered
 * nothing for: no text, no tool call, and a usage record accounting for no
 * tokens. An absent usage record counts as nothing produced — some providers
 * omit the field, and an absent record is not evidence of delivery.
 *
 * The test is the message's own shape. No provider id, model id or route name
 * appears here: an empty body is an empty body whichever endpoint sent it, and
 * a rule keyed on one of them would miss the next.
 */
export function isEmptyCompletion(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  if ((message as { role?: unknown }).role !== "assistant") return false;
  // Error and aborted turns produced no delivery by definition; their error
  // path handles reporting (and model-fallback preserves content:[] while
  // rewriting errorMessage, which must not be misreported as an empty reply).
  const m = message as { stopReason?: unknown; errorMessage?: unknown };
  if (m.stopReason === "error" || m.stopReason === "aborted") return false;
  if (typeof m.errorMessage === "string" && m.errorMessage.trim().length > 0) return false;

  const content = getMessageContent(message);
  const hasText = content.some(
    (block) =>
      block.type === "text" && typeof block.text === "string" && block.text.trim().length > 0,
  );
  if (hasText) return false;
  if (content.some((block) => TOOL_CALL_BLOCK_TYPES.has(block.type))) return false;

  const usage = usageCounts(message);
  return usage === null || (usage.input === 0 && usage.output === 0);
}

/**
 * The one line an empty completion gets, or null for a delivered turn.
 *
 * It names the fact and the fields that identify the occurrence — provider,
 * model, and the turn the message belongs to — and stops there: the message
 * carries no cause, so the line claims none. Exported for the fixture, which
 * asserts the shape table and drives the emitter below through the real
 * turn_end loop.
 */
export function describeEmptyCompletion(message: unknown, turn: unknown): string | null {
  if (!isEmptyCompletion(message)) return null;
  const field = (name: "provider" | "model"): string => {
    const value = (message as Record<string, unknown>)[name];
    return typeof value === "string" && value.trim().length > 0 ? value : "unknown";
  };
  const turnLabel = typeof turn === "number" && Number.isFinite(turn) ? String(turn) : "unknown";
  return (
    `Provider returned an empty completion: provider=${field("provider")} ` +
    `model=${field("model")} turn=${turnLabel}. No text, no tool call, and a ` +
    `usage record accounting for no tokens.`
  );
}

/** The emitter: one diagnostic line per empty completion, through this
 *  module's logger — the surrounding code's own path. */
export function reportEmptyCompletion(message: unknown, turn: unknown): boolean {
  const line = describeEmptyCompletion(message, turn);
  if (!line) return false;
  log.warn(line);
  return true;
}

export async function dispatchTurnEndLoop(
  pi: ExtensionAPI,
  event: any,
  ctx: ExtensionContext,
): Promise<void> {
  if (!getState(ctx).enforcementActive) return;

  const actualTools: string[] = (event.toolResults || [])
    .map((r: any) => r.toolName)
    .filter((name: string) => name && name.trim().length > 0);
  const erroredTools: Set<string> = new Set(
    (event.toolResults || [])
      .filter((r: any) => r.isError && r.toolName && r.toolName.trim().length > 0)
      .map((r: any) => r.toolName),
  );
  const hadErrors = erroredTools.size > 0;

  // Natural-stop tracking
  // Records whether this turn was a natural agent stop: assistant final
  // response with stopReason "stop" and no tool calls. The session_compact
  // re-orientation whisper reads this to decide whether a post-compaction
  // wake is needed — a natural stop must NOT be woken with triggerTurn:true
  // (that is the forced-turn noise the user flagged); only mid-work turns
  // (tool calls or a non-"stop" stopReason) get the wake. Cleared on
  // turn_start (handler-registry.ts) so a re-prompt after a natural stop
  // does not carry a stale classification into a mid-work compaction.
  getState(ctx).lastTurnWasNaturalStop =
    event.message.role === "assistant" &&
    getStopReason(event.message) === "stop" &&
    actualTools.length === 0;

  // Tool output extraction (for verification judge)
  // Every tool result gets an entry prefixed with [OK] or [FAIL] so the
  // judge can verify exit status without regex-parsing truncated output.
  // - Success with output:  `bash [OK]: 42 passed, 0 failed`
  // - Success with no stdout: `bash [OK]: (no output)`
  // - Failure:              `bash [FAIL]: Error: can't find ...`
  const toolOutputs: string[] = [];
  const MAX_OUTPUT_CHARS = 300;
  for (const r of event.toolResults || []) {
    const status = r.isError ? "FAIL" : "OK";
    const outputText = (r.content || [])
      .filter((c: any) => c?.type === "text")
      .map((c: any) => c.text || "")
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (outputText) {
      const truncated =
        outputText.length > MAX_OUTPUT_CHARS
          ? outputText.slice(0, MAX_OUTPUT_CHARS) + "..."
          : outputText;
      toolOutputs.push(`${r.toolName} [${status}]: ${truncated}`);
    } else {
      toolOutputs.push(`${r.toolName} [${status}]: (no output)`);
    }
  }

  // Error burst detection
  if (hadErrors) {
    const state = getState(ctx);
    state.consecutiveErrorTurns++;
    if (state.consecutiveErrorTurns === ERROR_BURST_THRESHOLD) {
      sendEnforcementWhisper(
        pi,
        ctx,
        `Error burst detected: ${state.consecutiveErrorTurns} consecutive errors. Consider stepping back.`,
        true, // critical - needs agent response
      );
    }
  } else {
    getState(ctx).consecutiveErrorTurns = 0;
  }
  const isBurst = getState(ctx).consecutiveErrorTurns >= ERROR_BURST_THRESHOLD;

  // Tool loop detection (per-turn tool sets)
  if (!isBurst) {
    const loopState = getToolLoopState(ctx);
    recordTurnEnd(loopState);
    const loopResult = detectToolLoop(loopState);
    if (loopResult.isLoop) {
      markLoopFired(loopState);
      // Tool-loop whispers must NOT force a continuation turn: the whisper is
      // delivered as the park class, which keeps the violation event for
      // MARS/analytics but records the warning for the turn's end instead of
      // steering. Without this, a tool-loop whisper
      // creates turn N+1, which also loops, creating turn N+2 — a cascade
      // that inflates the turn count and floods the session. The agent sees
      // the warning on its next natural turn.
      sendEnforcementWhisper(pi, ctx, loopResult.message, true, { delivery: "park" });
    }
  }

  // Context overflow detection
  const msgContent = getMessageContent(event.message);
  // One extraction for both substring checks: the same filter/map/join/lowercase
  // chain ran twice, once per word.
  const msgText = msgContent
    .filter((c: any) => c?.type === "text")
    .map((c: any) => c?.text || "")
    .join(" ")
    .toLowerCase();
  const isOverflowTurn =
    event.message.role === "assistant" &&
    "stopReason" in event.message &&
    getStopReason(event.message) === "error" &&
    msgText.includes("context") &&
    msgText.includes("overflow");

  if (isOverflowTurn) {
    getState(ctx).overflowRecently = getState(ctx).currentTurn;
  }

  // Empty completion detection
  // A provider can answer with an empty body and no error: content is empty,
  // there is no tool call, and the usage record accounts for no tokens, so the
  // turn ends on "stop" and nothing above reacts — the overflow branch needs
  // an error and text to read, and the natural-stop flag only records that the
  // loop may sleep. Without a line here the occurrence reaches the owner as a
  // reply that never existed. One line, once per turn.
  reportEmptyCompletion(event.message, event.turnIndex);

  // Code change tracking
  if (actualTools.some((t: string) => ["edit", "write"].includes(t))) {
    recordCodeChange(getState(ctx).currentTurn, ctx);
  }

  if (!isBurst) {
    detectMissingVerification(pi, ctx, getState(ctx).currentTurn);
  }

  const scratchpadUpdated = actualTools.includes("scratchpad");
  if (scratchpadUpdated) {
    getState(ctx).lastScratchpadNudgeTurn = -100;
  }

  const memoryUpdated = actualTools.some((t: string) => ["memory_store", "memory"].includes(t));

  // Truth-seeking trigger: verify_claim/conflict_qa usage
  // When the agent uses verification tools, briefly surface TRUTH-SEEKING
  // mode explicitly, confirming the correct epistemic stance.
  const truthTools = actualTools.filter((t: string) => ["verify_claim", "conflict_qa"].includes(t));
  if (truthTools.length > 0) {
    enforcementSignals[SIGNAL_KEYS.truth_seeking_trigger] = {
      turn: getState(ctx).currentTurn,
      text: `Truth-seeking triggered by ${truthTools.join(", ")}`,
      acted: true,
    };
  }

  if (memoryUpdated && enforcementSignals[SIGNAL_KEYS.unpersisted_learnings]) {
    delete enforcementSignals[SIGNAL_KEYS.unpersisted_learnings];
  }

  if (!memoryUpdated) {
    if (actualTools.length > 0 && !hadErrors) {
      getState(ctx).turnsSinceMemory++;
    }
  } else {
    getState(ctx).turnsSinceMemory = 0;
  }

  // Turn state recording
  const turnState: TurnState = {
    turnIndex: getState(ctx).currentTurn,
    plannedTools: [],
    actualTools,
    toolOutputs,
    scratchpadUpdated,
    memoryUpdated,
    sequenceRepetitionCount: 0,
    thinkCalledBeforeEdit: getState(ctx).toolChain.lastThinkCall >= getState(ctx).currentTurn - 2,
    planCalledForBugFix: getState(ctx).toolChain.lastPlanCall >= getState(ctx).currentTurn - 3,
  };

  getState(ctx).turnHistory.set(getState(ctx).currentTurn, turnState);
  if (getState(ctx).turnHistory.size > 50) {
    const oldest = Math.min(...getState(ctx).turnHistory.keys());
    getState(ctx).turnHistory.delete(oldest);
  }

  // One analysis context for both readers below: the redundancy pass and the
  // critical signals were building the same object twice.
  const tac: TurnAnalysisContext = {
    pi,
    ctx,
    state: getState(ctx),
    event: {
      role: event.message.role,
      stopReason: getStopReason(event.message),
    },
    actualTools,
    erroredTools,
    hadErrors,
    knownFiles,
    enforcementSignals,
    sendWhisper: (msg) => sendEnforcementWhisper(pi, ctx, msg),
    loadFileContent,
  };

  // Redundancy detection
  if (actualTools.some((t: string) => ["edit", "write"].includes(t))) {
    if (!isBurst) {
      await detectRedundancySignal(tac);
    }
  }

  // L3: Critical signals
  const prevTurn = getState(ctx).turnHistory.get(getState(ctx).currentTurn - 1);
  handleCriticalSignals(tac, prevTurn, turnState, getNudgeManager(ctx), validateTurn);

  // Orphan thought chain detection
  const orphanResult = detectOrphanChains(getState(ctx));
  if (!isBurst && orphanResult) {
    sendEnforcementWhisper(pi, ctx, orphanResult.suggestion);
  }

  // L2: Session Signals bundling
  runL2SessionSignals(pi, ctx, actualTools, hadErrors, isBurst, scratchpadUpdated);
}
