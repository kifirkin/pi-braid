/**
 * Pause-control tap: one inline-keyboard tap, handled end to end.
 *
 * A sibling part of the pause-control module (`./pause-control.ts` is the
 * entry and re-exports this surface). Owns `handlePauseCallbackQuery`:
 * persist pause/resume, answer the tap with the current state, and refresh
 * the keyboard in place.
 */

import {
  CALLBACK_PAUSE,
  CALLBACK_RESUME,
  CALLBACK_STATUS,
  controlBody,
} from "./pause-control-keyboard.js";
import {
  loadPauseState,
  resolvePauseStateFile,
  resolvePauseStateReadFile,
  savePauseState,
} from "./pause-control-state.js";
import { warnUnderivableRoot } from "./state-paths.js";
import type { TelegramClient } from "./telegram-client.js";

/** The callback_query shape this handler consumes (subset of Telegram's). */
export interface PauseCallbackQuery {
  id: string;
  from?: { id: number; username?: string; first_name?: string };
  /** The message the button is attached to (absent in inline mode). */
  message?: { message_id: number; chat: { id: number; type?: string } };
  data?: string;
}

export interface PauseControlDeps {
  client: Pick<TelegramClient, "answerCallbackQuery" | "editMessageText">;
  token: string;
  /** Path to the pause-state file (persistence). Null when no absolute braid
   *  root resolves: reads degrade to "not paused", writes are refused. */
  stateFile: string | null;
  log?: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    ...rest: unknown[]
  ) => void;
}

export interface PauseCallbackOutcome {
  ok: boolean;
  action: "pause" | "resume" | "status" | "unknown";
  /** State AFTER the tap (persisted truth). */
  paused: boolean;
  /** answerCallbackQuery succeeded. */
  answered: boolean;
  /** editMessageText (keyboard refresh) succeeded. */
  edited: boolean;
  error?: string;
}

async function answerCallback(
  deps: PauseControlDeps,
  callbackQueryId: string,
  text: string,
): Promise<boolean> {
  const res = await deps.client.answerCallbackQuery(
    deps.token,
    callbackQueryId,
    { text },
  );
  return res.ok;
}

/**
 * Handle one inline-keyboard tap: pause → persist paused=true, resume →
 * persist paused=false, status → no change. Every tap is answered via
 * answerCallbackQuery (toast with the current state) and — when the tap
 * carries a message — the keyboard is updated in place via editMessageText so
 * paused shows ▶ Resume and running shows ⏸ Pause. Idempotent: re-tapping the
 * same action is a no-op on state (still answered + keyboard refreshed).
 * Never throws; API failures are reported in the outcome.
 */
export async function handlePauseCallbackQuery(
  deps: PauseControlDeps,
  callbackQuery: PauseCallbackQuery,
): Promise<PauseCallbackOutcome> {
  const log = deps.log ?? (() => {});
  const data =
    typeof callbackQuery.data === "string" ? callbackQuery.data.trim() : "";
  const stateFile = deps.stateFile;
  // Reads prefer the braid-root file but fall back to the pre-move agent-dir
  // copy while the braid-root file does not exist yet; the writes below always
  // target `stateFile` (the braid-root default or the configured override).
  const readFile =
    stateFile === resolvePauseStateFile()
      ? resolvePauseStateReadFile()
      : stateFile;
  const state = await loadPauseState(readFile);

  // Unknown action: answer with a hint, no state change, no keyboard edit.
  if (
    data !== CALLBACK_PAUSE &&
    data !== CALLBACK_RESUME &&
    data !== CALLBACK_STATUS
  ) {
    const answered = await answerCallback(
      deps,
      callbackQuery.id,
      `Unknown action: ${data || "(empty)"}`,
    );
    return {
      ok: true,
      action: "unknown",
      paused: state.paused,
      answered,
      edited: false,
    };
  }

  if (data === CALLBACK_PAUSE && !state.paused) {
    if (stateFile === null) {
      warnUnderivableRoot("pause-state write refused");
    } else {
      await savePauseState(stateFile, { paused: true, updatedAt: Date.now() });
      log(
        "info",
        `telegram pause: agent paused via callback (${callbackQuery.id})`,
      );
    }
  } else if (data === CALLBACK_RESUME && state.paused) {
    if (stateFile === null) {
      warnUnderivableRoot("pause-state write refused");
    } else {
      await savePauseState(stateFile, { paused: false, updatedAt: Date.now() });
      log(
        "info",
        `telegram pause: agent resumed via callback (${callbackQuery.id})`,
      );
    }
  }
  // Re-read so `paused` reflects the persisted truth (idempotent re-taps).
  const current = await loadPauseState(readFile);

  const statusText = current.paused ? "⏸ Agent paused" : "▶ Agent running";
  const answered = await answerCallback(deps, callbackQuery.id, statusText);

  let edited = false;
  const msg = callbackQuery.message;
  if (msg?.message_id && msg?.chat?.id != null) {
    const body = controlBody(current.paused);
    const res = await deps.client.editMessageText(
      deps.token,
      msg.chat.id,
      msg.message_id,
      body.text,
      { replyMarkup: body.replyMarkup },
    );
    edited = res.ok;
    if (!res.ok)
      log(
        "warn",
        `telegram pause: keyboard edit failed (${res.error ?? "unknown"})`,
      );
  }

  return { ok: true, action: data, paused: current.paused, answered, edited };
}
