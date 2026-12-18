/**
 * gen-braid-schema-mechanical-rows.mjs — the mechanically derived rows: each
 * row names a defaults constant and the read site that proves its key exists,
 * with the row families built from field tables alongside.
 */

import { settingsReader } from "./gen-braid-schema-readers.mjs";

/**
 * Mechanically derived rows: the default is extracted from the named
 * constant (in CONST_SOURCES' file), the read site proves the key exists.
 * `prop` selects a field of an object literal; null for scalar constants.
 */
export const MECHANICAL_ROWS = [
  {
    path: "braid.timezone",
    type: "string",
    description: "Owner time zone (IANA) for local-time rendering.",
    read: { file: settingsReader("core-settings"), line: 273, evidence: "settings.braid?.timezone" },
    mech: { const: "DEFAULT_TIME_ZONE", prop: null },
  },
  {
    path: "braid.memory.writeGate.enabled",
    type: "boolean",
    description: "Review-before-write quality gate on durable episode writes.",
    read: { file: settingsReader("core-settings"), line: 184, evidence: "settings.braid?.memory?.writeGate" },
    mech: { const: "MEMORY_WRITE_GATE_DEFAULTS", prop: "enabled" },
  },
  {
    path: "braid.memory.writeGate.cooldownMs",
    type: "number",
    description: "Minimum interval between gated heartbeat writes (anti-thrash).",
    read: { file: settingsReader("core-settings"), line: 184, evidence: "settings.braid?.memory?.writeGate" },
    mech: { const: "MEMORY_WRITE_GATE_DEFAULTS", prop: "cooldownMs" },
  },
  {
    path: "braid.memory.writeGate.mode",
    type: "string",
    enum: ["enforce", "warn"],
    description: 'Apply gate decisions ("enforce") or log them and write anyway ("warn").',
    read: { file: settingsReader("core-settings"), line: 184, evidence: "settings.braid?.memory?.writeGate" },
    mech: { const: "MEMORY_WRITE_GATE_DEFAULTS", prop: "mode" },
  },
  {
    path: "braid.memory.reservedProvenance.prefix",
    type: "string",
    description: "Source prefix naming the class the prune reserves slots for.",
    read: {
      file: settingsReader("core-settings"),
      line: 260,
      evidence: "settings.braid?.memory?.reservedProvenance",
    },
    mech: { const: "RESERVED_PROVENANCE_DEFAULTS", prop: "prefix" },
  },
  {
    path: "braid.memory.reservedProvenance.slots",
    type: "integer",
    description: "Slots of the entry cap the configured class may occupy (0 disables).",
    read: {
      file: settingsReader("core-settings"),
      line: 260,
      evidence: "settings.braid?.memory?.reservedProvenance",
    },
    mech: { const: "RESERVED_PROVENANCE_DEFAULTS", prop: "slots" },
  },
  {
    path: "braid.timers.maxWakeAttempts",
    type: "integer",
    description: "Redelivery bound for a failed timer wake fire before drop.",
    read: { file: settingsReader("wake-settings"), line: 59, evidence: "readSettings().braid?.timers?.maxWakeAttempts" },
    mech: { const: "MAX_WAKE_ATTEMPTS_DEFAULT", prop: null },
  },
  {
    path: "braid.tools.bash.defaultTimeoutSeconds",
    type: "integer",
    description:
      "Default timeout, in seconds, for a bash call that omits timeout; 0 disables the default.",
    read: {
      file: settingsReader("bash-settings"),
      line: 59,
      evidence: "readSettings().braid?.tools?.bash?.defaultTimeoutSeconds",
    },
    mech: { const: "BASH_DEFAULT_TIMEOUT_SECONDS", prop: null },
  },  {
    path: "braid.enforcement.overCorrectionGate.mode",
    type: "string",
    enum: ["off", "shadow", "on"],
    description:
      'Accusation-triggered irreversible-action gate: "off" (inert, default), "shadow" (whisper only), "on" (whisper + block).',
    read: { file: settingsReader("core-settings"), line: 114, evidence: "readSettings().braid?.enforcement?.overCorrectionGate" },
    mech: { const: "OVER_CORRECTION_GATE_DEFAULTS", prop: "mode" },
  },
  {
    path: "braid.orchestrator.closeGateWellFormedness",
    type: "string",
    enum: ["off", "shadow", "enforce"],
    description:
      'Close-path gate-row well-formedness read: "shadow" (default) logs a failing row and lets the close proceed, "enforce" refuses the close, "off" skips the read.',
    read: {
      file: settingsReader("core-settings"),
      line: 169,
      evidence: "readSettings().braid?.orchestrator?.closeGateWellFormedness",
    },
    mech: { const: "CLOSE_GATE_WELL_FORMEDNESS_DEFAULTS", prop: "mode" },
  },
  {
    path: "braid.timers.wakeAlert.mode",
    type: "string",
    enum: ["on", "off"],
    description: 'Feed timer wake-stall facts to the watchdog; "off" disables the feed.',
    read: { file: settingsReader("wake-settings"), line: 299, evidence: "readSettings().braid?.timers?.wakeAlert" },
    mech: { const: "WAKE_DELIVERY_ALERT_DEFAULT", prop: "mode" },
  },
  {
    path: "braid.timers.wakeAlert.outcomeTimeouts",
    type: "integer",
    description: "Outcome timeouts for one fire before the early stall page.",
    read: { file: settingsReader("wake-settings"), line: 299, evidence: "readSettings().braid?.timers?.wakeAlert" },
    mech: { const: "WAKE_DELIVERY_ALERT_DEFAULT", prop: "outcomeTimeouts" },
  },
  {
    path: "braid.context.toolResultSizeCap.enabled",
    type: "boolean",
    description: "Capture-time cap: oversized tool results downscaled (images) or stubbed.",
    read: { file: settingsReader("context-lifecycle-settings"), line: 85, evidence: "readSettings().braid?.context?.toolResultSizeCap" },
    mech: { const: "TOOL_RESULT_SIZE_CAP_DEFAULTS", prop: "enabled" },
  },
  {
    path: "braid.context.toolResultSizeCap.maxChars",
    type: "number",
    description: "Size above which a captured tool result is downscaled (images) or stubbed.",
    read: { file: settingsReader("context-lifecycle-settings"), line: 85, evidence: "readSettings().braid?.context?.toolResultSizeCap" },
    mech: { const: "TOOL_RESULT_SIZE_CAP_DEFAULTS", prop: "maxChars" },
  },
  {
    path: "braid.context.imageAge.enabled",
    type: "boolean",
    description: "Age-out of image blocks: an aged image becomes a pointer to its file.",
    read: { file: settingsReader("context-lifecycle-settings"), line: 163, evidence: "readSettings().braid?.context?.imageAge" },
    mech: { const: "IMAGE_AGE_DEFAULTS", prop: "enabled" },
  },
  {
    path: "braid.context.imageAge.turns",
    type: "integer",
    description: "Tool results after which an image block becomes a pointer to its file.",
    read: { file: settingsReader("context-lifecycle-settings"), line: 163, evidence: "readSettings().braid?.context?.imageAge" },
    mech: { const: "IMAGE_AGE_DEFAULTS", prop: "turns" },
  },
  {
    path: "braid.context.contextAutoCompact.enabled",
    type: "boolean",
    description: "Usage-driven auto-arm of a deterministic slide compaction.",
    read: { file: settingsReader("context-lifecycle-settings"), line: 256, evidence: "readSettings().braid?.context?.contextAutoCompact" },
    mech: { const: "AUTO_COMPACT_DEFAULTS", prop: "enabled" },
  },
  {
    path: "braid.context.contextAutoCompact.armPercent",
    type: "number",
    description: "Usage percent at or above which an observation counts toward arming.",
    read: { file: settingsReader("context-lifecycle-settings"), line: 256, evidence: "readSettings().braid?.context?.contextAutoCompact" },
    mech: { const: "AUTO_COMPACT_DEFAULTS", prop: "armPercent" },
  },
  {
    path: "braid.context.contextAutoCompact.confirmTicks",
    type: "integer",
    description: "Consecutive above-threshold observations required before arming.",
    read: { file: settingsReader("context-lifecycle-settings"), line: 256, evidence: "readSettings().braid?.context?.contextAutoCompact" },
    mech: { const: "AUTO_COMPACT_DEFAULTS", prop: "confirmTicks" },
  },
  ...staleOffloadRows(),
  ...emergencyOffloadRows(),
  {
    path: "braid.context.presendGuard.enabled",
    type: "boolean",
    description: "Pre-send shrink guard against a model's context window.",
    read: {
      file: "packages/providers/presend-guard.ts",
      line: 102,
      evidence: "raw?.braid?.context?.presendGuard?.enabled",
    },
    mech: { const: "PRESGUARD_DEFAULT_ENABLED", prop: null },
  },
  {
    path: "braid.session.terminalBreaker.threshold",
    type: "integer",
    description: "Terminal-class errors before timer wakes stop starting turns.",
    read: { file: settingsReader("wake-settings"), line: 121, evidence: "readSettings().braid?.session?.terminalBreaker" },
    mech: { const: "TERMINAL_BREAKER_DEFAULT_THRESHOLD", prop: null },
  },
  {
    path: "braid.session.routeBreaker.threshold",
    type: "integer",
    description:
      "Provider failures since the last successful call before self-started turns park.",
    read: { file: settingsReader("wake-settings"), line: 225, evidence: "readSettings().braid?.session?.routeBreaker" },
    mech: { const: "ROUTE_BREAKER_DEFAULT_THRESHOLD", prop: null },
  },
  {
    path: "braid.session.routeBreaker.floorMs",
    type: "number",
    description:
      "Cadence of the one self-started turn released while the route latch stays open (ms).",
    read: { file: settingsReader("wake-settings"), line: 225, evidence: "readSettings().braid?.session?.routeBreaker" },
    mech: { const: "ROUTE_BREAKER_DEFAULT_FLOOR_MS", prop: null },
  },
  {
    path: "braid.skills.ranking",
    type: "string",
    description:
      "Tier policy for the list_skills relevance ranking (keyword; auto/model reserved).",
    read: { file: settingsReader("skills-prompt-settings"), line: 43, evidence: "readSettings().braid?.skills?.ranking" },
    mech: { const: "SKILLS_RANKING_DEFAULT", prop: null },
  },
  {
    path: "braid.skills.inform",
    type: "string",
    description:
      "At-use line after a completed call in a family a skill's governs: declaration names (off; inform enables).",
    read: { file: settingsReader("skills-prompt-settings"), line: 78, evidence: "readSettings().braid?.skills?.inform" },
    mech: { const: "SKILLS_INFORM_DEFAULT", prop: null },
  },
  {
    path: "braid.prompt.codemodeCompact",
    type: "boolean",
    description:
      "In codemode only mode, shorten the codemode section's tool declarations to name + one-line purpose; api() answers the full signature.",
    read: {
      file: settingsReader("skills-prompt-settings"),
      line: 117,
      evidence: "readSettings().braid?.prompt?.codemodeCompact",
    },
    mech: { const: "CODEMODE_COMPACT_DEFAULT", prop: null },
  },
  {
    path: "braid.telegram.sendMaxChars",
    type: "number",
    description: "Default cap for telegram_send plain text.",
    read: {
      file: "packages/telegram/src/lib/telegram-settings.ts",
      line: 72,
      evidence: "telegram?.sendMaxChars",
    },
    mech: { const: "DEFAULT_SEND_MAX_CHARS", prop: null },
  },
  {
    path: "braid.telegram.notifyMaxChars",
    type: "number",
    description: "Craft target + guard for turn-end notifications.",
    read: {
      file: "packages/telegram/src/lib/telegram-settings.ts",
      line: 73,
      evidence: "notifyMaxChars: sanitizeCap(",
    },
    mech: { const: "DEFAULT_NOTIFY_MAX_CHARS", prop: null },
  },
  {
    path: "braid.telegram.pollerAutoStart",
    type: ["boolean", "array"],
    description:
      "Working directories that start the inbound poller by themselves: true everywhere, an array of absolute cwds those only, anything else nowhere; matching is exact.",
    read: {
      file: "packages/telegram/src/lib/telegram-settings.ts",
      line: 122,
      evidence: "parsed?.braid?.telegram?.pollerAutoStart",
    },
    mech: { const: "DEFAULT_POLLER_AUTO_START", prop: null },
  },
  ...networkMonitorRows(),
  ...outageRows(),
  {
    path: "braid.providers.probeFreshnessMs",
    type: "number",
    description:
      "How long a recorded route death or probe verdict stays in force; 0 or a negative value is the explicit off switch.",
    read: {
      file: "packages/providers/ring-lifecycle-settings.ts",
      line: 192,
      evidence: "resolveProbeFreshnessMs(providers?.probeFreshnessMs)",
    },
    mech: { const: "DEFAULT_PROBE_FRESHNESS_MS", prop: null },
  },
  ...voiceTtsRows(),
];

