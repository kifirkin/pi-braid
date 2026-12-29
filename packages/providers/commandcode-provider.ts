/**
 * Built-in Command Code route (`commandcode`).
 *
 * Command Code's Provider API speaks three wire protocols pi-ai already
 * implements natively (`openai-completions`, `openai-responses`,
 * `anthropic-messages`) on one public base URL. Because this package builds
 * and registers the provider itself, its auth comes straight from a key ring
 * (`COMMAND_CODE_API_KEY_P0..P9` with bare `COMMAND_CODE_API_KEY` fallback) —
 * every request resolves its key through the ring, so a spent key walks to
 * the next one instead of pinning `_P0` forever.
 *
 * Coexistence: when `pi-commandcode-provider` is explicitly listed in the
 * user's `packages` in settings.json, that extension owns `commandcode` (it
 * brings OAuth `/login` and its custom transport). In that case this module
 * steps aside and the generic foreign-route env bridge applies, unchanged.
 *
 * Layering: constants, pure model-config mapping and settings predicates
 * only. No runtime pi-ai import, so offline unit tests compile and load this
 * module with CJS tsc like venice-direct.ts. index-registration.ts binds the
 * wire APIs and `createProvider`.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ChatModelConfig } from "./venice-catalog";
import { piAgentDir } from "./state-paths";
import { COMMAND_CODE_MODELS_SNAPSHOT } from "./commandcode-models-snapshot";

export type CommandCodeWireApi =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages";

/** One entry of the shipped Command Code model snapshot. */
export interface CommandCodeModelSpec {
  id: string;
  name: string;
  api: CommandCodeWireApi;
  reasoning: boolean;
  supportsReasoningEffort: boolean;
  thinkingLevelMap?: ChatModelConfig["thinkingLevelMap"];
  input: ("text" | "image")[];
  contextWindow: number;
  maxTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    tiers?: readonly {
      inputTokensAbove: number;
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
    }[];
  };
}

/** Stable provider id (matches the upstream provider extension's id). */
export const COMMAND_CODE_ID = "commandcode";

/** Default env prefix for this route's key ring. */
export const COMMAND_CODE_KEY_PREFIX = "COMMAND_CODE_API_KEY";

/** Public Command Code Provider API base. */
export const COMMAND_CODE_BASE_URL = "https://api.commandcode.ai/provider/v1";

/** Package name whose presence in settings `packages` owns `commandcode`. */
export const EXTERNAL_COMMAND_CODE_PACKAGE = "pi-commandcode-provider";

/** Trim trailing slashes so per-wire base URLs never double the separator. */
export function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/g, "");
}

/**
 * Effective API base for a `commandcode` route: `route.baseUrl` first, then
 * `COMMANDCODE_API_BASE` env, then Command Code's public Provider API base.
 */
export function resolveCommandCodeBaseUrl(
  routeBaseUrl?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromRoute = routeBaseUrl?.trim();
  if (fromRoute) return stripTrailingSlashes(fromRoute);
  const fromEnv = env.COMMANDCODE_API_BASE?.trim();
  if (fromEnv) return stripTrailingSlashes(fromEnv);
  return COMMAND_CODE_BASE_URL;
}

/**
 * Per-wire base URL. pi-ai's `openai-completions` and `openai-responses` append
 * `/chat/completions` and `/responses` to the base directly, while the official
 * Anthropic SDK (`anthropic-messages`) appends `/v1/messages` itself, so an API
 * base ending in `/v1` drops that suffix on the Anthropic wire.
 */
export function commandCodeBaseUrlForWire(
  apiBase: string,
  wire: CommandCodeWireApi,
): string {
  const normalized = stripTrailingSlashes(apiBase);
  if (wire !== "anthropic-messages") return normalized;
  return normalized.endsWith("/v1") ? normalized.slice(0, -3) : normalized;
}

