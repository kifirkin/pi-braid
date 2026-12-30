/**
 * Settings shapes read from settings.json: the braid block's feature
 * sections, the top-level pi-core keys braid reads, and the raw per-feature
 * blocks the resolvers validate.
 */

import type { MemoryWriteGateMode, WriteGateSite } from "../../memory/write-quality.js";

interface BraidConfig {
  suppressNudges?: boolean;
  /**
   * Owner time zone (local-time standard).
   * IANA name — formatLocalTime() renders HH:MM TZ (UTC±X) in this zone.
   * Default: Europe/Moscow (owner TZ, UTC+3).
   *
   * Example: "braid": { "timezone": "Europe/Berlin" }
   */
  timezone?: string;
  /**
   * Enforcement-layer overrides. Schema-validated at read time by the
   * NudgeManager (which owns the NudgeType schema); invalid entries
   * are logged and dropped. Empty object = no overrides (use defaults).
   *
   * Example:
   *   "braid": {
   *     "enforcement": {
   *       "nudgeConfigs": {
   *         "validation": { "baseCooldownMs": 30000 },
   *         "malformed": { "deduplicate": false }
   *       }
   *     }
   *   }
   */
  enforcement?: {
    /**
     * Per-NudgeType config overrides. Keys are NudgeType values
     * (validation, recordFailure, malformed, memory, scratchpad,
     * context, sessionSignals). Values are partial NudgeConfig -
     * only the fields to override.
     */
    nudgeConfigs?: Record<string, unknown>;
    /**
     * Accusation-triggered irreversible-action gate. `mode` is "off"
     * (default, inert), "shadow" (whisper only) or "on" (block).
     */
    overCorrectionGate?: {
      mode?: string;
    };
  };
  /**
   * Orchestrator-layer config. `closeGateWellFormedness` gates the close
   * path's gate evidence at close time: every recorded `{cmd, exit}` row is
   * read as a string (parse, first-token resolution, no top-level
   * decoration) and a completed close's exits must be 0. No gate is re-run.
   *
   * Example:
   *   "braid": { "orchestrator": { "closeGateWellFormedness": "shadow" } }
   */
  orchestrator?: {
    /**
     * "shadow" (default) logs a failing row to the refusal log and lets the
     * close proceed; "enforce" refuses the close naming the row, predicate
     * and cmd; "off" skips the read entirely. An unknown value warns once
     * and falls back to "shadow".
     */
    closeGateWellFormedness?: string;
  };
  /**
   * Skills-layer config. `ranking` picks the tier policy of the `list_skills`
   * relevance ranking: "auto" (default: the deterministic scorer answers, and
   * the utility model is asked only when that answer is ambiguous), "keyword"
   * (never call the model), "model" (always). `inform` enables the at-use
   * line: after a call in a tool family a visible skill declares with
   * `governs:`, one steer names the file and the obligation to read it.
   *
   * Example: "braid": { "skills": { "ranking": "keyword", "inform": "inform" } }
   */
  skills?: {
    /** "auto" | "keyword" | "model" - an unknown value falls back to "auto". */
    ranking?: string;
    /** "off" (default) | "inform" - an unknown value falls back to "off". */
    inform?: string;
  };
  /**
   * Prompt-layer size levers. `codemodeCompact` is OFF by default and
   * shortens the codemode section when `codemode.mode` is "only": each listed
   * tool keeps its name and a one-line purpose, and the full signature is left
   * to `api()` / `describeTool()` inside a script. `catalogFirstSentence` and
   * `toolsGuidanceCompact` are ON by default: they cut each skills-catalog row
   * to its first sentence and each Available tools row to at most half its
   * resolved length. An explicit false on either restores the full rendering.
   *
   * Example: "braid": { "prompt": { "toolsGuidanceCompact": false } }
   */
  prompt?: {
    /** true compacts; absent, false or a non-boolean keeps pi's section. */
    codemodeCompact?: boolean;
    /** true (default) cuts catalog rows to their first sentence; false keeps full descriptions. */
    catalogFirstSentence?: boolean;
    /** true (default) compacts tool rows; false keeps full rows. */
    toolsGuidanceCompact?: boolean;
  };
  /**
   * Memory-layer config. Review-before-write quality gate on durable episode
   * writes: `writeGate` controls the per-site policies (repair/dedupe/reject)
   * and the heartbeat cooldown. Defaults live in
   * `lib/memory/write-quality.ts` (MEMORY_WRITE_GATE_DEFAULTS).
   */
  memory?: {
    /**
     * Write-quality gate on episode writes.
     *   enabled: gate ON by default (no-write for junk); false restores
     *     pre-gate behavior exactly.
     *   cooldownMs: minimum interval between gated heartbeat writes (anti-thrash).
     *   mode: "enforce" (default) applies decisions; "warn" logs them and
     *     writes anyway (staged rollout).
     *   sites: per-writer opt-out for incident rollback; false restores
     *     pre-gate behavior for that site.
     *
     * Example:
     *   "braid": { "memory": { "writeGate": { "enabled": true, "cooldownMs": 1800000, "mode": "warn" } } }
     */
    writeGate?: {
      enabled?: boolean;
      cooldownMs?: number;
      mode?: MemoryWriteGateMode;
      sites?: Partial<Record<WriteGateSite, boolean>>;
    };
    /**
     * Reserved partition for the semantic store's prune: entries whose
     * `source` starts with `prefix` may occupy up to `slots` of the entry cap,
     * and everything else competes for what remains. Unset, or with an empty
     * prefix or `slots: 0`, the prune is unchanged.
     *
     * Example:
     *   "braid": { "memory": { "reservedProvenance": { "prefix": "decision: ", "slots": 20 } } }
     */
    reservedProvenance?: {
      prefix?: unknown;
      slots?: unknown;
    };
  };
  /**
   * Context-layer config. decouples braid's effective context window
   * from provider catalog truth. The catalog keeps the true model context
   * size (packages/providers/** is untouched); this cap tunes the number
   * braid uses for its own computations (usage percent math, density
   * tokenRatio, window fallbacks).
   *
   * Example:
   *   "braid": { "context": { "contextLimitTokens": 262000 } }
   */
  /**
   * Timer-layer config. `maxWakeAttempts` bounds how many times a
   * failed wake fire (provider 401/413/5xx turn) is redelivered before it is
   * dropped with a visible exhausted-notice.
   *
   * Example:
   *   "braid": { "timers": { "maxWakeAttempts": 3 } }
   */
  session?: {
    /**
     * Terminal-error wake breaker: while a session has accumulated
     * `threshold` terminal-class LLM errors since its last clean turn, timer
     * wake fires are demoted to non-waking steers so they stop spending
     * doomed model calls. Which error classes are "terminal" is decided by
     * the enforcement health state, not here. Default { enabled: true,
     * threshold: 3 }.
     *
     * Example:
     *   "braid": { "session": { "terminalBreaker": { "enabled": false } } }
     */
    terminalBreaker?: {
      /** false disables the gate entirely (byte-identical to pre-gate behavior). */
      enabled?: boolean;
      /** Terminal errors before the gate closes. Default 3. */
      threshold?: number;
    };
    /**
     * Route-failure wake breaker: while a session has accumulated
     * `threshold` provider failures of any class except a context-window
     * overflow or an abort since its last successful call, timer wakes,
     * watchdog escalations and explicitly-waking whispers are delivered
     * without starting a turn. `floorMs` is the one self-started turn the
     * latch releases after that long with no successful release signal, so a
     * parked session is never permanently starved of turns. Default
     * { enabled: true, threshold: 3, floorMs: 3600000 }.
     *
     * Example:
     *   "braid": { "session": { "routeBreaker": { "enabled": false } } }
     */
    routeBreaker?: {
      /** false makes the whole breaker inert (byte-identical to pre-breaker behavior). */
      enabled?: boolean;
      /** Provider failures since the last successful call before wakes park. Default 3. */
      threshold?: number;
      /** The one released turn's cadence while the latch stays open. Default 3600000 (1h). */
      floorMs?: number;
    };
  };
  /**
   * Tool-layer config. `tools.bash.defaultTimeoutSeconds` bounds a bash call
   * that omits `timeout`: default 300, integer 0..86400. 0 disables the
   * default so an omitted timeout means no timeout, as before; invalid or
   * out-of-range values resolve to 300.
   *
   * Example:
   *   "braid": { "tools": { "bash": { "defaultTimeoutSeconds": 300 } } }
   */
  tools?: {
    /**
     * Default timeout, in seconds, for a bash call that omits `timeout`.
     * Integer 0..86400: 0 disables the default (an omitted timeout is
     * unbounded); invalid or out-of-range values resolve to 300. A timeout
     * sends SIGINT to the process group first and then SIGKILLs the shell, so
     * a foreground trap runs and a background job that ignores SIGINT survives.
     */
    bash?: {
      defaultTimeoutSeconds?: number;
    };
  };
  timers?: {
    /**
     * Redelivery bound for a failed wake fire. Default 3
     * (MAX_WAKE_ATTEMPTS_DEFAULT). Integer 1..MAX_WAKE_ATTEMPTS_MAX; other
     * values are ignored with a once-per-process warning and treated as
     * unset.
     */
    maxWakeAttempts?: number;
    /**
     * Wake-delivery stall alerting: forwards dead-wake facts (repeated
     * outcome timeouts, exhausted redelivery drops) from the timer's retry
     * queue to the watchdog's wake-delivery condition, which pages the owner
     * out of band (telegram) — one alert per episode, one recovery line.
     * Default { mode: "on", outcomeTimeouts: 2 }.
     */
    wakeAlert?: {
      /** "off" disables the feed entirely (zero behavioral change). */
      mode?: "on" | "off";
      /** Outcome timeouts for ONE fire before the early stall page
       *  (integer 2..WAKE_ALERT_OUTCOME_TIMEOUTS_MAX; 1 would page on every
       *  normal long turn — the flood the 240s window exists to prevent). */
      outcomeTimeouts?: number;
    };
  };
  context?: {
    /**
     * Effective context window in tokens. Precedence (ONE resolver,
     * resolveContextLimitTokens): contextLimitTokens as a CEILING over the
     * model/provider contextWindow - min(cap, provider) when the provider
     * window is known, the cap alone when it is not; the cap never widens a
     * model past its true window. 0/negative/non-number are ignored with a
     * once-per-process warning and treated as unset.
     */
    contextLimitTokens?: number;
    /**
     * Age/size-based offload of stale large toolResults. Deterministic
     * (no LLM): eligible results are flushed losslessly to disk and replaced
     * in the per-request context by a stub. Default OFF — when absent or
     * disabled, zero behavior change. Resolver:
     * resolveStaleToolResultOffloadConfig; defaults in
     * STALE_TOOL_RESULT_OFFLOAD_DEFAULTS.
     *
     * Example:
     *   "braid": { "context": { "staleToolResultOffload": { "enabled": true } } }
     */
    staleToolResultOffload?: StaleToolResultOffloadSettings;
    /**
     * Emergency size-driven offload of the LARGEST toolResults
     * when a context_window (413 payload-too-large) error fires. Deterministic
     * (no LLM): the largest results are flushed losslessly to disk and replaced
     * in the per-request context by a stub, then the send is retried once.
     * This is the health-gate exception: it runs from llm-call's retry path,
     * the compaction context-window handler, and the heartbeat consolidation
     * gate's context_overflow branch — exactly when shrinking is needed and
     * the normal pipeline refuses. Default ON (a 413 loop burns quota; the
     * offload is lossless). Resolver: resolveContextEmergencyOffloadConfig;
     * defaults in CONTEXT_EMERGENCY_OFFLOAD_DEFAULTS.
     *
     * Example:
     *   "braid": { "context": { "contextEmergencyOffload": { "enabled": true } } }
     */
    contextEmergencyOffload?: ContextEmergencyOffloadSettings;
    /**
     * Capture-time cap on toolResult size. When a tool result
     * exceeds maxChars at capture time (tool_result event), the full content
     * is flushed to disk (same offload dir as the stale offloader) and the
     * stored session entry carries a stub + the first 500 chars. A result
     * carrying images is downscaled to fit instead, and the model keeps a
     * picture. Screenshots and base64 blobs never enter context in the first
     * place. Default ON. Resolver: resolveToolResultSizeCapConfig; defaults in
     * TOOL_RESULT_SIZE_CAP_DEFAULTS.
     */
    toolResultSizeCap?: ToolResultSizeCapSettings;
    /**
     * Age-out of image blocks in the per-request context. After `turns` tool
     * results, an image block is replaced by one text block naming the file it
     * came from and the tool that re-reads it; the replacement happens only
     * when the file's bytes are on disk, so it is lossless and an image with
     * no recoverable path is never touched. Default ON: an image under the
     * cap otherwise rides in every request for the rest of the session.
     * Resolver: resolveImageAgeConfig; defaults in IMAGE_AGE_DEFAULTS.
     *
     * Example:
     *   "braid": { "context": { "imageAge": { "turns": 20 } } }
     */
    imageAge?: ImageAgeSettings;
    /**
     * Usage-driven auto-arm of a deterministic slide compaction. When live
     * usage sits at or above armPercent for confirmTicks consecutive
     * heartbeat observations, ONE slide is armed through the same pending
     * queue the context_compress tool uses; it fires at the next turn
     * boundary, never mid-run. Default ON (a session that never gets a
     * manual cleanup still gets relief); set enabled=false to opt out.
     * Resolver: resolveAutoCompactConfig; defaults in
     * AUTO_COMPACT_DEFAULTS.
     *
     * Example:
     *   "braid": { "context": { "contextAutoCompact": { "enabled": false } } }
     */
    contextAutoCompact?: AutoCompactSettings;
  };
}