function staleOffloadRows() {
  const prefix = "braid.context.staleToolResultOffload";
  const fields = [
    ["enabled", "boolean", "Age/size offload of stale large tool results; OFF unless opted in."],
    ["minChars", "number", "Minimum result size (chars) to be eligible."],
    ["stalenessTurns", "integer", "Minimum age (tool results since) to be eligible."],
    ["keepRecentTurns", "integer", "Never touch the last N tool results."],
    ["maxOffloadCharsPerRun", "number", "Per-LLM-call offload budget."],
  ];
  return fields.map(([leaf, type, description]) => ({
    path: `${prefix}.${leaf}`,
    type,
    description,
    read: {
      file: settingsReader("context-offload-settings"),
      line: 137,
      evidence: "readSettings().braid?.context?.staleToolResultOffload",
    },
    mech: { const: "STALE_TOOL_RESULT_OFFLOAD_DEFAULTS", prop: leaf },
  }));
}

function emergencyOffloadRows() {
  const prefix = "braid.context.contextEmergencyOffload";
  const fields = [
    ["enabled", "boolean", "On a 413, shrink the largest tool results and retry once."],
    ["minChars", "number", "Size floor (chars) for emergency eligibility."],
    ["maxCharsPerRun", "number", "Per-run offload budget."],
    ["keepRecentTurns", "integer", "Keep the latest tool result visible in an emergency."],
  ];
  return fields.map(([leaf, type, description]) => ({
    path: `${prefix}.${leaf}`,
    type,
    description,
    read: {
      file: settingsReader("context-offload-settings"),
      line: 243,
      evidence: "readSettings().braid?.context?.contextEmergencyOffload",
    },
    mech: { const: "CONTEXT_EMERGENCY_OFFLOAD_DEFAULTS", prop: leaf },
  }));
}

