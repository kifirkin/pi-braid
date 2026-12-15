/**
 * Injection Tracker send funnel - `sendTrackedMessage` is the single
 * chokepoint for every agent-bound message: envelope, flood cap, reprime
 * suppression, tracking, advisory registration, delivery-class translation,
 * and the deferred wake path.
 *
 * All module-level state lives in `injection-tracker-state.ts`.
 */

import { createLogger } from "../core/logger.js";
import { tryWhisper, type WhisperPriority } from "../enforcement/turn-dedup.js";
import { BRAID_ID, BRAID_INJECTED, BRAID_SOURCE } from "../constants/injection-details.js";
import { areCognitiveNudgesDisabled } from "../config/braid-settings.js";
import { applyWhisperEnvelope } from "./whisper-format.js";
import { gateTriggerTurnOptions, isAgentBusy } from "./wake-gate.js";
import { nextId } from "./id.js";
import { extractText, trackInjection } from "./injection-tracker-track.js";
import {
  MAX_REENTRY_DEPTH,
  REPRIME_COOLDOWN_MS,
  advisoryNow,
  enterSend,
  exitSend,
  getSendDepth,
  markReprimeEmitted,
  registerUnresolvedAdvisory,
  reprimeBodyKey,
  withinReprimeCooldown,
  type Injection,
} from "./injection-tracker-state.js";

const log = createLogger("injection-tracker");

/**
 * Wrapper around pi.sendMessage that also tracks the injection.
 * Use this instead of pi.sendMessage for all extension-injected messages.
 */
/**
 * Map a source to a priority tier for the per-turn whisper cap.
 * Default: "low" (most whispers are advisory).
 *
 * Critical: auto-recovery, agent loops,
 *           timer/fire (user-scheduled and compaction-resume wake-ups).
 *           Bypasses WHISPER_CAPS.high - only subject to PER_SOURCE_CAP.
 *           A user-set timer is time-critical by definition: if 3 other
 *           high-priority whispers have already fired in the turn, the
 *           timer whisper must still reach the agent, otherwise the user
 *           perceives "timer didn't fire." See test-timer-fire-suppression.
 * High:     enforcement-critical, compaction-retry exhausted, threshold-exhausted
 * Medium:   context-80%+, analytics, navigation
 * Low:      hints, suggestions, drift, dreamer, etc.
 */
function priorityFromSource(source: string, options?: { triggerTurn?: boolean }): WhisperPriority {
  if (/auto-recovery|turn-outcome\/loop|timer\/fire/.test(source)) {
    return "critical";
  }
  if (
    /enforcement\/whisper|exhausted|compaction-retry|context-manager\/rotation/.test(source) ||
    options?.triggerTurn === true
  ) {
    return "high";
  }
  if (/analytics|navigation|context-full|register-session-start/.test(source)) {
    return "medium";
  }
  return "low";
}

/**
 * Translate the funnel's delivery class into pi-core's `sendCustomMessage`
 * option shape (see the DELIVERY CONTRACT above `sendTrackedMessage`).
 *
 * - `deliverAs: "nextTurn"` is returned unchanged (branch 1).
 * - `triggerTurn: true` is returned unchanged (branch 2 while streaming,
 *   branch 3 when idle).
 * - `delivery: "live"` resolves to `{ deliverAs }` with triggerTurn OMITTED:
 *   branch 2 requires `triggerTurn !== false` while streaming, and omission
 *   never starts a run when idle.
 * - `delivery: "park"` resolves to `{ deliverAs, triggerTurn: false }`:
 *   branch 4 while streaming, branch 5 when idle.
 * - no class: returned unchanged.
 */
function resolveDeliveryOptions(options?: {
  triggerTurn?: boolean;
  deliverAs?: string;
  delivery?: "live" | "park";
}): { triggerTurn?: boolean; deliverAs?: string } | undefined {
  if (!options) return options;
  if (options.deliverAs === "nextTurn") return options;
  if (options.triggerTurn === true) return options;
  if (options.delivery === "live") return { deliverAs: options.deliverAs ?? "steer" };
  if (options.delivery === "park") {
    return { deliverAs: options.deliverAs ?? "steer", triggerTurn: false };
  }
  return options;
}

