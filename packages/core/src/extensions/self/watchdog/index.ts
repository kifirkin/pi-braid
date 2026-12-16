/**
 * Pi Watchdog Extension — liveness/stall state machine.
 *
 * Two layers, same extension:
 *   1. Passive session monitor (legacy): tracks per-session uptime / idle /
 *      message count, surfaces via the `watchdog-status` TUI command.
 *   2. Active watchdog engine: monitors
 *      turn progress + keyring LLM feedback + tunnel liveness, detects the
 *      stall/quota/tunnel matrix (zero LLM), and escalates via a waking
 *      `[braid-whisper - watchdog]` whisper + optional 1-line tg signal.
 *
 * Default-ON; the
 * whole engine is code-constant defaulted and overridable via
 * `broker.watchdog` in settings.json (see config.ts) — no env vars.
 *
 * Ownership boundary: watchdog owns liveness/stall/escalation.
 * The heartbeat-scheduler owns cognitive interventions (silence/context/
 * error-accumulation triggers, meta-learning tick, whisper-batcher) — this
 * extension does NOT re-emit those events.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getExtensionState, hasExtensionState } from "../../../lib/state/extension-state.js";
import { createLogger } from "../../../lib/core/logger.js";
import {
  registerSessionStartHandler,
  SessionPhase,
} from "../../../lib/state/session-start-queue.js";
import { eventBus } from "../../../lib/events/event-bus.js";
import {
  MESSAGE_END,
  TOOL_CALL,
  TOOL_EXECUTION_END,
  SESSION_SHUTDOWN,
  AGENT_END,
} from "../../../lib/core/event-names.js";
import { loadWatchdogConfig } from "./config.js";
import { buildWatchdogSession, disposeWatchdogSession } from "./session-lifecycle.js";
import {
  WATCHDOG_ENGINE_KEY,
  sessionPathOf,
  engineFor,
  noteSessionStart,
  noteMessageProgress,
  noteToolCallProgress,
  noteAgentStart,
  noteAgentEnd,
  getTrackedSession,
  takeLiveWatchdogSession,
  type WatchdogSessionState,
} from "./session-state.js";

const log = createLogger("watchdog");

function formatTime(ms: number): string {
  if (ms < 60000) return `${Math.floor(ms / 1000)}s`;
  if (ms < 3600000) return `${Math.floor(ms / 60000)}m`;
  return `${Math.floor(ms / 3600000)}h`;
}

/** Bounded tail of the assistant text seen on the wire (resume-marker payload). */
function partialTextOf(message: unknown): string | undefined {
  const content = (message as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return undefined;
  for (let i = content.length - 1; i >= 0; i--) {
    const part = content[i] as { type?: string; text?: string } | undefined;
    if ((part?.type === "text" || part?.type === "thinking") && typeof part.text === "string") {
      return part.text;
    }
  }
  return undefined;
}

/** Args preview for the resume marker; JSON can throw on exotic inputs. */
function argsPreviewOf(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined;
  try {
    return JSON.stringify(input);
  } catch {
    return undefined;
  }
}

export default function (pi: ExtensionAPI) {
  const config = loadWatchdogConfig();

  // Session lifecycle

  registerSessionStartHandler(pi, SessionPhase.Background, async (_event, ctx) => {
    const path = sessionPathOf(ctx);
    noteSessionStart(path);
    ctx.ui.setStatus("watchdog", "active");

    // Active engine: build once per session, register the session for stall
    // tracking, start the monitor loop.
    const st = getExtensionState<WatchdogSessionState>(ctx, WATCHDOG_ENGINE_KEY, () =>
      buildWatchdogSession(pi, config, ctx),
    );
    st.engine?.observeSessionStart(path);
    log.info(
      `[watchdog] engine ${config.mode} (base ${config.baseMs}ms, hot ${config.hotMs}ms, ` +
        `stall ${config.stallMult}×, quota ${config.quotaErrors}, tunnel ${config.tunnelFailures})`,
    );
  });

  pi.on(SESSION_SHUTDOWN, (_event, ctx) => {
    // The live registry is the reliable path (see liveWatchdogSessions); the
    // bucket lookup below is the fallback for states built before this file
    // tracked them. Path resolution is guarded: a stale ctx throws on both
    // `sessionManager` and `cwd` getters, and that must not lose the fallback.
    let path: string | undefined;
    try {
      path = sessionPathOf(ctx);
    } catch {
      path = undefined;
    }
    if (path !== undefined) {
      const live = takeLiveWatchdogSession(path);
      if (live) {
        disposeWatchdogSession(live);
        return;
      }
    }
    if (!hasExtensionState(ctx, WATCHDOG_ENGINE_KEY)) return;
    const st = getExtensionState<WatchdogSessionState>(ctx, WATCHDOG_ENGINE_KEY, () => ({
      engine: null,
      restoreKeyRing: () => {},
      publishedFeed: null,
    }));
    disposeWatchdogSession(st);
  });

  eventBus.on("analytics_alert", (event) => {
    if (event.severity === "critical") {
      log.warn(`[watchdog] Critical analytics alert: ${event.message}`);
    } else if (event.severity === "warn") {
      log.info(`[watchdog] Analytics warning: ${event.message}`);
    }
  });

  // Turn progress feeds the stall detector

  pi.on(MESSAGE_END, async (event, ctx) => {
    const path = sessionPathOf(ctx);
    noteMessageProgress(path);
    engineFor(ctx)?.observeProgress(
      path,
      event.message?.role === "assistant" ? "assistant" : "other",
    );
    // A provider error message with no continuation is the terminal
    // transcript shape the stall classifier needs.
    const message = event.message;
    if (message?.role === "assistant" && message.stopReason === "error") {
      engineFor(ctx)?.observeTranscriptError(path);
    }
  });

  pi.on(TOOL_CALL, async (event, ctx) => {
    const path = sessionPathOf(ctx);
    noteToolCallProgress(path);
    engineFor(ctx)?.observeToolCall(path, {
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      argsPreview: argsPreviewOf(event.input),
    });
  });

  // Wire liveness: token-by-token assistant updates are the provider
  // heartbeat the stall classifier keys on (separate from tool-call silence).
  pi.on("message_update", (_event, ctx) => {
    const path = sessionPathOf(ctx);
    engineFor(ctx)?.observeStreamActivity(path, partialTextOf(_event.message));
  });

  // A tool result is progress, and it leaves the transcript's last event
  // awaiting a continuation — the shape a dead provider call strands.
  pi.on(TOOL_EXECUTION_END, (event, ctx) => {
    const path = sessionPathOf(ctx);
    engineFor(ctx)?.observeToolResult(path, event.toolCallId);
  });

  pi.on("agent_start", async (_event, ctx) => {
    const path = sessionPathOf(ctx);
    noteAgentStart(path);
    engineFor(ctx)?.observeTurnStart(path);
  });

  pi.on(AGENT_END, async (_event, ctx) => {
    const path = sessionPathOf(ctx);
    noteAgentEnd(path);
    engineFor(ctx)?.observeTurnComplete(path);
  });

  pi.registerCommand("watchdog-status", {
    description: "Show watchdog status",
    handler: async (_args, ctx) => {
      const path = sessionPathOf(ctx);
      const sessionState = getTrackedSession(path);
      const eng = engineFor(ctx);
      const parts = ["Watchdog:"];
      if (sessionState) {
        parts.push(
          `${formatTime(Date.now() - sessionState.startTime)} uptime`,
          `${formatTime(Date.now() - sessionState.lastProgressTime)} idle`,
          `${sessionState.messageCount} msgs`,
        );
      } else {
        parts.push("no active session");
      }
      if (eng) {
        const snap = eng.getSnapshot();
        parts.push(
          `engine ${snap.enabled ? "on" : "off"}`,
          `${snap.cadence} cadence`,
          `open: ${snap.openConditions.join(",") || "none"}`,
        );
        // Compact unclassified-failure line: provider + HTTP code + bounded
        // text, so the status command alone can root-cause an outage that
        // the classifier could not name.
        const unknown = snap.unknownFailures ?? [];
        if (unknown.length > 0) {
          const last = unknown[unknown.length - 1];
          parts.push(
            `unknown: ${unknown.length}`,
            `last: ${last.provider ?? "?"}${
              last.statusCode != null ? ` HTTP ${last.statusCode}` : ""
            }: ${last.text.slice(0, 80)}`,
          );
        }
      }
      ctx.ui?.notify?.(parts.join(" | "), "info");
    },
  });
}