function networkMonitorRows() {
  const prefix = "braid.contrib.networkMonitor";
  const fields = [
    ["client", "string", "Tunnel client the tools act on (v2raytun | happ | incy)."],
    ["profileName", "string", "NE profile name override for the probe (empty = the client adapter's own)."],
    ["reachabilityUrl", "string", "URL the probe fetches to decide reachability."],
    ["curlTimeoutSecs", "number", "Per-probe curl timeout."],
    ["disconnectDelayMs", "number", "Delay between detecting a drop and declaring it."],
    ["connectTimeoutMs", "number", "Timeout for the reconnect attempt."],
    ["pollIntervalMs", "number", "Tunnel-state poll interval."],
    ["cooldownMs", "number", "Cooldown between reconnect actions."],
    ["autoReconnect", "boolean", "Reconnect automatically when the tunnel is down."],
    ["autoWatch", "boolean", "Watch the tunnel state without an explicit trigger."],
    ["probeIntervalMs", "number", "Background probe interval."],
    ["maxAttemptsPerOutage", "number", "Reconnect attempts before an outage escalates."],
    ["reconnectCooldownMs", "number", "Cooldown after a successful reconnect."],
    ["outageThreshold", "number", "Consecutive failed probes before the watcher toggles the tunnel."],
    ["logFile", "string", "Append-only log file for watcher lines (empty = off)."],
  ];
  return fields.map(([leaf, type, description]) => ({
    path: `${prefix}.${leaf}`,
    type,
    description,
    read: {
      file: "packages/contrib/network-monitor/settings.ts",
      line: 83,
      evidence: "parsed.braid?.contrib?.networkMonitor",
    },
    mech: { const: "DEFAULTS", prop: leaf },
  }));
}

