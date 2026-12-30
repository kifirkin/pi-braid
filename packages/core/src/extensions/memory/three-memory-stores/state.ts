/**
 * Three Memory Stores - per-session state factory and accessor.
 *
 * The handler parts and the entry both resolve the extension's state through
 * `getState`, so the factory lives here rather than in the entry: parts never
 * import the entry.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getExtensionState } from "../../../lib/state/extension-state.js";
import type { MemoryStoresState } from "./types.js";
import { createRecallDedupeState } from "../../../lib/memory/recall-dedupe.js";

export function createMemoryStoresState(): MemoryStoresState {
  return {
    episodes: [],
    heuristics: [],
    toolStats: new Map(),
    currentSessionId: "",
    currentSessionTools: [],
    sessionStartTime: Date.now(),
    lastSkillType: "",
    skillTransitionCount: 0,
    recentErrors: [],
    lastRecallTime: 0,
    lastSemanticRecallHashes: [],
    lastEpisodeRecallSignature: "",
    recallDedupe: createRecallDedupeState(),
    assistantTurns: 0,
    lastSemanticRecallTime: 0,
    lastTurnSubject: [],
  };
}

export function getState(ctx: ExtensionContext): MemoryStoresState {
  return getExtensionState(ctx, "three-memory-stores", createMemoryStoresState);
}
