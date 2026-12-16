/**
 * Watchdog session lifecycle — builds, starts and disposes the per-session
 * watchdog engine, its wake-delivery feed publication and its keyring probe
 * wrapper.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { statSync as fsStatSync } from "node:fs";
import { safeSessionManagerTyped } from "../../../lib/state/extension-state.js";
import { createLogger } from "../../../lib/core/logger.js";
import {
  getKeyRingFeedbackHandler,
  setKeyRingFeedbackHandler,
  subscribeWatchdogTunnel,
  getWatchdogTunnelStatus,
  getWatchdogTunnelHub,
  setWatchdogWakeDeliveryFeed,
  getWatchdogWakeDeliveryFeed,
  getWatchdogWakeDueProvider,
  type WatchdogWakeDeliveryFeed,
  type KeyRingFeedbackHandler,
} from "../../../lib/state/global-state.js";
import { createWatchdogEngine, type WatchdogConfig } from "./engine.js";
import { appendContextHeartbeatLine } from "../../../lib/telemetry/context-heartbeat.js";
import { getSessionHealth, isRouteLatchOpen } from "../../enforcement/session-health.js";
import { wakeWhisper, quietWhisper, terminalStopWhisper, tgSignal } from "./delivery.js";
import {
  sessionPathOf,
  rememberLiveWatchdogSession,
  type WatchdogSessionState,
} from "./session-state.js";

const log = createLogger("watchdog");

/** Marks our keyring wrapper so a reload never double-wraps a live session. */
const WATCHDOG_WRAP_FLAG = "__braidWatchdogWrapped";

/** Stop one session's engine and release what it published. Idempotent. */
export function disposeWatchdogSession(st: WatchdogSessionState): void {
  st.engine?.stop();
  st.restoreKeyRing();
  if (st.publishedFeed && getWatchdogWakeDeliveryFeed() === st.publishedFeed) {
    setWatchdogWakeDeliveryFeed(null);
  }
  log.info("[watchdog] engine disposed");
}

