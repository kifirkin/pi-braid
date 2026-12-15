/**
 * Retry buffer for accepted updates whose delivery failed: holds the update
 * and retries it on later poll cycles, up to the configured attempt cap.
 */

import type { TelegramUpdate } from "../telegram-client.js";
import { extractIncomingMessage } from "./extract-incoming-message.js";
import type { PollLog } from "./throttled-logger.js";
import type {
  IncomingMediaContext,
  InboundPollerOptions,
  PauseStateReader,
} from "./types.js";

/** Collaborators the retry buffer reads on every attempt. */
export interface RetryQueueDeps {
  maxRetries: number;
  log: PollLog;
  mediaCtx: IncomingMediaContext;
  onOwnerMessage: InboundPollerOptions["onOwnerMessage"];
  onCallbackQuery: InboundPollerOptions["onCallbackQuery"];
  getPauseState: PauseStateReader;
  onError?: (error: unknown) => void;
}

export interface RetryQueue {
  /** Buffer one accepted update whose delivery attempt failed. */
  enqueue(kind: "message" | "callback", update: TelegramUpdate): void;
  /** Retry every buffered update, dropping those past the attempt cap. */
  drain(): Promise<{ retried: number; dropped: number }>;
}

export function createRetryQueue(deps: RetryQueueDeps): RetryQueue {
  const {
    maxRetries,
    log,
    mediaCtx,
    onOwnerMessage,
    onCallbackQuery,
    getPauseState,
    onError,
  } = deps;
  const retryQueue: Array<{
    update: TelegramUpdate;
    attempts: number;
    kind: "message" | "callback";
  }> = [];

  async function drainRetryQueue(): Promise<{
    retried: number;
    dropped: number;
  }> {
    let retried = 0;
    let dropped = 0;
    for (let i = retryQueue.length - 1; i >= 0; i--) {
      const entry = retryQueue[i];
      try {
        if (entry.kind === "callback") {
          // Callback taps are NEVER pause-gated — they are the owner's resume
          // path. The gate applies to non-callback delivery.
          await onCallbackQuery?.(entry.update);
        } else {
          // Pause gate applies to queued messages too: while paused a retried
          // owner message stays queued (never injected) until unpaused. No ack
          // here — the initial attempt already passed the gate, so the ack (if
          // any) was handled at acceptance time.
          const pause = await getPauseState();
          if (pause.paused) {
            log(
              "debug",
              `telegram: retry held while paused (update ${entry.update.update_id})`,
            );
            continue;
          }
          await onOwnerMessage(
            await extractIncomingMessage(entry.update, mediaCtx),
          );
        }
        retried++;
        log("debug", `telegram: retried update ${entry.update.update_id}`);
        retryQueue.splice(i, 1);
      } catch (error) {
        entry.attempts++;
        if (entry.attempts >= maxRetries) {
          dropped++;
          retryQueue.splice(i, 1);
          log(
            "error",
            `telegram: dropped update ${entry.update.update_id} after ${entry.attempts} failed injections: ${String(error)}`,
          );
          onError?.(error);
        } else {
          log(
            "warn",
            `telegram: retry ${entry.attempts}/${maxRetries} failed for update ${entry.update.update_id}: ${String(error)}`,
          );
        }
      }
    }
    return { retried, dropped };
  }

  return {
    enqueue(kind, update) {
      retryQueue.push({ update, attempts: 0, kind });
    },
    drain: drainRetryQueue,
  };
}
