/**
 * Context Lifecycle Extension - S-MMU Active Context Management
 *
 * AUTOMATION layer that works WITH context-manager.
 * NO new tools - uses existing context_navigate, context_compress, etc.
 *
 * R-CCAM-inspired loop:
 * - Retrieval: Signal detection from session content
 * - Cognition: Policy evaluation with governance
 * - Control: Action selection with constraint checking
 * - Action: Proposal injection or immediate execution
 * - Memory: CustomEntry persistence with outcome tracking
 *
 * The entry point registers the session_start and memory_evict listeners and
 * wires the tick (before-agent-start.ts), the tool_call listener
 * (tool-call-handler.ts), and the context_proposals tool (proposals-tool.ts).
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../lib/core/logger.js";
import { eventBus } from "../../../lib/events/event-bus.js";
import {
  registerSessionStartHandler,
  SessionPhase,
} from "../../../lib/state/session-start-queue.js";
import { clearInjections } from "../../../lib/utils/injection-tracker.js";

// Note: turn_end handlers in this module use the session-scoped getState(ctx)
// pattern to read the latest state. Module-level `state()` is the fallback
// when ctx is not available.
import { state, resetState } from "./state.js";
// Note: state.ts types and functions are intentionally NOT re-exported.
// All consumers (this file, helpers.ts) access them via the import above.
// External callers should depend on `./state.js` directly if they need
// access to state types or functions. This removes the public-API surface
// area (it has zero external callers, so nothing depends on it).

// Policy engine + signal-detector state are per-session fields of
// ContextLifecycleState (see ./state.ts): each session starts with a fresh
// engine + detector. Access via `state(ctx).policyEngine` / `.detector`.

import { registerBeforeAgentStart } from "./before-agent-start.js";
import { registerToolCallHandler } from "./tool-call-handler.js";
import { registerProposalsTool } from "./proposals-tool.js";

// Re-export for backward compat
export {
  getContextUsage,
  getContextTokens,
  getAllEntries,
  getBranchEntries,
  readProposalsFromSession,
  readSnapshotsFromSession,
  formatDuration,
  interpolateMessage,
  proposalKeyFor,
} from "./helpers.js";

// Module State

const log = createLogger("context-lifecycle");

// Extension Factory

export default function contextLifecycleExtension(pi: ExtensionAPI): void {
  // session_start
  registerSessionStartHandler(
    pi,
    SessionPhase.MemoryState,
    async (_event: unknown, ctx: ExtensionContext) => {
      resetState(ctx);
      // state(ctx) is fresh per session; the policy
      // engine and signal detector live inside the per-session state, so
      // no manual reset is needed for them. clearInjections() is a
      // process-global tracker (see lib/utils/injection-tracker.ts) and
      // must be cleared explicitly on session boundaries.
      state(ctx).outcomes.length = 0;
      clearInjections();
    },
  );

  // Subscribe to memory_evict events to adjust compact nudge escalation
  eventBus.on("memory_evict", (event) => {
    log.debug(`[context-lifecycle] Memory eviction: ${event.reason} (${event.count} entries)`);
    // Large evictions increase compact urgency for the next proposal check
    if (event.count > 5) {
      const s = state();
      s.compactNudgeEscalationSteps = Math.min(5, s.compactNudgeEscalationSteps + 1);
    }
  });

  registerBeforeAgentStart(pi);
  registerToolCallHandler(pi);
  registerProposalsTool(pi);

  // No context_signal tool (internal API, not agent-facing). queueSignal()
  // remains exported from signal-detector.ts for direct extension use:
  //   import { queueSignal, createDetectorState } from "./signal-detector.js";
  //   queueSignal(detectorState, "task_boundary", { action: "tag" });
}