/**
 * `braid.providers.outage`: the reader's settings names differ from the config
 * object's field names (`failures` → `failureThreshold`, `windowMs` →
 * `failureWindowMs`, `stallMs` → `stallThresholdMs`), so each row maps its
 * path to the constant field that supplies its default.
 */
function outageRows() {
  const prefix = "braid.providers.outage";
  const fields = [
    ["enabled", "boolean", "enabled", "Master switch; false makes the outage watcher an inert no-op."],
    ["failures", "integer", "failureThreshold", "Consecutive connectivity failures needed to open the breaker."],
    ["windowMs", "number", "failureWindowMs", "The failure streak must fit inside this window (ms), else it restarts."],
    ["probeIntervalMs", "number", "probeIntervalMs", "Probe cadence while open; also the half-open cooldown for real calls."],
    ["probeTimeoutMs", "number", "probeTimeoutMs", "One probe attempt must answer within this budget (ms)."],
    ["stallMs", "number", "stallThresholdMs", "A session failing for at least this long gets one stall line."],
    ["notifyFloorMs", "number", "notifyFloorMs", "Per-route per-status floor for the machine-global notify record (ms)."],
  ];
  return fields.map(([leaf, type, prop, description]) => ({
    path: `${prefix}.${leaf}`,
    type,
    description,
    read: {
      file: "packages/providers/outage-watch/config.ts",
      line: 108,
      evidence: "?.braid?.providers?.outage",
    },
    mech: { const: "DEFAULT_OUTAGE_CONFIG", prop },
  }));
}