/**
 * Wire compatibility flags pi-ai's own streams read. Mirrors the Provider
 * API's accepted options per endpoint (no `developer` role, `max_tokens` on
 * chat completions, no session-id header tricks beyond pi-ai's own
 * session-affinity headers). Extra host passthrough flags are cast onto the
 * config compat type, as upstream does.
 */
function commandCodeCompat(spec: {
  api: CommandCodeWireApi;
  reasoning: boolean;
  supportsReasoningEffort: boolean;
}): ChatModelConfig["compat"] {
  if (spec.api === "openai-responses") {
    return {
      supportsDeveloperRole: false,
      supportsLongCacheRetention: false,
    } as ChatModelConfig["compat"];
  }
  if (spec.api === "anthropic-messages") {
    return {
      sendSessionAffinityHeaders: true,
      supportsEagerToolInputStreaming: false,
      supportsLongCacheRetention: false,
      supportsCacheControlOnTools: false,
      supportsToolReferences: false,
      ...(spec.reasoning ? { forceAdaptiveThinking: true } : {}),
    } as ChatModelConfig["compat"];
  }
  return {
    sendSessionAffinityHeaders: true,
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsReasoningEffort: spec.supportsReasoningEffort,
    replayReasoningContent: spec.reasoning,
    maxTokensField: "max_tokens",
  } as ChatModelConfig["compat"];
}

/** Convert shipped Command Code specs into provider model configs for a base URL. */
export function commandCodeModelConfigs(
  specs: readonly CommandCodeModelSpec[] = COMMAND_CODE_MODELS_SNAPSHOT,
  apiBase: string = COMMAND_CODE_BASE_URL,
): ChatModelConfig[] {
  return specs.map((spec) => {
    const { tiers, ...rates } = spec.cost;
    return {
      id: spec.id,
      name: spec.name,
      api: spec.api as ChatModelConfig["api"],
      baseUrl: commandCodeBaseUrlForWire(apiBase, spec.api),
      reasoning: spec.reasoning,
      ...(spec.thinkingLevelMap
        ? { thinkingLevelMap: spec.thinkingLevelMap }
        : {}),
      input: [...spec.input],
      contextWindow: spec.contextWindow,
      maxTokens: spec.maxTokens,
      cost: {
        ...rates,
        ...(tiers ? { tiers: tiers.map((t) => ({ ...t })) } : {}),
      },
      compat: commandCodeCompat(spec),
    };
  });
}

/**
 * Whether `packages` in settings.json explicitly lists an external
 * `pi-commandcode-provider` package (`npm:pi-commandcode-provider[@version]`,
 * or a local path / git source naming it). Pure, for offline tests.
 */
export function hasExternalCommandCodePackage(packages: unknown): boolean {
  if (!Array.isArray(packages)) return false;
  return packages.some((entry) => {
    if (typeof entry !== "string") return false;
    const value = entry.trim();
    if (!value) return false;
    if (
      value === EXTERNAL_COMMAND_CODE_PACKAGE ||
      value.startsWith(`${EXTERNAL_COMMAND_CODE_PACKAGE}@`)
    ) {
      return true;
    }
    const npmSpec = `npm:${EXTERNAL_COMMAND_CODE_PACKAGE}`;
    if (value === npmSpec || value.startsWith(`${npmSpec}@`)) return true;
    const normalized = value.replace(/\\/g, "/").replace(/\/+$/, "");
    const base = normalized.split("/").pop() ?? "";
    return base === EXTERNAL_COMMAND_CODE_PACKAGE;
  });
}

/**
 * Read settings.json's `packages` array from pi's agent directory (honoring
 * `PI_CODING_AGENT_DIR`). Missing/unreadable file yields undefined — never throws.
 */
export function readSettingsPackages(
  agentDir: string | null = piAgentDir(),
): unknown {
  if (!agentDir) return undefined;
  try {
    const file = join(agentDir, "settings.json");
    if (!existsSync(file)) return undefined;
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as {
      packages?: unknown;
    };
    return parsed?.packages;
  } catch {
    return undefined;
  }
}