/** Raw (unvalidated) owner settings for braid.context.contextAutoCompact. */
export interface AutoCompactSettings {
  /** Master gate. Default true — sustained high usage must get relief. */
  enabled?: boolean;
  /** Usage percent at or above which an observation counts (1..100). */
  armPercent?: number;
  /** Consecutive above-threshold observations required before arming. */
  confirmTicks?: number;
}

/** Raw (unvalidated) owner settings for braid.context.contextEmergencyOffload. */
export interface ContextEmergencyOffloadSettings {
  /** Master gate. Default true — a 413 loop burns quota; shrinking must win. */
  enabled?: boolean;
  /** Minimum result size (chars) before a toolResult is eligible. */
  minChars?: number;
  /** Per-run cap on offloaded chars (bounds the rewrite of one context pass). */
  maxCharsPerRun?: number;
  /** Hard recency guard: never touch the last N tool results. */
  keepRecentTurns?: number;
}

/** Raw (unvalidated) owner settings for braid.context.toolResultSizeCap. */
export interface ToolResultSizeCapSettings {
  /** Master gate. Default true — oversized blobs must never enter context. */
  enabled?: boolean;
  /** Size threshold (chars) above which a toolResult is flushed + stubbed. */
  maxChars?: number;
}

/** Raw (unvalidated) owner settings for braid.context.imageAge. */
export interface ImageAgeSettings {
  /** Master gate. Default true — an image that fits otherwise rides forever. */
  enabled?: boolean;
  /** Tool results after which an image block becomes a pointer to its file. */
  turns?: number;
}

