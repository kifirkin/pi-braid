/**
 * The inbound poller itself: long-poll loop, retry buffer, pause gate, and
 * the tunnel/offset bookkeeping wired around them.
 */

import { warnUnderivableRoot } from "../state-paths.js";
import {
  getMe,
  getUpdates,
  sendMessage,
  type TelegramCallbackQuery,
} from "../telegram-client.js";
import { classifyUpdate, isAllowed } from "./acceptance.js";
import { extractIncomingMessage } from "./extract-incoming-message.js";
import { createRetryQueue } from "./retry-queue.js";
import { defaultStateFile, loadState, saveState } from "./state.js";
import { createThrottledLogger } from "./throttled-logger.js";
import { createTunnelLiveness } from "./tunnel-liveness.js";
import {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_POLL_TIMEOUT_SECONDS,
  DEFAULT_TUNNEL_FAILURE_THRESHOLD,
  type InboundPollerOptions,
  type IncomingMediaContext,
  type PollOnceResult,
  type PollerState,
} from "./types.js";

/**
 * Ack text for the once-per-paused-period reply: the owner is told the agent
 * is paused and that a ▶️ Resume tap on the control keyboard resumes. Kept
 * short so it reads as a toast-style ack («⏸ пауза»), not a control panel.
 */
export const PAUSED_INBOUND_ACK_TEXT =
  "«⏸ пауза» — агент на паузе. Нажми ▶️ Resume на клавиатуре, чтобы возобновить.";

// Poller

export interface InboundPoller {
  start(): void;
  stop(): void;
  isRunning(): boolean;
  /** Resolves once the persisted offset has been loaded into state. */
  waitReady(): Promise<void>;
  /** Perform one poll cycle (test seam; also used internally by the loop). */
  pollOnce(): Promise<PollOnceResult>;
  getState(): PollerState;
  /**
   * Current tunnel liveness: "up" / "down" once the first poll has run
   * (consecutive-failure counter), "unknown" before any poll attempt.
   */
  getTunnelStatus(): { status: "up" | "down" | "unknown"; failures: number };
}

