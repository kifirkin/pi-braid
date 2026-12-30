/**
 * Unified Cognitive Memory System - CognitiveMemory entry point.
 *
 * The class is split across ./cognitive-memory-core.ts (store model,
 * persistence plumbing, store and recall) and ./cognitive-memory.ts (graph,
 * expiration, lifecycle, reporting). This entry re-exports the public surface
 * and owns the process-global singleton accessor. Types, constants, storage,
 * and utility helpers are in sibling modules (types.ts, constants.ts,
 * storage.ts, utils.ts).
 */

import { CognitiveMemory } from "./cognitive-memory.js";

export type {
  CognitiveMemoryType,
  MemorySource,
  MemoryContext,
  MemoryLink,
  CognitiveMemoryEntry,
  CognitiveMemoryStore,
} from "./types.js";
export {
  formatMemoryTimestamp,
  formatMemoryEntry,
  parseStructuredContent,
  generateAutoTags,
} from "./utils.js";
export {
  classifySemanticMemory,
  hasExplicitDurability,
  isSessionLocalOrTransientContent,
  type SemanticMemoryGateOptions,
  type SemanticMemoryGateResult,
} from "./semantic-gate.js";
export {
  classifyRulingBody,
  deriveTopicTags,
  QUOTE_LIMIT,
  TAG_LIMIT,
  type GrammarVocabulary,
  type RulingClass,
  type RulingShape,
  type TagPopulation,
} from "./decision-grammar.js";

// INTENTIONAL: CognitiveMemory is a cross-session knowledge base (memories
// from past sessions inform new sessions via memory-recall). The singleton
// pattern here means all callers share the same in-memory store, which is
// the desired behavior for cross-session recall.
//
// If pi ever runs in a process model that requires per-session memory
// isolation, this should be replaced with a per-session lookup via
// `getExtensionState(ctx, "cognitive-memory", factory)`.
//
// Named "process-global" to distinguish this from the per-session pattern
// in `extension-state.ts`. The singleton slot lives in
// `lib/state/global-state.ts` so all process-global mirrors are colocated.

import { getCognitiveMemoryInstance, setCognitiveMemoryInstance } from "../state/global-state.js";

// Typed wrapper: the getCognitiveMemoryInstance global getter returns
// `unknown` to keep the slot declaration free of imports of the heavy
// CognitiveMemory class. This wrapper centralizes the cast instead of
// scattering `as CognitiveMemory | null` at every use site.
function getCognitiveMemoryTyped(): CognitiveMemory | null {
  const inst = getCognitiveMemoryInstance();
  return (inst ?? null) as CognitiveMemory | null;
}

export function getCognitiveMemory(): CognitiveMemory {
  let instance = getCognitiveMemoryTyped();
  if (!instance) {
    instance = new CognitiveMemory();
    setCognitiveMemoryInstance(instance);
  }
  return instance;
}

export { CognitiveMemory };
