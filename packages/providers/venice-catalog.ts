// venice-catalog.ts — Venice model catalog seam (bundled default + userland override).
//
// A Venice model catalog snapshot (generated from Venice's public /models API
// by scripts/generate-model-snapshots.mjs, with family compat overlays) ships
// inside this package, so both Venice-backed routes (`agent-zero` and
// `venice-direct`) register out of the box with no userland file.
//
// An optional userland catalog file ($VENICE_CATALOG_FILE, else
// ~/.pi/agent/venice-models.json) overrides the bundled model list when it
// exists and is well-formed. `loadVeniceCatalog` is the strict file reader
// (null on absent/malformed); `resolveVeniceCatalog` is the runtime resolver
// that falls back to the bundled catalog and reports a diagnostic when a
// present userland file is malformed, never skipping registration silently.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { piAgentDir } from "./state-paths";
import { VENICE_MODELS_SNAPSHOT } from "./venice-models-snapshot";

// The SDK's ProviderModelConfig is a discriminated union (chat | image |
// classifier). The catalog holds chat models, and that is the variant whose
// fields the route registration reads (reasoning, thinkingLevelMap,
// contextWindow, maxTokens, compat). Extract picks the variant out of the
// SDK's own union, so those fields are never restated here.
export type ChatModelConfig = Extract<ProviderModelConfig, { type?: "chat" }>;

export interface VeniceCatalog {
  baseUrl: string;
  models: ChatModelConfig[];
}

export function defaultVeniceCatalogPath(): string {
  if (process.env.VENICE_CATALOG_FILE !== undefined) {
    return process.env.VENICE_CATALOG_FILE;
  }
  const dir = piAgentDir();
  return dir
    ? join(dir, "venice-models.json")
    : join(homedir(), ".pi", "agent", "venice-models.json");
}

export function loadVeniceCatalog(filePath?: string): VeniceCatalog | null {
  const p = filePath ?? defaultVeniceCatalogPath();
  if (!existsSync(p)) return null;
  try {
    const raw = JSON.parse(readFileSync(p, "utf8"));
    if (
      !raw ||
      typeof raw !== "object" ||
      typeof raw.baseUrl !== "string" ||
      !raw.baseUrl.startsWith("https://") ||
      !Array.isArray(raw.models)
    ) {
      return null;
    }
    const models = raw.models.filter(
      (m: unknown): m is ChatModelConfig =>
        !!m &&
        typeof m === "object" &&
        typeof (m as { id?: unknown }).id === "string",
    );
    return models.length > 0 ? { baseUrl: raw.baseUrl, models } : null;
  } catch {
    return null;
  }
}

/**
 * Public Agent Zero LLM gateway base URL. Reachable without credentials
 * (`GET /v1/models` returns 200); overridden per route, by `AGENT_ZERO_BASE_URL`,
 * or by a userland `venice-models.json` `baseUrl`.
 */
export const AGENT_ZERO_DEFAULT_BASE_URL = "https://llm.agent-zero.ai/v1";

export interface ResolvedVeniceCatalog {
  catalog: VeniceCatalog;
  source: "userland" | "bundled";
  /** Set when a present userland file could not be used and bundled models took over. */
  diagnostic?: string;
}

/**
 * The catalog both Venice-backed providers serve: userland file when present
 * and valid, otherwise the bundled snapshot. Never returns an empty model
 * list, so a fresh install always has Venice models to register.
 */
export function resolveVeniceCatalog(): ResolvedVeniceCatalog {
  const p = defaultVeniceCatalogPath();
  if (existsSync(p)) {
    const loaded = loadVeniceCatalog(p);
    if (loaded) return { catalog: loaded, source: "userland" };
    return {
      catalog: {
        baseUrl: AGENT_ZERO_DEFAULT_BASE_URL,
        models: VENICE_MODELS_SNAPSHOT,
      },
      source: "bundled",
      diagnostic:
        `venice catalog file ${p} is missing a valid https baseUrl or non-empty models list; ` +
        `using the bundled Venice model catalog instead`,
    };
  }
  return {
    catalog: {
      baseUrl: AGENT_ZERO_DEFAULT_BASE_URL,
      models: VENICE_MODELS_SNAPSHOT,
    },
    source: "bundled",
  };
}

function trimBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

/**
 * Effective gateway base URL for the `agent-zero` route, first match wins:
 * `route.baseUrl` > `AGENT_ZERO_BASE_URL` env > userland `venice-models.json`
 * `baseUrl` (only when `userlandGatewayBaseUrl` is supplied, i.e. from a valid
 * userland catalog) > `AGENT_ZERO_DEFAULT_BASE_URL`.
 */
export function resolveAgentZeroBaseUrl(
  routeBaseUrl?: string,
  userlandGatewayBaseUrl?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  for (const candidate of [
    routeBaseUrl,
    env.AGENT_ZERO_BASE_URL,
    userlandGatewayBaseUrl,
  ]) {
    if (typeof candidate === "string" && candidate.trim()) {
      return trimBaseUrl(candidate);
    }
  }
  return AGENT_ZERO_DEFAULT_BASE_URL;
}