/**
 * `braid.telegram.tts`: `source` and `rate` are mechanical against the tts
 * module's own constants. `voices` is an overlay: its default is a nested
 * object the extractor does not flatten, so the three built-in voices are
 * stated once in the description rather than restated per language row.
 */
function voiceTtsRows() {
  const prefix = "braid.telegram.tts";
  const read = { file: "packages/telegram/src/lib/tts.ts", line: 156, evidence: "parsed?.braid?.telegram?.tts" };
  return [
    {
      path: `${prefix}.source`,
      type: "string",
      enum: ["edge-tts", "edge-tts+say", "say", "none"],
      description:
        'Synthesis source: "edge-tts" (default), "edge-tts+say" (macOS say only after the edge attempts run out), "say" alone, or "none" (voice:true is refused, never downgraded to text).',
      read,
      mech: { const: "DEFAULT_VOICE_TTS", prop: "source" },
    },
    {
      path: `${prefix}.rate`,
      type: "string",
      description: 'edge-tts rate, e.g. "+20%"; a value outside the sign+digits+% shape falls back to the default.',
      read,
      mech: { const: "DEFAULT_TTS_RATE", prop: null },
    },
    {
      path: `${prefix}.voices`,
      type: "object",
      default: null,
      description:
        "Per-language voice override (ru/en/he); an unset key keeps its built-in voice (ru-RU-DmitryNeural, en-US-GuyNeural, he-IL-AvriNeural).",
      read,
    },
  ];
}

