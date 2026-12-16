/**
 * Critic Registry - quality and requirement critics: qualitative degradation,
 * error type, instruction strength, and hint relevance.
 */

import type { CriticDef } from "./types.js";

export const qualityCritics = {
  // ═══════════════════════════════════════════════════════════════════════
  // Qualitative Degradation - Single critic: output quality
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Assess whether agent output quality has degraded qualitatively.
   * Complements the metric-based degradation detector - catches cases
   * where numeric metrics look fine but output is wrong.
   */
  qualitativeDegradation: {
    label: "Qualitative Degradation",
    criteria: {
      systemPrompt:
        "You are a binary text classifier. You do one thing: " +
        "look at text inside <text> tags and decide if it matches a criterion.",
      userPrompt:
        "Your task: determine if output quality has degraded. Look for: confused or " +
        "contradictory statements, shallow analysis, repeated mistakes, loss of task focus, " +
        "or decline in reasoning depth.\n" +
        "Reply with exactly one word: DEGRADED or STABLE. No explanation, no punctuation, no other text.\n\n" +
        "<text>\n" +
        "Recent agent outputs:\n{{outputSamples}}\n" +
        "</text>",
    },
    options: { timeoutMs: 60_000 },
  } satisfies CriticDef,

  /**
   * Heuristic fallback for qualitative degradation.
   * Conservative: assume no degradation when LLM unavailable.
   */

  // ═══════════════════════════════════════════════════════════════════════
  // Error Type - register-agent-end-api-error classification
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Classify an error message into retry-handling category.
   * Replaces the 3-line regex in register-agent-end-api-error.ts.
   */
  errorType: {
    label: "Error Type",
    criteria: {
      systemPrompt:
        "You are a binary text classifier. You do one thing: " +
        "look at text inside <text> tags and decide if it matches a criterion.",
      userPrompt:
        "Your task: classify the error message below into exactly one category. " +
        "Reply with exactly one word: the category name. No explanation, no punctuation, no other text.\n" +
        "Categories:\n" +
        "rate_limit (429, rate limiting, quota exceeded, too many requests), " +
        "server_error (5xx, server error, internal error, overloaded, unavailable), " +
        "network (connection refused, fetch failed, socket hang up, timeout, dns), " +
        "auth (401, 403, unauthorized, forbidden, invalid key, authentication), " +
        "unknown (anything else).\n\n" +
        "<text>\n" +
        "{{errorMsg}}\n" +
        "</text>",
    },
    options: { timeoutMs: 60_000 },
  } satisfies CriticDef,

  /** Heuristic fallback for error type classification. */

  // ═══════════════════════════════════════════════════════════════════════
  // Instruction Strength - bidirectional-verifier RFC 2119 keyword
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Classify requirement strength from specification text.
   * Replaces SHALL/MUST/SHOULD keyword matching.
   */
  instructionStrength: {
    label: "Instruction Strength",
    criteria: {
      systemPrompt:
        "You are a binary text classifier. You do one thing: " +
        "look at text inside <text> tags and decide if it matches a criterion.",
      userPrompt:
        "Your task: determine the strength level of the requirement below according to RFC 2119 semantics. " +
        "Reply with exactly one word: SHALL, MUST, SHOULD, or MAY. No explanation, no punctuation, no other text.\n" +
        "SHALL/MUST = absolute requirement. SHOULD = recommended, not mandatory. MAY = optional.\n\n" +
        "<text>\n" +
        "{{body}}\n" +
        "</text>",
    },
    options: { timeoutMs: 60_000 },
  } satisfies CriticDef,

  /** Heuristic fallback for instruction strength. */

  // ═══════════════════════════════════════════════════════════════════════
  // Hint Relevance - prompt-builder hint filtering
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Determine if a behavioral hint is relevant to the current task.
   * Replaces inline HINT_RELEVANCE_CRITERIA in prompt-builder.
   */
  hintRelevance: {
    label: "Hint Relevance",
    criteria: {
      systemPrompt:
        "You are a binary text classifier. You do one thing: " +
        "look at text inside <text> tags and decide if it matches a criterion.",
      userPrompt:
        "Your task: determine if the behavioral hint below is relevant to the user's current " +
        "task. A hint is relevant ONLY if it describes a strategy or workflow that could " +
        "plausibly apply to the current task based on shared topic, tool, or methodology. " +
        "Generic hints like 'Fix type error: Reproduce \u2192 Locate \u2192 Apply' are NOT relevant " +
        "even if vaguely applicable.\n" +
        "Reply with exactly one word: yes or no. No explanation, no punctuation, no other text.\n\n" +
        "<text>\n" +
        "Current task: {{currentTask}}\n" +
        "Hint: {{hint}}\n" +
        "</text>",
    },
    options: { timeoutMs: 60_000 },
  } satisfies CriticDef,

  /** Heuristic fallback: reject very short hints and obvious generic templates. */
} as const;
