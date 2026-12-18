/**
 * Tool settings reader: the bash default timeout
 * (braid.tools.bash.defaultTimeoutSeconds).
 */

import { createLogger } from "../../core/logger.js";
import { readSettings } from "./read-settings.js";

const _log = createLogger("braid-settings");

// ── bash default timeout (braid.tools.bash.defaultTimeoutSeconds) ───────

/** Default timeout, in seconds, for a bash call that omits `timeout`. */
export const BASH_DEFAULT_TIMEOUT_SECONDS = 300;

/** Upper bound for the bash default timeout setting (one day). */
export const BASH_DEFAULT_TIMEOUT_MAX_SECONDS = 86400;

/** Warned once per process about an invalid braid.tools.bash.defaultTimeoutSeconds. */
let _warnedInvalidBashDefaultTimeoutSeconds = false;

function _warnInvalidBashDefaultTimeoutSeconds(value: unknown): void {
  if (_warnedInvalidBashDefaultTimeoutSeconds) return;
  _warnedInvalidBashDefaultTimeoutSeconds = true;
  _log.warn(
    "Invalid braid.tools.bash.defaultTimeoutSeconds in settings.json - ignoring and " +
      `using the default (${BASH_DEFAULT_TIMEOUT_SECONDS}). Expected an integer 0..${BASH_DEFAULT_TIMEOUT_MAX_SECONDS}; ` +
      "0 disables the default.",
    { value },
  );
}

/**
 * Pure resolver for braid.tools.bash.defaultTimeoutSeconds. Absent →
 * BASH_DEFAULT_TIMEOUT_SECONDS (300); an integer 0..MAX passes through (0
 * disables the default so an omitted timeout means no timeout); anything else
 * warns once and falls back to the default. Kept pure so the validation is
 * unit-testable without touching live settings.json.
 */
export function resolveBashDefaultTimeoutSeconds(raw: unknown): number {
  if (raw === undefined) return BASH_DEFAULT_TIMEOUT_SECONDS;
  if (
    typeof raw === "number" &&
    Number.isInteger(raw) &&
    raw >= 0 &&
    raw <= BASH_DEFAULT_TIMEOUT_MAX_SECONDS
  ) {
    return raw;
  }
  _warnInvalidBashDefaultTimeoutSeconds(raw);
  return BASH_DEFAULT_TIMEOUT_SECONDS;
}

/**
 * Read the effective bash default timeout from settings.json, fresh on every
 * call (no caching), like the other readers. Default: 300 seconds.
 */
export function getBashDefaultTimeoutSeconds(): number {
  return resolveBashDefaultTimeoutSeconds(readSettings().braid?.tools?.bash?.defaultTimeoutSeconds);
}