/** Build + start a per-session watchdog engine and its keyring probe. */
export function buildWatchdogSession(
  pi: ExtensionAPI,
  config: WatchdogConfig,
  ctx: ExtensionContext,
): WatchdogSessionState {
  const base: WatchdogSessionState = {
    engine: null,
    restoreKeyRing: () => {},
    publishedFeed: null,
  };
  try {
    const engine = createWatchdogEngine(config, {
      now: Date.now,
      schedule: (cb, ms) => {
        const id = setTimeout(cb, ms);
        // The monitor cadence is auxiliary: unref'd so an idle process can
        // exit even when shutdown never reaches stop() (print mode).
        if (typeof id.unref === "function") id.unref();
        return () => clearTimeout(id);
      },
      wakeWhisper: (text) => wakeWhisper(pi, text),
      quietWhisper: (text) => quietWhisper(pi, text),
      terminalStopWhisper: (text) => terminalStopWhisper(pi, text),
      tgSignal,
      subscribeTunnel: (fn) => subscribeWatchdogTunnel(fn),
      getTunnelStatus: () => ({
        status: getWatchdogTunnelStatus(),
        failures: getWatchdogTunnelHub().failures,
      }),
      // Hook 2: one cheap context-heartbeat line per detect pass so
      // idle processes stay covered on the wall-clock cadence. The engine
      // builds the scalar line; this wiring enriches it with the session
      // identity + size + health mode (the engine has no ctx). Sink
      // failures are non-fatal inside appendContextHeartbeatLine.
      telemetryEmit: (entry) => {
        try {
          const sm = safeSessionManagerTyped(ctx);
          const sessionFile = sm?.getSessionFile?.();
          let sessionFileSizeBytes: number | null = null;
          if (sessionFile) {
            const st = fsStatSync(sessionFile, { throwIfNoEntry: false });
            if (st) sessionFileSizeBytes = st.size;
          }
          const sessionId =
            (
              sm as unknown as { getSessionId?: () => string | undefined } | undefined
            )?.getSessionId?.() ?? "?";
          appendContextHeartbeatLine({
            ...entry,
            sessionId,
            sessionFileSizeBytes,
            healthMode: getSessionHealth(ctx).mode,
          });
        } catch {
          // telemetry never fatal
        }
      },
      // Bounded stall ladder: the resume marker goes to the session's own
      // durable seat (appendEntry → session file, replayed by a resume)
      // before any abort; the abort reuses the compaction cancel path. A
      // missing seat degrades to the engine's unready hand-back, never
      // kill-and-forget.
      persistResumeMarker: (_key, marker) => {
        try {
          pi.appendEntry("watchdog-stall-marker", {
            ...marker,
            pendingMessages: ctx.hasPendingMessages(),
          });
          return true;
        } catch (err) {
          log.warn(`[watchdog] resume marker persist failed: ${(err as Error).message}`);
          return false;
        }
      },
      abortTurn: () => {
        try {
          ctx.abort();
        } catch (err) {
          // The runner context asserts liveness before dispatching abort; a
          // watchdog firing into a dying session must never crash the process.
          log.warn(`[watchdog] stall abort failed: ${(err as Error).message}`);
        }
      },
      isWakeDue: () => {
        try {
          return getWatchdogWakeDueProvider()?.() === true;
        } catch {
          return false;
        }
      },
      // Route-failure latch: the engine asks the health layer, once per
      // escalation, whether a self-started turn would park. While it is
      // open the bark rides the quiet channel and the tg line below still
      // fires (see fireEscalation). Read-only, fail-open: a broken reader
      // must never silence an escalation.
      isTurnStartBlocked: () => {
        try {
          return isRouteLatchOpen(ctx);
        } catch {
          return false;
        }
      },
      log: (level, message, ...rest) => {
        switch (level) {
          case "debug":
            log.debug(message, rest[0]);
            break;
          case "info":
            log.info(message, rest[0]);
            break;
          case "warn":
            log.warn(message, rest[0]);
            break;
          default:
            log.error(message, rest[0]);
        }
      },
    });
    engine.start();
    base.engine = engine;

    // Wake-delivery feed (scheduling/timer → this engine): the retry queue
    // detects dead wake delivery; this engine owns the episode latch and
    // the escalation path. Published so timer/index.ts can forward facts
    // without importing this module (sibling-extension layering).
    const feed: WatchdogWakeDeliveryFeed = {
      recordWakeOutcomeTimeout: engine.recordWakeOutcomeTimeout,
      recordWakeUndelivered: engine.recordWakeUndelivered,
      recordWakeDelivered: engine.recordWakeDelivered,
    };
    setWatchdogWakeDeliveryFeed(feed);
    base.publishedFeed = feed;

    // Keyring probe: wrap the published handler so ring
    // rotation keeps working while the watchdog counts quota/403/rotation
    // failures and successes. Guard against double-wrapping on reload.
    const original = getKeyRingFeedbackHandler();
    if (original && !(original as unknown as Record<string, unknown>)[WATCHDOG_WRAP_FLAG]) {
      // Core asks the slot's occupant `routeUsable` by structural lookup
      // (llm-call.ts isModelRouteUsable) and fails OPEN when the method is
      // absent, so a wrapper carrying only the two report methods makes
      // every route answer "usable" for as long as it holds the slot: the
      // auxiliary skip is dead and a spent ring still gets the request.
      const forwardRouteUsable = (
        original as unknown as {
          routeUsable?: (modelId: string, providerId: string | undefined) => boolean;
        }
      ).routeUsable;
      const wrapped = {
        [WATCHDOG_WRAP_FLAG]: true,
        // Bound to the handler it came from: core calls it with `this` set to
        // the wrapper, which is not the object the query was written for.
        routeUsable: forwardRouteUsable?.bind(original),
        reportFailure: (modelId: string, providerId: string | undefined, errText: string) => {
          try {
            engine.recordLlmFailure(String(errText ?? ""), {
              provider: providerId,
              model: modelId,
            });
          } catch {
            // the counter must never break key-ring rotation
          }
          original.reportFailure(modelId, providerId, errText);
        },
        reportSuccess: (modelId: string, providerId: string | undefined) => {
          try {
            engine.recordLlmSuccess();
          } catch {
            // The counter must never break key-ring success reporting
            // (mirror of the reportFailure guard above).
          }
          original.reportSuccess(modelId, providerId);
        },
      };
      setKeyRingFeedbackHandler(wrapped as unknown as KeyRingFeedbackHandler);
      base.restoreKeyRing = () => {
        // Restore only our own wrapper (a provider reload may have
        // published a fresh handler mid-session — leave it alone).
        if (getKeyRingFeedbackHandler() === (wrapped as unknown)) {
          setKeyRingFeedbackHandler(original);
        }
      };
    }
  } catch (err) {
    // The engine must never take the extension down.
    log.error(`[watchdog] engine setup failed: ${(err as Error).message}`);
  }
  rememberLiveWatchdogSession(sessionPathOf(ctx), base);
  return base;
}
