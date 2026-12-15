// Shared helpers for the memory tool's action handlers: limit normalization,
// the since/until filter parser, relevance-reason annotation, the
// three-memory-stores lookup, the logger, and the argument bundle each handler
// receives.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CognitiveMemory } from "../../../lib/memory/index.js";
import { deriveProjectIdFromCwd } from "../../../lib/memory/past-insights.js";
import { getExtensionState } from "../../../lib/state/extension-state.js";
import { createLogger } from "../../../lib/core/logger.js";
import type { MemoryStoresState } from "../three-memory-stores/index.js";
import { createMemoryStoresState } from "../three-memory-stores/index.js";
import type { MemoryToolParams } from "./memory-tool-schema.js";

export const log = createLogger("memory-agent-bridge/memory-tool");

/** Arguments every memory action handler receives from createMemoryTool. */
export interface MemoryToolArgs {
  memory: CognitiveMemory;
  initPromise: Promise<void> | null;
  params: MemoryToolParams;
  limit: number | undefined;
  ctx: ExtensionContext | undefined;
}

/**
 * Read an optional limit selector. The framework's argument validation
 * converts a blank string to 0 for `Type.Optional(Type.Number())` and the
 * converted value passes validation, so the handler cannot tell a blank from a
 * typed 0. 0 is never a usable limit (`slice(0, 0)`) so a non-positive or
 * non-finite value is read as absent and the documented default applies.
 */
export function positiveLimit(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** How many retired (superseded) rows a recall answer names in its note. */
export const RETIRED_SHOWN = 3;

// Recency filtering helpers

/** Parse a since/until value into a Unix timestamp (ms), or undefined if invalid. */
export function parseTimeFilter(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const iso = Date.parse(value);
  if (!isNaN(iso)) return iso;
  const relMatch = value.match(/^(\d+)([hdm])$/);
  if (relMatch) {
    const num = parseInt(relMatch[1], 10);
    const unit = relMatch[2];
    const multipliers: Record<string, number> = { h: 3_600_000, d: 86_400_000, m: 60_000 };
    return Date.now() - num * (multipliers[unit] ?? 0);
  }
  return undefined;
}

/** Build a human-readable relevance_reason string with boost factors. */
export function relevanceReason(r: {
  memory: { type: string; tags: string[]; utility: number; timestamp: number; accessCount: number };
  relevance: number;
  currentProject?: string;
}): string {
  const parts: string[] = [];
  const ageMs = Date.now() - r.memory.timestamp;
  if (ageMs < 86_400_000) parts.push("fresh");
  if (r.relevance > 0.8) parts.push("high-match");
  else if (r.relevance > 0.4) parts.push("moderate-match");
  else parts.push("low-match");
  if (r.memory.utility > 0.7) parts.push("high-utility");
  if (
    r.currentProject &&
    r.memory.tags.some((t) => t.includes(deriveProjectIdFromCwd(r.currentProject!)))
  ) {
    parts.push("same-project");
  }
  if (r.memory.accessCount > 5) parts.push("frequent");
  if (r.memory.type === "error" || r.memory.type === "goal") {
    parts.push("operational");
  }
  if (r.memory.tags.length > 0) parts.push(`tagged:${r.memory.tags.slice(0, 2).join(",")}`);
  return parts.join(", ");
}

/** Returns the three-memory-stores state, or null if unavailable. */
export function getThreeMem(ctx: ExtensionContext | undefined): MemoryStoresState | null {
  if (!ctx) return null;
  try {
    return getExtensionState<MemoryStoresState>(
      ctx,
      "three-memory-stores",
      createMemoryStoresState,
    );
  } catch {
    return null;
  }
}