/**
 * Deliver one agent-bound message and report whether it was ACCEPTED for
 * delivery, so a counter that claims a message was sent can be held to
 * what actually left this function.
 *
 * DELIVERY CONTRACT (pi-core 1.0.2 `AgentSession.sendCustomMessage`, branch
 * order at dist/core/agent-session.js:1756-1782):
 *   1. deliverAs === "nextTurn"              -> queued for the next user prompt
 *   2. isStreaming && triggerTurn !== false  -> agent.steer() (agent.followUp()
 *                                               for deliverAs "followUp") - the
 *                                               only branch that reaches a live run
 *   3. triggerTurn (truthy)                  -> starts a run (_runAgentPrompt)
 *   4. isStreaming                           -> parked to the end-of-turn flush
 *                                               (_pendingCustomMessages)
 *   5. otherwise                             -> appended to the session now
 * `delivery` names the intent for the streaming case; this funnel is the one
 * place that translates it into pi-core's option shape:
 *   - "live": steer into the running loop (branch 2). The resolved shape OMITS
 *     triggerTurn - pi 0.84.2 made `triggerTurn: false` park (branch 4,
 *     PR #8022), so `{ deliverAs: "steer", triggerTurn: false }` no longer
 *     steers. When idle a live send is appended (branch 5): it never starts a
 *     run by itself.
 *   - "park": record for the end-of-turn flush while a run is active (branch 4),
 *     resolved as `{ deliverAs, triggerTurn: false }`. When idle: appended.
 *   - triggerTurn: true keeps its wake meaning whatever `delivery` says
 *     (branch 3 when idle, branch 2 while streaming).
 *   - deliverAs: "nextTurn" is passed through unchanged (branch 1).
 * A send with no class passes through unchanged (the pre-class call shape).
 *
 * RETURN CONTRACT: `true` when the message was handed to `pi.sendMessage`
 * (now, or scheduled on the deferred macrotask when `triggerTurn` defers),
 * `false` when a suppression path dropped it outright: cognitive nudges
 * disabled, the per-turn/per-source flood cap, or the cross-call reprime
 * cooldown. Callers that count what they sent MUST branch on this value;
 * callers that treat whispers as best-effort may ignore it.
 *
 * `true` is not a guarantee that the model reads it: for a `triggerTurn`
 * wake with a `wakeDefer` hook the send can still be withdrawn or parked by
 * the CALLER's own liveness answer inside the deferred macrotask (that
 * caller already owns redelivery, so it does not need this signal). Every
 * non-deferred message reaches pi-core's session stream: a live send steers
 * the running loop, a park send is appended immediately when idle and parked
 * for the end-of-turn flush when a run is active - a suppression upstream of
 * `pi.sendMessage` is the only way a whisper reaches no stream at all.
 */
