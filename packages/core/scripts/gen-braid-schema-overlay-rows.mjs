/**
 * gen-braid-schema-overlay-rows.mjs — the overlay rows (existence-checked
 * rows whose defaults are not mechanically extractable) and the row-path list
 * the coverage arm reads.
 */

import { CORE, settingsReader } from "./gen-braid-schema-readers.mjs";
import { MECHANICAL_ROWS } from "./gen-braid-schema-mechanical-rows.mjs";

/**
 * Overlay rows: keys whose default is not a mechanically extractable literal.
 * `default` is the documented built-in value (null = no literal default; the
 * effective default is derived or unset). Every row is existence-checked: the
 * named source line must literally contain the evidence text.
 */
export const OVERLAY_ROWS = [
  {
    path: "braid.suppressNudges",
    type: "boolean",
    default: false,
    description: "Disable all braid cognitive nudges (enforcement, heartbeat, feedback).",
    read: { file: settingsReader("core-settings"), line: 32, evidence: "settings.braid?.suppressNudges" },
  },
  {
    path: "braid.prompt.catalogFirstSentence",
    type: "boolean",
    default: false,
    description:
      "Render each skills-catalog row as its first sentence only; the read path, the pointer rule and the mechanical trigger stay whole. Off renders the section unchanged.",
    read: {
      file: settingsReader("skills-prompt-settings"),
      line: 127,
      evidence: "readSettings().braid?.prompt?.catalogFirstSentence === true",
    },
  },
  {
    path: "braid.prompt.toolsGuidanceCompact",
    type: "boolean",
    default: false,
    description:
      "Render each Available tools row at most half its resolved length, one row per tool; the tool name is never cut. Off renders the inventory unchanged.",
    read: {
      file: settingsReader("skills-prompt-settings"),
      line: 132,
      evidence: "readSettings().braid?.prompt?.toolsGuidanceCompact === true",
    },
  },
  {
    path: "braid.enforcement.nudgeConfigs",
    type: "object",
    default: {},
    description: "Per-nudge-type overrides, validated by the NudgeManager.",
    read: { file: settingsReader("core-settings"), line: 55, evidence: "settings.braid?.enforcement?.nudgeConfigs" },
  },
  {
    path: "braid.memory.writeGate.sites",
    type: "object",
    default: {},
    description: "Per-writer opt-out; unknown site keys are dropped (all sites gated).",
    read: {
      file: `${CORE}/src/lib/memory/write-quality.ts`,
      line: 84,
      evidence: "sites: Partial<Record<WriteGateSite, boolean>>;",
    },
  },
  {
    path: "braid.context.contextLimitTokens",
    type: "number",
    default: null,
    description:
      "Effective window braid computes with (unset falls through to the provider window).",
    read: { file: settingsReader("context-window-settings"), line: 68, evidence: "readSettings().braid?.context?.contextLimitTokens" },
  },
  {
    path: "braid.session.terminalBreaker.enabled",
    type: "boolean",
    default: true,
    description: "Terminal-error wake breaker; false disables the gate entirely.",
    read: { file: settingsReader("wake-settings"), line: 121, evidence: "readSettings().braid?.session?.terminalBreaker" },
  },
  {
    path: "braid.session.routeBreaker.enabled",
    type: "boolean",
    default: true,
    description: "Route-failure wake breaker; false makes the whole breaker inert.",
    read: { file: settingsReader("wake-settings"), line: 225, evidence: "readSettings().braid?.session?.routeBreaker" },
  },
  {
    path: "braid.providers.fallback",
    type: "object",
    default: null,
    description: "Legacy fallback provider/model on a ring death; inert when routes are set.",
    read: {
      file: "packages/providers/ring-lifecycle-settings.ts",
      line: 212,
      evidence: "resolveFallbackConfig(providers.fallback)",
    },
  },
  {
    path: "braid.providers.lastResort",
    type: "object",
    default: {},
    description: "Legacy source→leg provider map for dead rings; inert when routes are set.",
    read: {
      file: "packages/providers/ring-lifecycle-settings.ts",
      line: 214,
      evidence: "resolveLastResortMap(providers.lastResort)",
    },
  },
  {
    path: "braid.providers.routes",
    type: "array",
    default: null,
    description: "Ordered provider route table; the only registration-order source when set.",
    read: {
      file: "packages/providers/ring-lifecycle-settings.ts",
      line: 205,
      evidence: '"routes" in providers',
    },
  },
  {
    path: "braid.providers.modelFallback",
    type: "array",
    default: null,
    description: "Ordered model ids the key-class walk may move a turn to when no route serves the dead turn's model id; absent means the walk behaves as without the feature.",
    read: {
      file: "packages/providers/ring-lifecycle-settings.ts",
      line: 91,
      evidence: "modelFallback: readonly string[]",
    },
  },
  {
    path: "braid.providers.chains",
    type: "array",
    default: null,
    description: "Ordered model fallback chains; each valid chain registers a braid/<name> virtual model whose order is preference.",
    read: {
      file: "packages/providers/ring-lifecycle-settings.ts",
      line: 208,
      evidence: "resolveModelChains(providers?.chains)",
    },
  },
  {
    path: "braid.modules",
    type: "object",
    default: null,
    description: "Per-extension-ref enable/disable overlay (manifest defaults when unset).",
    read: { file: `${CORE}/src/loader/loader.ts`, line: 342, evidence: "modules ?? {}" },
  },
  {
    path: "braid.contrib",
    type: "object",
    default: null,
    description: "Extension toggles and per-extension config.",
    read: { file: "packages/contrib/index.ts", line: 98, evidence: "parsed.braid?.contrib" },
  },
  {
    path: "braid.contrib._global.enabled",
    type: "array",
    default: null,
    description: "Cross-extension tool enable list (all tools when unset).",
    read: {
      file: `${CORE}/src/lib/config/per-tool-settings.ts`,
      line: 189,
      evidence: 'const GLOBAL_KEY = "_global";',
    },
  },
  {
    path: "braid.contrib.<ext>.enabled",
    type: "array",
    default: null,
    description: "Per-tool enable list for one extension (all tools when unset).",
    read: {
      file: `${CORE}/src/lib/config/per-tool-settings.ts`,
      line: 145,
      evidence: "settings.braid?.contrib?.[extensionName]",
    },
    wildcard: true,
  },
  {
    path: "braid.contrib.browserAdvanced",
    type: "boolean",
    default: false,
    description: "Opt in to the heavy browser tools (off by default).",
    read: {
      file: "packages/contrib/browser/settings.ts",
      line: 29,
      evidence: "parsed.braid?.contrib?.browserAdvanced === true",
    },
  },
  {
    path: "braid.contrib.pathSecurity",
    type: ["boolean", "object"],
    default: true,
    description: "Path guard; false disables the extension, an object tunes it.",
    read: {
      file: "packages/contrib/path-security/index.ts",
      line: 79,
      evidence: "parsed.braid?.contrib?.pathSecurity",
    },
  },
  {
    path: "braid.contrib.pathSecurity.block",
    type: "boolean",
    default: false,
    description: "Hard-block dangerous paths instead of warn-and-allow.",
    read: {
      file: "packages/contrib/path-security/index.ts",
      line: 87,
      evidence: "block: (ps as { block?: boolean }).block === true",
    },
  },
  {
    path: "braid.contrib.rateLimiter",
    type: "object",
    default: null,
    description: "LLM request/token ceilings. Canonical camelCase key.",
    read: {
      file: "packages/contrib/rate-limiter/settings.ts",
      line: 59,
      evidence: "const canonical = contrib[CANONICAL_KEY];",
    },
  },
  {
    path: "braid.contrib.rate-limiter",
    type: "object",
    default: null,
    description: "Deprecated alias for braid.contrib.rateLimiter (removed after this release).",
    read: {
      file: "packages/contrib/rate-limiter/settings.ts",
      line: 61,
      evidence: "const deprecated = contrib[DEPRECATED_KEY];",
    },
  },
  {
    path: "braid.contrib.rateLimiter.rpm",
    type: "number",
    default: 30,
    description: "Global requests-per-minute ceiling.",
    read: {
      file: "packages/contrib/rate-limiter/settings.ts",
      line: 34,
      evidence: "default: { rpm: 30, tpm: 500_000 },",
    },
  },
  {
    path: "braid.contrib.rateLimiter.tpm",
    type: "number",
    default: 500000,
    description: "Global tokens-per-minute ceiling.",
    read: {
      file: "packages/contrib/rate-limiter/settings.ts",
      line: 34,
      evidence: "default: { rpm: 30, tpm: 500_000 },",
    },
  },
  {
    path: "braid.contrib.observatory",
    type: ["boolean", "object"],
    default: null,
    description: "Observatory extension toggle and config.",
    read: {
      file: "packages/contrib/observatory/index.ts",
      line: 69,
      evidence: "parsed.braid?.contrib?.observatory",
    },
  },
  {
    path: "braid.contrib.observatory.record",
    type: "boolean",
    default: false,
    description: "Persist observatory events to disk (opt-in).",
    read: {
      file: "packages/contrib/observatory/index.ts",
      line: 72,
      evidence: "return { enabled: true, record: false, maxEvents: MAX_EVENTS_PER_SESSION };",
    },
  },
  {
    path: "braid.contrib.networkMonitor",
    type: ["boolean", "object"],
    default: true,
    description: "Tunnel watch/reconnect probe; false disables, an object tunes it.",
    read: {
      file: "packages/contrib/network-monitor/settings.ts",
      line: 83,
      evidence: "parsed.braid?.contrib?.networkMonitor",
    },
  },
  {
    path: "braid.telegram.pauseStateFile",
    type: "string",
    default: null,
    description: "Override the Telegram pause-state file location (built-in path when unset).",
    read: {
      file: "packages/telegram/src/lib/pause-control-state.ts",
      line: 41,
      evidence: "parsed?.braid?.telegram?.pauseStateFile",
    },
  },
];

/**
 * Every row path this derivation carries (mechanical then overlay, row order).
 * The coverage arm in check-braid-schema.mjs reads this list rather than the
 * rendered artifact: the row set is the claim under test, and the artifact is
 * only its serialization (the freshness arm pins the two together).
 */
export function braidRowPaths(rows) {
  const mechanical = rows?.mechanical ?? MECHANICAL_ROWS;
  const overlay = rows?.overlay ?? OVERLAY_ROWS;
  return [...mechanical, ...overlay].map((r) => r.path);
}

