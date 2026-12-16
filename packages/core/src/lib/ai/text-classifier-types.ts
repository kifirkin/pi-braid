/**
 * Public criteria, option and result types for the text classifier.
 * Re-exported by ./text-classifier.ts.
 */

export interface ClassifierCriteria {
  /** System prompt: role description for the classifier model. */
  systemPrompt: string;
  /** User prompt with {{key}} placeholders for substitution. */
  userPrompt: string;
}

export interface ClassificationResult {
  /** Parsed label - "yes" | "no" | fallback value. */
  label: string;
  /** Confidence estimate: utility=0.9, session=0.6, heuristic=0.7, failed=0. */
  confidence: number;
  /** Raw model output text. */
  raw: string;
  /** Which tier produced this result. */
  tier: "utility" | "session" | "heuristic" | "failed" | "cache" | "gate";
  /** Latency in milliseconds. */
  latencyMs: number;
}

export interface ClassifierOptions {
  maxTokens?: number;
  timeoutMs?: number;
  /** Heuristic fallback function - called first. If it returns a clear yes/no, skip LLM. */
  fallback?: () => Promise<string> | string;
  /**
   * Tier policy controls when the heuristic is consulted.
   *  - "prefer-heuristic" (default): try heuristic first, fall through to LLM on ambiguity.
   *  - "fallback-only": heuristic is best-effort and its label is treated as low-confidence
   *    (0.5). Used when the heuristic is known-fragile but still useful.
   *  - "always-llm": skip heuristic entirely. Required for accuracy-critical classifiers
   *    where a wrong heuristic answer is worse than an LLM cost.
   */
  tierPolicy?: "prefer-heuristic" | "fallback-only" | "always-llm";
  /**
   * Enable Tier 0 binary gate: ultra-cheap yes/no pre-check via maxTokens=1, temperature=0.
   * Cost: 1 output token per call (vs ~30-50 for full cascade). Returns the model's argmax
   * prediction on the first forward pass. Falls through to the existing cascade on any
   * non-yes/no response. Only effective for binary (yes/no) classifiers.
   *
   * Based on research: logit-probing / logprob-based classification (arXiv 2407.01122,
   * arcturus-labs.com 2025). For binary decisions, the model's first-token logits encode
   * the full classification — no need to generate 30+ tokens of structured output.
   */
  binaryGate?: boolean;
  /**
   * Optional whitelist of valid labels. If set and the heuristic returns a label
   * NOT in this set, fall through to the LLM. Useful for multi-class classifiers
   * where the heuristic might guess a wrong category.
   */
  validLabels?: string[];
  /** Optional human-readable label for runtime observability (critic-stats tracking). */
  label?: string;
  /**
   * Model preference selects the tier ORDERING strategy.
   * Each strategy defines which LLM tiers to try and in what order.
   * All strategies start with heuristic (tier 1) if applicable.
   *
   *   "balanced" (default): role -> session
   *     Good default: the merged role first, session as backup.
   *
   *   "quality": session -> role
   *     Try the session (conversation) model first since it may already be
   *     powerful; the merged role is the fallback.
   *
   *   "speed" / "max": role -> session
   *     The values stay accepted for callers; both mean the same order as
   *     "balanced" (there is no separate max-power tier).
   */
  modelPreference?: "balanced" | "quality" | "speed" | "max";
  /**
   * Best-effort mode: shorter timeout, demote failure warns to debug.
   * Use for post-loop / session-end analysis where the result is nice-to-have
   * and aborts are expected (the session signal cascades to in-flight calls
   * when the agent's main turn ends). The classifier still returns a result
   * (label: "unknown" on failure), but the logs stay clean.
   *
   * Default: false (use 8s timeout + warn on failure).
   */
  bestEffort?: boolean;
}
