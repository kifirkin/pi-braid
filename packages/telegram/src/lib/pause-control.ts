/**
 * Telegram inline-keyboard pause/resume control.
 *
 * The for a button to control the agent through Telegram
 * ("Seems need a button for pause or whatever control this through tg").
 * This module adds:
 *  - an inline keyboard (reply_markup) with ⏸ Pause / ▶ Resume / 📊 Status
 *    buttons (callback_data: "pause" | "resume" | "status");
 *  - callback_query handling: pause → paused=true, resume → paused=false,
 *    status → reply the current state; every tap is answered via
 *    answerCallbackQuery and the keyboard is updated in place via
 *    editMessageText (paused shows ▶ Resume, running shows ⏸ Pause);
 *  - a persisted pause state file (default
 *    `<braidDir>/telegram/pause-state.json`, atomic write-temp-rename) that
 *    survives restarts; the pre-move `~/.pi/agent/telegram-pause-state.json`
 *    stays readable until the first post-move write replaces it (reads prefer
 *    the braid-root file, writes only ever land there);
 *  - `getPauseState()` — the exported read seam for the CONSUMER (the
 *    orchestrator decides how to honor the flag; this module never blocks the
 *    poller or the core loop).
 *
 * Design: the pause flag is a signal for the consumer, not a gate here. The
 * poller keeps polling and delivering; pause/resume/status callbacks are
 * handled entirely within this module (answer + edit) and never a turn.
 *
 * Config follows the pi "settings" philosophy (packages/core braid-settings):
 * the state-file path defaults to the fixed path above and can be overridden
 * via `braid.telegram.pauseStateFile` in `~/.pi/agent/settings.json` — no
 * process.env keys are introduced.
 *
 * The module is split into sibling parts and re-exported here; this path
 * stays the public entry:
 *  - `pause-control-state.ts` owns the persisted pause flag: the
 *    `braid.telegram.pauseStateFile` override, the write/read path resolution
 *    (braid-root, then the pre-move agent-dir copy), and load/save/get.
 *  - `pause-control-keyboard.ts` owns the control message: the callback
 *    vocabulary, the body texts, the keyboard builder, the shared body
 *    renderer, and `sendControlKeyboard`.
 *  - `pause-control-placement.ts` owns the placement record and
 *    `placeControlKeyboard`.
 *  - `pause-control-tap.ts` owns `handlePauseCallbackQuery`.
 */

export {
  controlRecordFileFor,
  defaultPauseStateFile,
  legacyPauseStateFile,
} from "./state-paths.js";

export {
  resolvePauseStateFile,
  resolvePauseStateReadFile,
  loadPauseState,
  savePauseState,
  getPauseState,
} from "./pause-control-state.js";
export type { PauseState } from "./pause-control-state.js";

export {
  CALLBACK_PAUSE,
  CALLBACK_RESUME,
  CALLBACK_STATUS,
  CONTROL_RUNNING_TEXT,
  CONTROL_PAUSED_TEXT,
  buildControlKeyboard,
  sendControlKeyboard,
} from "./pause-control-keyboard.js";
export type { SendControlKeyboardResult } from "./pause-control-keyboard.js";

export {
  placeControlKeyboard,
  loadControlPlacementRecord,
  saveControlPlacementRecord,
} from "./pause-control-placement.js";
export type {
  ControlPlacementRecord,
  PauseStateReaderLike,
  PlaceControlKeyboardDeps,
  PlaceControlKeyboardResult,
} from "./pause-control-placement.js";

export { handlePauseCallbackQuery } from "./pause-control-tap.js";
export type {
  PauseCallbackQuery,
  PauseControlDeps,
  PauseCallbackOutcome,
} from "./pause-control-tap.js";
