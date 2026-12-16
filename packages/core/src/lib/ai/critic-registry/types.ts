/**
 * Critic Registry types - the CriticDef shape every critic entry satisfies.
 */

import type { ClassifierCriteria, ClassifierOptions } from "../text-classifier.js";

export interface CriticDef {
  /** Classifier prompt template (system + user). */
  criteria: ClassifierCriteria;
  /** Optional override: maxTokens, timeoutMs, or heuristic fallback. */
  options?: Partial<ClassifierOptions>;
  /** Human-readable label for observability / stats. */
  label?: string;
}
