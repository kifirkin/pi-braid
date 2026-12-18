/**
 * gen-braid-schema-readers.mjs — the repo root, the braid.* reader allowlist
 * and the defaults-constant map shared by the schema derivation modules.
 */

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "..", "..", "..");

export const CORE = "packages/core";
export const settingsReader = (part) => `${CORE}/src/lib/config/braid-settings/${part}.ts`;

/** The reader files the braid.* surface is derived from. Explicit allowlist. */
export const READER_FILES = [
  ...["core-settings", "skills-prompt-settings", "context-offload-settings", "context-lifecycle-settings", "wake-settings", "context-window-settings", "bash-settings"].map(settingsReader),
  "packages/core/src/lib/config/per-tool-settings.ts",
  "packages/core/src/lib/memory/write-quality.ts",
  "packages/core/src/lib/memory/constants.ts",
  "packages/core/src/loader/loader.ts",
  "packages/contrib/browser/settings.ts",
  "packages/contrib/path-security/index.ts",
  "packages/contrib/rate-limiter/index.ts",
  "packages/contrib/rate-limiter/settings.ts",
  "packages/contrib/observatory/index.ts",
  "packages/contrib/network-monitor/settings.ts",
  "packages/contrib/index.ts",
  "packages/providers/presend-guard.ts",
  "packages/providers/ring-lifecycle-settings.ts",
  "packages/providers/outage-watch/config.ts",
  "packages/telegram/src/lib/telegram-settings.ts",
  "packages/telegram/src/lib/pause-control-state.ts",
  "packages/telegram/src/lib/tts.ts",
];

/**
 * Defaults constants the mechanical rows bind to, with the file each lives in.
 * The property values are extracted from source at generation time.
 */
export const CONST_SOURCES = {
  DEFAULT_TIME_ZONE: settingsReader("core-settings"),
  MEMORY_WRITE_GATE_DEFAULTS: `${CORE}/src/lib/memory/write-quality.ts`,
  RESERVED_PROVENANCE_DEFAULTS: `${CORE}/src/lib/memory/constants.ts`,
  MAX_WAKE_ATTEMPTS_DEFAULT: settingsReader("wake-settings"),
  BASH_DEFAULT_TIMEOUT_SECONDS: settingsReader("bash-settings"),
  WAKE_DELIVERY_ALERT_DEFAULT: settingsReader("wake-settings"),
  TOOL_RESULT_SIZE_CAP_DEFAULTS: settingsReader("context-lifecycle-settings"),
  IMAGE_AGE_DEFAULTS: settingsReader("context-lifecycle-settings"),
  AUTO_COMPACT_DEFAULTS: settingsReader("context-lifecycle-settings"),
  STALE_TOOL_RESULT_OFFLOAD_DEFAULTS: settingsReader("context-offload-settings"),
  CONTEXT_EMERGENCY_OFFLOAD_DEFAULTS: settingsReader("context-offload-settings"),
  TERMINAL_BREAKER_DEFAULT_THRESHOLD: settingsReader("wake-settings"),
  ROUTE_BREAKER_DEFAULT_THRESHOLD: settingsReader("wake-settings"),
  ROUTE_BREAKER_DEFAULT_FLOOR_MS: settingsReader("wake-settings"),
  OVER_CORRECTION_GATE_DEFAULTS: settingsReader("core-settings"),
  CLOSE_GATE_WELL_FORMEDNESS_DEFAULTS: settingsReader("core-settings"),
  SKILLS_RANKING_DEFAULT: settingsReader("skills-prompt-settings"),
  SKILLS_INFORM_DEFAULT: settingsReader("skills-prompt-settings"),
  CODEMODE_COMPACT_DEFAULT: settingsReader("skills-prompt-settings"),
  PRESGUARD_DEFAULT_ENABLED: "packages/providers/presend-guard.ts",
  DEFAULT_PROBE_FRESHNESS_MS: "packages/providers/ring-lifecycle-settings.ts",
  DEFAULT_OUTAGE_CONFIG: "packages/providers/outage-watch/config.ts",
  DEFAULT_SEND_MAX_CHARS: "packages/telegram/src/lib/telegram-settings.ts",
  DEFAULT_NOTIFY_MAX_CHARS: "packages/telegram/src/lib/telegram-settings.ts",
  DEFAULT_POLLER_AUTO_START: "packages/telegram/src/lib/telegram-settings.ts",
  DEFAULT_TTS_RATE: "packages/telegram/src/lib/tts.ts",
  DEFAULT_VOICE_TTS: "packages/telegram/src/lib/tts.ts",
  DEFAULTS: "packages/contrib/network-monitor/settings.ts",
};

