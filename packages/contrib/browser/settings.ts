/**
 * Browser extension settings - the `braid.contrib.browserAdvanced` opt-in
 * read at extension load.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

// Settings

export interface BrowserSettings {
  advanced: boolean;
}

export function readBrowserSettings(): BrowserSettings {
  const settingsPath = path.join(os.homedir(), ".pi", "agent", "settings.json");
  let parsed: { braid?: { contrib?: { browserAdvanced?: unknown } } } = {};
  try {
    if (fs.existsSync(settingsPath)) {
      parsed = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
    }
  } catch {
    // Unreadable/missing settings file — the advanced-tools default (OFF)
    // below is the safe fallback.
  }
  // Default: advanced OFF (privacy + context budget — opt-in for the heavy tools)
  return {
    advanced: parsed.braid?.contrib?.browserAdvanced === true,
  };
}
