/**
 * Watchdog escalation delivery — the whisper channels (waking, quiet,
 * terminal-stop) and the optional one-line tg signal.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../lib/core/logger.js";
import { sendTrackedMessage } from "../../../lib/utils/injection-tracker.js";
import { getWatchdogTgSignalSender } from "../../../lib/state/global-state.js";

const log = createLogger("watchdog");

// Waking whisper: triggerTurn wakes an idle agent; bypassFloodCap because a
// watchdog escalation is correctness-critical (the agent may be stuck) —
// mirrors the timer-fire wake path. Source starts with "watchdog" so the
// universal envelope renders as [braid-whisper - watchdog].
export function wakeWhisper(pi: ExtensionAPI, text: string): void {
  try {
    sendTrackedMessage(
      pi,
      {
        customType: "watchdog-alert",
        content: [{ type: "text" as const, text }],
        display: true,
      },
      { triggerTurn: true },
      { type: "heartbeat", source: "watchdog/escalation" },
      { bypassFloodCap: true },
    );
  } catch (err) {
    log.warn(`[watchdog] wake whisper delivery failed: ${(err as Error).message}`);
  }
}

// Non-waking recovery whisper (tunnel-up), delivered on the next turn.
export function quietWhisper(pi: ExtensionAPI, text: string): void {
  try {
    sendTrackedMessage(
      pi,
      {
        customType: "watchdog-recovery",
        content: [{ type: "text" as const, text }],
        display: true,
      },
      { deliverAs: "nextTurn" },
      { type: "heartbeat", source: "watchdog/recovery" },
    );
  } catch (err) {
    log.warn(`[watchdog] recovery whisper delivery failed: ${(err as Error).message}`);
  }
}

// Non-waking terminal-stop emission: an alert, but it must not spend a
// provider call (that is the very thing the breaker suppresses). Mirrors
// quietWhisper's delivery shape; distinct customType so it is not read as a
// recovery notice.
export function terminalStopWhisper(pi: ExtensionAPI, text: string): void {
  try {
    sendTrackedMessage(
      pi,
      {
        customType: "watchdog-alert",
        content: [{ type: "text" as const, text }],
        display: true,
      },
      { deliverAs: "nextTurn" },
      { type: "heartbeat", source: "watchdog/terminal-stop" },
      { bypassFloodCap: true },
    );
  } catch (err) {
    log.warn(`[watchdog] terminal-stop whisper delivery failed: ${(err as Error).message}`);
  }
}

// Optional 1-line tg signal (telegram publishes the sender; absent = skip).
export function tgSignal(text: string): void {
  const sender = getWatchdogTgSignalSender();
  if (!sender) return;
  Promise.resolve(sender(text)).catch(() => {
    // optional — never fatal
  });
}
