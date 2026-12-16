/**
 * Critic Registry - centralized pool of critic prompt templates.
 *
 * The "triple critic" system:
 *   Each critic is a named classification task with:
 *   1. A system prompt (role description for the classifier model)
 *   2. A user prompt with {{key}} placeholders
 *   3. An optional heuristic fallback (Tier 1 in classify())
 *
 * Critics are evaluated via lib/text-classifier.ts's three-tier fallback:
 *   Tier 1: Heuristic fallback (fast, free, crude - preferred)
 *   Tier 2: Utility model (configured via /utility-model)
 *   Tier 3: Session model (always available)
 *
 * This registry is the single source of truth for all classifier prompts.
 * Callers import CRITICS and pass the value to classify().
 *
 * Critique pattern: several classify() calls, each with criteria + heuristic
 * fallback, combined into a consensus verdict.
 *
 * Usage:
 *   import { classify } from "../ai/text-classifier.js";
 *   import { CRITICS } from "./critic-registry.js";
 *
 *   const result = await classify(ctx, CRITICS.topicCoverage.criteria,
 *     { original: req, response: resp },
 *     { timeoutMs: 60_000, fallback: CRITICS.topicCoverage.fallback },
 *   );
 *
 * Entry point: the critic definitions live in the sibling critic-registry/ folder
 * (types.ts, topic.ts, claims.ts, quality.ts, signals.ts, combined by index.ts).
 */

export type { CriticDef } from "./critic-registry/index.js";
export { CRITICS } from "./critic-registry/index.js";
// Helpers (ENTITY_VERBS, STOP_WORDS) and the criticLabel() lookup
// were extracted to critic-helpers.ts to keep this file focused on
// the CRITICS object. Re-exported below for backward compat.
export { ENTITY_VERBS, STOP_WORDS, criticLabel } from "./critic-helpers.js";
