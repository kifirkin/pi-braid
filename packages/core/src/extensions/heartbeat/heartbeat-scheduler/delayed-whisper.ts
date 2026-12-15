/**
 * Heartbeat Scheduler - delayed whisper buffer and SOP formatting.
 *
 * Owns the per-session whisper buffer that drains at the next
 * before_agent_start (module-level state, cleaned on session_shutdown) and the
 * tracked-channel send helpers for heartbeat whispers and SOP coach messages.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../lib/core/logger.js";
import { sendTrackedMessage } from "../../../lib/utils/injection-tracker.js";
import { BRAID_INJECTED, BRAID_SOURCE } from "../../../lib/constants/injection-details.js";
import { pushBounded } from "../../../lib/utils/bounded.js";
import type { Episode } from "../../../lib/types/episode-types.js";
import { nowOrOverride } from "../../../lib/utils/local-time.js";
import {
  buildSelfStateLine,
  renderDelayedDelivery,
  type WhisperBufferEntry,
  type WhisperFamily,
} from "./whisper-batcher.js";
import type { SelfStateSample } from "../../../lib/telemetry/context-heartbeat.js";

const log = createLogger("heartbeat");

// Delayed Whisper Buffer
// Per-session buffer for heartbeat whispers. Instead of delivering whispers
// immediately (which puts them between turns, creating conversational adjacency
// confusion), we buffer them here and flush on the next before_agent_start.
// This way the agent sees whispers as part of the turn context, not as
// standalone messages that could be confused with user input.
//
// Keyed by sessionId (from getSessionIdSafe). Cleaned up on session_shutdown.
interface DelayedWhisperEntry extends WhisperBufferEntry {
  source: string;
}
const _heartbeatWhisperBuffer = new Map<string, DelayedWhisperEntry[]>();

/**
 * Buffer one whisper for the next delivery. Exported because it and
 * flushDelayedWhispers are the delivery boundary a fixture must drive to
 * assert on the text that ships (the same pair before_agent_start calls).
 */
export function bufferHeartbeatWhisper(
  sessionId: string,
  message: string,
  priority: string,
  source: string,
  family?: WhisperFamily,
): void {
  let buffer = _heartbeatWhisperBuffer.get(sessionId);
  if (!buffer) {
    buffer = [];
    _heartbeatWhisperBuffer.set(sessionId, buffer);
  }
  // The buffer normally drains on the next before_agent_start, but
  // ticks can pile up while the session is idle (no before_agent_start to
  // flush). Cap at 100 entries per session, drop-oldest — stale heartbeat
  // messages past 100 are noise by definition.
  pushBounded(buffer, { message, priority, source, family }, 100);
}

/** Drop a session's buffered whispers (session_shutdown cleanup). */
export function clearDelayedWhispers(sessionId: string): void {
  _heartbeatWhisperBuffer.delete(sessionId);
}

/**
 * Drain the delayed buffer as one delivery per priority tier.
 *
 * The sample is taken here, at delivery, and is the only source of the
 * numbers and of the tier the context family is re-labelled with: a family
 * rendered from an older reading is what printed a label beside numbers it
 * never measured.
 */
export function flushDelayedWhispers(
  sessionId: string,
  pi: ExtensionAPI,
  sample?: SelfStateSample,
): void {
  const buffer = _heartbeatWhisperBuffer.get(sessionId);
  if (!buffer || buffer.length === 0) return;
  const batch = buffer.splice(0);

  const deliveries = renderDelayedDelivery(batch, {
    at: nowOrOverride(),
    contextPercent: sample?.contextPercent ?? null,
    selfState: buildSelfStateLine(sample),
  });

  for (const text of deliveries) {
    try {
      sendTrackedMessage(
        pi,
        {
          customType: "heartbeat",
          content: [{ type: "text" as const, text }],
          display: true,
          details: { [BRAID_INJECTED]: true, [BRAID_SOURCE]: "heartbeat/delayed" },
        },
        { delivery: "park", deliverAs: "steer" },
        { type: "heartbeat", source: "heartbeat/delayed" },
      );
    } catch (err) {
      log.warn(`[heartbeat] delayed whisper flush failed: ${err}`);
    }
  }
}

// SOP Formatting

/** Format SOP (3-tier hierarchy) for whispering to agent */
export function formatSOPForWhisper(episode: Episode): string {
  const parts: string[] = [];

  if (episode.strategicSOP) {
    parts.push(`**Strategy**: ${episode.strategicSOP}`);
  }

  if (episode.functionalSOP && episode.functionalSOP.length > 0) {
    const steps = episode.functionalSOP.map((step, i) => `${i + 1}. ${step}`).join("\n");
    parts.push(`**Key Steps**:\n${steps}`);
  }

  if (episode.atomicSOP && episode.atomicSOP.length > 0) {
    parts.push(`**Tools**: ${episode.atomicSOP.join(" -> ")}`);
  }

  return parts.length > 0 ? parts.join("\n\n") : `SOP for: ${episode.task.slice(0, 100)}`;
}

/**
 * Deliver the SOP coach whisper through the tracked channel.
 *
 * `ctx.whisper` is a type-only augmentation with no runtime implementation —
 * a whisper sent there silently never fires, and would bypass the per-source
 * flood cap, injection tracking, and the universal
 * `[braid-whisper - heartbeat]` envelope. `sendTrackedMessage` (the trunk)
 * is the delivery path; see `lib/utils/whisper-format.ts`.
 */
export function sendSopCoachWhisper(pi: ExtensionAPI, message: string): void {
  sendTrackedMessage(
    pi,
    {
      customType: "heartbeat",
      content: [{ type: "text" as const, text: message }],
      display: true,
    },
    { delivery: "park", deliverAs: "steer" },
    { type: "context", source: "heartbeat/sop-coach" },
  );
}