export function createInboundPoller(
  options: InboundPollerOptions,
): InboundPoller {
  const {
    token,
    allowedUsers,
    fetchFn = globalThis.fetch,
    mediaDir,
    intervalMs = DEFAULT_POLL_INTERVAL_MS,
    bootstrap = true,
    onOwnerMessage,
    onCallbackQuery,
    getPauseState = async () => ({ paused: false, updatedAt: 0 }),
    pauseAckText = PAUSED_INBOUND_ACK_TEXT,
    onError,
    log = () => {},
  } = options;
  const resolvedStateFile = options.stateFile ?? defaultStateFile();
  if (resolvedStateFile === null) {
    warnUnderivableRoot("inbound poller refused");
    throw new Error(
      "braid telegram state file is underivable (BRAID_HOME unset and no absolute home); refusing to start the inbound poller without offset persistence",
    );
  }
  const stateFile: string = resolvedStateFile;

  const allowList: Array<number | string> = [...allowedUsers];
  // Media-extraction context: token + fetch + media dir + stt config threaded
  // to extractIncomingMessage so accepted photo/voice messages download,
  // save, and (voice) transcribe.
  const mediaCtx: IncomingMediaContext = {
    token,
    fetchFn,
    mediaDir,
    stt: options.stt,
  };
  // One throttler for the repeating getUpdates-failure source:
  // first failure logs at warn with full detail, then consecutive identical
  // failures are COMPLETELY SILENT for ERROR_THROTTLE_MS (zero per-cycle
  // output), re-loud once per window; a successful poll resets it and can emit
  // one recovery info line (see pollCycle).
  const getUpdatesFailure = createThrottledLogger(log);
  const tunnel = createTunnelLiveness({
    threshold:
      options.tunnelFailureThreshold ?? DEFAULT_TUNNEL_FAILURE_THRESHOLD,
    onTunnelStatusChange: options.onTunnelStatusChange,
  });
  const retryQueue = createRetryQueue({
    maxRetries: options.maxRetries ?? 5,
    log,
    mediaCtx,
    onOwnerMessage,
    onCallbackQuery,
    getPauseState,
    onError,
  });
  let state: PollerState = { offset: 0 };
  const bootstrapped: number[] = [];
  // Pause gate: `pauseAckUpdatedAt` records the
  // updatedAt of the paused period the last «⏸ пауза» ack was sent for (0 =
  // never). A paused message is acked exactly once per paused period — the
  // flag's updatedAt changes on every resume/re-pause transition, so the next
  // paused period re-acks while messages inside the same period are held
  // silently (no reply-storm). Not persisted: a poller restart just re-acks
  // once (a fresh session), which is the desired behavior.
  let pauseAckUpdatedAt = 0;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Load the persisted offset eagerly so the first poll (and any direct
  // pollOnce call) deterministically starts from the saved offset.
  const readyPromise: Promise<void> = loadState(stateFile).then((loaded) => {
    state = loaded;
  });

  async function pollCycle(): Promise<PollOnceResult> {
    await readyPromise;
    // 1. Retry previously failed accepted messages from the local buffer first.
    const { retried } = await retryQueue.drain();

    // 2. Long-poll the next batch.
    const res = await getUpdates(
      token,
      state.offset,
      DEFAULT_POLL_TIMEOUT_SECONDS,
      {
        fetch: fetchFn,
      },
    );
    if (!res.ok) {
      // Loud on the first occurrence (and at most once per throttle window),
      // utter SILENCE on consecutive repeats — no debug, no counter, so
      // the TUI never sees a per-cycle line while the error is sustained.
      const loud = getUpdatesFailure.occurrence(
        "warn",
        `getUpdates failed (offset ${state.offset}): ${res.error ?? "unknown"}`,
      );
      // Gate the consumer error sink on the loud occurrence too, so the
      // index.ts `inbound poll error: ...` warn does not fire every cycle.
      if (loud) {
        onError?.(
          new Error(res.error ?? `getUpdates failed (offset ${state.offset})`),
        );
      }
      // Watchdog tunnel counter — getMe-based liveness (standing backlog
      // Real fix after the gate-widening mitigation).
      // A getUpdates failure is a TUNNEL failure only when the Telegram API
      // itself is unreachable or rejects the token. A "Conflict: terminated
      // by other getUpdates request" comes from a SECOND getUpdates consumer
      // holding the singleton long-poll slot (sibling process poller, agentic
      // inbox) — which PROVES the API is up and the tunnel is healthy; the
      // old behavior counted it as a tunnel failure and barked
      // tunnel-down at healthy pollers. getMe never takes the getUpdates
      // slot, so it is the honest liveness probe: getMe ok → the failure is
      // a conflict/transient getUpdates issue, not an outage (reset the
      // counter, recover an open down state); getMe failed too → genuine
      // outage, counting proceeds below.
      const liveness = await getMe(token, { fetch: fetchFn });
      if (liveness.ok) {
        tunnel.markUp();
        return {
          ok: false,
          error: res.error,
          fetched: 0,
          accepted: 0,
          rejected: 0,
          paused: 0,
          callbacks: 0,
          callbackRejected: 0,
          requeued: 0,
          retried,
          bootstrapped: [],
          offset: state.offset,
        };
      }
      tunnel.recordFailure(res.error);
      return {
        ok: false,
        error: res.error,
        fetched: 0,
        accepted: 0,
        rejected: 0,
        paused: 0,
        callbacks: 0,
        callbackRejected: 0,
        requeued: 0,
        retried,
        bootstrapped: [],
        offset: state.offset,
      };
    }

    // Sustained getUpdates error just cleared: emit ONE info recovery line,
    // then reset the throttler so a later burst starts loud again.
    const errored = getUpdatesFailure.streak();
    if (errored > 0) {
      log(
        "info",
        `telegram getUpdates recovered after ${errored} error${errored === 1 ? "" : "s"}`,
      );
      getUpdatesFailure.reset();
    }

    // Watchdog tunnel recovery: a tunnel that was DOWN emits exactly one
    // "up" recovery event on its first successful poll; the counter resets
    // so the next outage starts counting from zero. While healthy, the
    // counter stays reset silently (no per-cycle output).
    tunnel.markUp();

    let accepted = 0;
    let rejected = 0;
    let paused = 0;
    let callbacks = 0;
    let callbackRejected = 0;
    let requeued = 0;
    let maxBatchId = -1;
    const newlyBootstrapped: number[] = [];

    for (const update of res.updates) {
      maxBatchId = Math.max(maxBatchId, update.update_id);

      // Callback_query updates (inline-keyboard taps) are routed
      // to onCallbackQuery — NEVER to onOwnerMessage (they must not trigger a
      // turn). Only allow-listed senders may control; foreign taps are dropped
      // (offset still advances, confirm-on-read). No handler → dropped.
      if (update.callback_query) {
        const cq = update.callback_query as TelegramCallbackQuery;
        const from = cq?.from;
        if (onCallbackQuery && from && isAllowed(from, allowList)) {
          try {
            await onCallbackQuery(update);
            callbacks++;
          } catch (error) {
            requeued++;
            retryQueue.enqueue("callback", update);
            log(
              "warn",
              `telegram: callback handling failed for update ${update.update_id}: ${String(error)}`,
            );
            onError?.(error);
          }
        } else {
          callbackRejected++;
        }
        continue;
      }

      const verdict = classifyUpdate(
        update,
        allowList,
        allowList.length === 0 && bootstrap,
      );

      if (verdict === "owner" || verdict === "bootstrap") {
        if (verdict === "bootstrap") {
          const id = update.message?.from?.id;
          if (typeof id === "number" && !allowList.includes(id)) {
            allowList.push(id);
            bootstrapped.push(id);
            newlyBootstrapped.push(id);
            log(
              "info",
              `telegram: auto-allowed sender ${id} (first-message bootstrap)`,
            );
          }
        }
        const incoming = await extractIncomingMessage(update, mediaCtx);

        // Pause gate
        // NON-callback owner messages check the persisted pause flag BEFORE
        // injection. While paused the message is NOT forwarded (no
        // onOwnerMessage → no pi.sendUserMessage turn); the owner gets ONE
        // «⏸ пауза» ack per paused period (reply-storm guard), keyed on the
        // paused period's `updatedAt` so resume/re-pause transitions re-arm
        // it. Callback_query taps are NEVER gated — that is the resume path.
        const pause = await getPauseState();
        if (pause.paused) {
          paused++;
          if (pause.updatedAt !== pauseAckUpdatedAt) {
            pauseAckUpdatedAt = pause.updatedAt;
            const ack = await sendMessage(
              token,
              incoming.chatId,
              pauseAckText,
              {
                fetch: fetchFn,
              },
            );
            if (ack.ok) {
              log(
                "info",
                `telegram: paused — inbound from chat ${incoming.chatId} held; «⏸ пауза» ack sent (msg ${ack.messageId})`,
              );
            } else {
              log(
                "warn",
                `telegram: paused — inbound held; pause-ack send failed: ${ack.error ?? "unknown"}`,
              );
            }
          }
          log(
            "debug",
            `telegram: paused — message ${update.update_id} held (not delivered to the agent)`,
          );
          continue;
        }

        try {
          await onOwnerMessage(incoming);
          accepted++;
        } catch (error) {
          // Injection failed => keep the message in the retry buffer so it is
          // retried next cycle. The Telegram offset still advances (it is
          // monotonic and cannot skip an update without dropping it).
          requeued++;
          retryQueue.enqueue("message", update);
          log(
            "warn",
            `telegram: injection failed for update ${update.update_id}: ${String(error)}`,
          );
          onError?.(error);
        }
      } else {
        // non_message / non_private / non_text / foreign — drop and confirm.
        rejected++;
      }
    }

    // 3. Confirm-on-read: the whole batch was read, so advance the persisted
    // offset to max-seen + 1 (Telegram never redelivers it).
    if (maxBatchId >= 0 && maxBatchId + 1 > state.offset) {
      state.offset = maxBatchId + 1;
      try {
        await saveState(stateFile, state);
      } catch (error) {
        log("warn", `telegram: failed to persist offset: ${String(error)}`);
      }
    }

    return {
      ok: true,
      fetched: res.updates.length,
      accepted,
      rejected,
      paused,
      callbacks,
      callbackRejected,
      requeued,
      retried,
      bootstrapped: newlyBootstrapped,
      offset: state.offset,
    };
  }

  function tick(): void {
    if (!running) return;
    // Fire-and-forget: the chain's .finally() schedules the next tick, so no
    // handle needs to be retained (nothing reads it).
    void pollCycle()
      .catch((error) => {
        log("error", `telegram poll crash: ${String(error)}`);
        onError?.(error);
      })
      .finally(() => {
        if (running) {
          timer = setTimeout(tick, intervalMs);
        }
      });
  }

  return {
    start(): void {
      if (running) return;
      running = true;
      log(
        "info",
        `telegram inbound poller started (allow-list: ${allowList.length}, state: ${stateFile}, interval: ${intervalMs}ms)`,
      );
      void readyPromise.then(() => {
        log("debug", `telegram: loaded persisted offset ${state.offset}`);
        tick();
      });
    },
    stop(): void {
      running = false;
      if (timer) clearTimeout(timer);
      timer = undefined;
      log("info", "telegram inbound poller stopped");
    },
    isRunning(): boolean {
      return running;
    },
    waitReady: () => readyPromise,
    pollOnce: pollCycle,
    getState: () => ({ ...state }),
    getTunnelStatus: () => tunnel.getStatus(),
  };
}