/**
 * Raw (unvalidated) owner settings for braid.context.staleToolResultOffload.
 * All fields optional; validation/defaults live in
 * resolveStaleToolResultOffloadConfig.
 */
export interface StaleToolResultOffloadSettings {
  /** Master gate. Default false — the offloader never runs unless opted in. */
  enabled?: boolean;
  /** Minimum result size (chars) before a toolResult is eligible. */
  minChars?: number;
  /** Minimum age (in toolResults-after) before a result is eligible. */
  stalenessTurns?: number;
  /** Hard recency guard: never touch the last N tool results. */
  keepRecentTurns?: number;
  /** Per-LLM-call cap on offloaded chars (prevents mass rewrites in one turn). */
  maxOffloadCharsPerRun?: number;
}

export interface Settings {
  braid?: BraidConfig;
  /**
   * pi-core's own retry config (top-level `retry` key, read by
   * settings-manager.getRetrySettings). Braid only READS it — for the
   * wake-retry hold window (getWakeRetryHoldMs) so the hold tracks the
   * actual pi-core retry budget instead of hardcoding one.
   */
  retry?: {
    maxRetries?: number;
    baseDelayMs?: number;
  };
  /**
   * pi-core's own compaction config (top-level `compaction` key, read by
   * settings-manager.getCompactionTokenSetting). Braid only READS it — to
   * detect a reserve that is incoherent with the effective window (see
   * applyCompactionReserveTokens).
   */
  compaction?: {
    reserveTokens?: number;
    modelOverrides?: Record<string, { reserveTokens?: number }>;
  };
}
