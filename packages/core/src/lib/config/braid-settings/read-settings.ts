/**
 * settings.json reader: parses the file fresh on every call so runtime edits
 * take effect, and warns once per process when the file cannot be parsed.
 */

import { existsSync, readFileSync } from "node:fs";

import { createLogger } from "../../core/logger.js";
import { getSettingsPath } from "../per-tool-settings.js";
import type { Settings } from "./types.js";

const _log = createLogger("braid-settings");

/** Read and parse settings.json. Not cached - always reads fresh to respect runtime changes. */

/** Warned once per process about an unreadable settings.json. */
let _warnedUnreadableSettings = false;

export function readSettings(): Settings {
  let result: Settings = {};
  try {
    if (existsSync(getSettingsPath())) {
      result = JSON.parse(readFileSync(getSettingsPath(), "utf-8")) as Settings;
    }
  } catch (e) {
    // Non-fatal: fall through to empty settings - but never silently: a
    // corrupt file reverts every braid setting (context cap, write gate,
    // timer redelivery bound, offload toggles) and that must be visible.
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT" && !_warnedUnreadableSettings) {
      _warnedUnreadableSettings = true;
      _log.warn(
        "Cannot read settings.json - braid settings in it are ignored until " +
          "the file is fixed (using defaults).",
        { error: (e as Error).message },
      );
    }
  }
  return result;
}