export function sendTrackedMessage(
  pi: any,
  params: {
    customType?: string;
    content: { type: string; text?: string }[];
    display?: boolean;
    details?: unknown;
  },
  options?: { triggerTurn?: boolean; deliverAs?: string; delivery?: "live" | "park" },
  injectionMeta: {
    type: Injection["type"];
    source: string;
    steer?: boolean;
    /**
     * Mark this send as an advisory of the given kind. The funnel then
     * registers it in the unresolved-advisory registry, tags the delivered
     * message's details with its correlation id (`BRAID_ID`), and the append
     * events (`message_start`/`message_end`) retire it. Only accepted sends
     * register: every suppression path above returns before the
     * registration. Advisory kinds are owned by their emitters; this module
     * never learns what any kind means.
     */
    advisory?: string;
  } = { type: "other", source: "unknown" },
  /**
   * `bypassFloodCap: true` skips the per-source / per-priority flood
   * protection in `turn-dedup.tryWhisper`. Use this ONLY for
   * user/agent-contracted events where dropping the message is a
   * correctness bug: timer fires (user scheduled, post-compaction
   * resume), session-shutdown warnings, hard errors. The cap still
   * applies to other system whispers (enforcement, dreamer, heartbeats).
   */
  bypass: { bypassFloodCap?: boolean } = {},
  /**
   * Busy-deferral for triggerTurn wakes. When set and the deferred
   * macrotask finds the session busy at send time (isAgentBusy():
   * ctx.signal undefined while ctx.isIdle() is false — a compaction or
   * pre-flight window where pi-core's sendCustomMessage would route the raw
   * triggerTurn into _runAgentPrompt and start a competing agent run),
   * onBusy() runs INSTEAD of the send and the caller owns redelivery (the
   * timer's wake-retry queue). Wakes without this hook send unchanged — the
   * run-region gate below stays their catch-all rewrite.
   *
   * isWithdrawn() is the caller's own liveness answer for that same moment:
   * this send is no longer wanted (the timer's cancel retired the wake), so
   * it must neither go out nor be re-parked. Asked BEFORE the busy check —
   * withdrawal is terminal and monotone, busyness is a transient hold, and
   * re-parking a withdrawn send would resurrect the delivery state its
   * retirer already dropped. Omitted, the busy check is the only gate,
   * exactly as before.
   */
  wakeDefer?: { onBusy: () => void; isWithdrawn?: () => boolean },
): boolean {
  // braid.suppressNudges is the universal
  // off-switch. Apply it here so every sendTrackedMessage call site
  // (20+ callers across enforcement, dreamer, memory, timer, drift,
  // hints, etc.) automatically respects the setting without each
  // site needing its own check. This was previously checked in only
  // 4 sites (sendEnforcementWhisper + 3 analytics/index.ts sites),
  // so setting braid.suppressNudges=true still delivered ~70% of
  // agent-facing whispers. Now the check is centralized at the
  // single entry point.
  if (areCognitiveNudgesDisabled()) {
    log.debug(
      `[injection-tracker] Tracked message suppressed via braid.suppressNudges=true ` +
        `(source: ${injectionMeta.source})`,
    );
    return false;
  }

  // Apply the universal whisper envelope so the agent
  // can distinguish system-injected messages from human user input. Done
  // before the flood cap so the tracked (and potentially suppressed)
  // content reflects what would have been delivered. See
  // `lib/utils/whisper-format.ts` for the rationale and migration story.
  applyWhisperEnvelope(params.content, injectionMeta.source);

  // Per-turn whisper cap (flood protection). Critical paths always pass;
  // other priorities are capped per WHISPER_CAPS in turn-dedup.ts.
  // We track the suppressed whisper in the injection log so users can see
  // it was filtered (not silently lost).
  // bypassFloodCap:true skips the cap entirely - reserved for
  // user/agent-contracted events (see JSDoc).
  if (!bypass.bypassFloodCap) {
    const priority = priorityFromSource(injectionMeta.source, options);
    if (!tryWhisper(priority, injectionMeta.source)) {
      trackInjection({
        type: injectionMeta.type,
        source: injectionMeta.source,
        content: extractText(params.content),
        display: false,
        steer: false,
        turn: 0,
      });
      log.debug(`[flood-cap] ${priority} whisper from ${injectionMeta.source} suppressed`);
      return false;
    }
  }

  const text = extractText(params.content);

  // Cross-call exact-repeat de-bloat. The per-turn flood cap above only caps
  // whispers WITHIN a turn, so a body that re-fires after its per-turn window
  // closed was re-injected turn after turn — 41% of whisper deliveries (3,129
  // of 7,690) measured as exact-repeat bodies in the same session. Same
  // digit-normalized body inside REPRIME_COOLDOWN_MS is suppressed (tracked
  // display:false so it is visible as filtered, matching the flood-cap path).
  // triggerTurn:true wakes always pass — a dropped wake is a correctness bug.
  // First occurrence and genuinely different bodies always pass. See
  // docs/ tool-whisper-benchmark.md .1 and the MARS dedup lesson
  // for the digit-collapse key.
  const reprimeKey = reprimeBodyKey(text);
  const suppressReprime = options?.triggerTurn !== true && withinReprimeCooldown(reprimeKey);
  if (suppressReprime) {
    trackInjection({
      type: injectionMeta.type,
      source: injectionMeta.source,
      content: text,
      display: false,
      steer: false,
      turn: 0,
    });
    log.debug(
      `[reprime] exact-repeat body suppressed (source ${injectionMeta.source}, within ${REPRIME_COOLDOWN_MS}ms window)`,
    );
    return false;
  }
  markReprimeEmitted(reprimeKey);

  trackInjection({
    type: injectionMeta.type,
    source: injectionMeta.source,
    content: text,
    display: params.display ?? true,
    steer: injectionMeta.steer ?? false,
    turn: 0,
  });

  // Tag message metadata so compaction can identify injected messages
  // and exclude them from LLM summarization (prevents nudge conflate).
  // An advisory also carries its registry correlation id here: the append
  // events repeat the same `details` object, which is how the registry
  // entry retires (see the registry block above).
  const advisory = injectionMeta.advisory;
  const advisoryId = advisory === undefined ? undefined : nextId("adv");
  if (injectionMeta.type !== "other" || advisoryId !== undefined) {
    const existingDetails =
      typeof params.details === "object" && params.details !== null
        ? (params.details as Record<string, unknown>)
        : {};
    if (injectionMeta.type !== "other") {
      existingDetails[BRAID_INJECTED] = true;
      existingDetails[BRAID_SOURCE] = injectionMeta.source;
    }
    if (advisoryId !== undefined) existingDetails[BRAID_ID] = advisoryId;
    params.details = existingDetails;
  }
  if (advisoryId !== undefined && advisory !== undefined) {
    registerUnresolvedAdvisory({ id: advisoryId, advisory, emittedAt: advisoryNow() });
  }

  // Translate the declared delivery class into pi-core's option shape once.
  // The run-region gate below only ever rewrites triggerTurn wakes, at send
  // time; the class translation itself is static.
  const resolvedOptions = resolveDeliveryOptions(options);

  // This is the nuclear fix for the recurring post-compaction stack overflow.
  // When triggerTurn:true is set, pi.sendMessage calls sendCustomMessage →
  // _runAgentPrompt → agent loop synchronously (the async function preamble
  // before the first await sets up the chain). If the agent loop fires events
  // whose handlers call sendTrackedMessage with triggerTurn:true, the chain
  // becomes recursive and overflows the V8 stack — even with the
  // MAX_REENTRY_DEPTH guard below, because the guard only catches the SECOND
  // re-entrant call, not the first synchronous chain from the agent loop.
  //
  // setTimeout(0) creates a real macrotask boundary: the call stack fully
  // unwinds before _runAgentPrompt starts. This prevents ALL synchronous
  // re-entry, regardless of the call depth or event chain complexity.
  //
  // For non-triggerTurn messages (steer, followUp, silent push), the
  // synchronous path is preserved — they don't enter the agent loop and
  // can't cause stack overflow.
  const shouldDefer = options?.triggerTurn === true;
  if (shouldDefer || getSendDepth() >= MAX_REENTRY_DEPTH) {
    if (!shouldDefer) {
      log.warn(
        `sendTrackedMessage re-entry depth ${getSendDepth()}/${MAX_REENTRY_DEPTH} - deferring to setTimeout(0)`,
      );
    }
    // Mark depth as busy before deferring so the agent loop that starts from
    // the deferred pi.sendMessage inherits the depth guard. Without this,
    // non-triggerTurn sendTrackedMessage calls from tool_result handlers
    // during that agent turn would re-enter synchronously.
    enterSend();
    setTimeout(() => {
      try {
        // Withdrawal check at SEND time, before the busy check: the caller
        // may have retired this wake in the window between the deferral and
        // this macrotask (timer cancel -> retireTimer). A withdrawn send
        // must not go out, and must not be re-parked either — onBusy()
        // exists to hold a LIVE wake for later, and handing it a withdrawn
        // one re-arms delivery state (a retry ladder, a parked fire) for an
        // id the canceller already dropped, which only a downstream guard
        // would then have to suppress a second time.
        if (options?.triggerTurn === true && wakeDefer?.isWithdrawn?.() === true) {
          log.debug(
            `[injection-tracker] deferred send withdrawn by its caller (source: ${injectionMeta.source})`,
          );
          return;
        }
        // State-based busy check at SEND time: the deferred macrotask may
        // land in a window the region flag does not cover — a compaction
        // that outlived the gate's fail-safe (region auto-cleared), or any
        // busy slice between events. A positively-determined busy state
        // with a re-queue hook holds the wake instead of sending it into a
        // session whose next raw triggerTurn send would start a competing
        // agent run and hit pi-core's activeRun guard. The run-region gate
        // below remains the catch-all rewrite for wakes without a hook.
        if (options?.triggerTurn === true && wakeDefer && isAgentBusy()) {
          wakeDefer.onBusy();
          return;
        }
        // Gate triggerTurn on the run-region state at send time: the
        // deferred macrotask may land in a session prompt() pre-flight,
        // where pi-core's isStreaming flag is false but a run is imminent.
        // When gated, the wake becomes a live steer (steer into the streaming
        // run / append to the session in the pre-flight) instead of a raw
        // agent.prompt re-entry that would hit pi-core's activeRun guard.
        pi.sendMessage(params, gateTriggerTurnOptions(resolvedOptions));
      } finally {
        exitSend();
      }
    }, 0);
    return true;
  }

  enterSend();
  try {
    // Defense in depth: apply the gate on the synchronous path too (it only
    // rewrites when a run region is active; otherwise it is a no-op).
    pi.sendMessage(params, gateTriggerTurnOptions(resolvedOptions));
  } finally {
    exitSend();
  }
  return true;
}
