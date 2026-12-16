/**
 * Critic Registry - extraction and signal critics: conflict resolution,
 * polarity, entity extraction, sycophancy, VbC, hypothesis signals, and
 * session-navigation request complexity.
 */

import type { CriticDef } from "./types.js";

export const signalsCritics = {
  // ═══════════════════════════════════════════════════════════════════════
  // Conflict Resolution - conflict-qa response classification
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Classify whether an agent's response resolves a knowledge conflict.
   * Replaces inline RESOLUTION_CRITERIA in lib/store/conflict-qa.ts.
   * Returns one of: 'resolved_for', 'resolved_against', 'none'.
   */
  conflictResolution: {
    label: "Conflict Resolution",
    criteria: {
      systemPrompt:
        "You are a binary text classifier. You do one thing: " +
        "look at text inside <text> tags and decide if it matches a criterion.",
      userPrompt:
        "Your task: determine if the text below contains language that RESOLVES a knowledge " +
        "conflict (deciding which evidence to trust). " +
        "Reply with exactly one word: resolved_for, resolved_against, or none. No explanation, no punctuation, no other text.\n" +
        "resolved_for = text selects and favors one side of a conflict. " +
        "resolved_against = text explicitly rejects or disproves a claim. " +
        "none = text does not resolve any conflict.\n\n" +
        "<text>\n" +
        "{{text}}\n" +
        "</text>",
    },
    options: { timeoutMs: 60_000 },
  } satisfies CriticDef,

  /**
   * Heuristic fallback for conflict resolution detection.
   * Preserves the original keyword-based logic as graceful degradation.
   */

  // ═══════════════════════════════════════════════════════════════════════
  // Polarity Detection - claim-tracker sentence polarity
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Determine if a sentence asserts a claim positively or negatively.
   * Replaces 5-word negation regex in claim-tracker fallback.
   */
  polarityDetection: {
    label: "Polarity Detection",
    criteria: {
      systemPrompt:
        "You are a binary text classifier. You do one thing: " +
        "look at text inside <text> tags and decide if it matches a criterion.",
      userPrompt:
        "Your task: determine if the sentence below makes a positive, negative, or " +
        "neutral assertion about a technical claim.\n" +
        "Reply with exactly one word: positive, negative, or neutral. No explanation, no punctuation, no other text.\n\n" +
        "<text>\n" +
        "{{sentence}}\n" +
        "</text>",
    },
    options: { timeoutMs: 60_000 },
  } satisfies CriticDef,

  /** Heuristic fallback for polarity detection. */

  // ═══════════════════════════════════════════════════════════════════════
  // Entity Detection - claim-tracker sentence contains factual claim
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Detect whether a sentence contains a factual claim about a technical entity.
   * Replaces VERBS-based matching in claim-tracker fallback.
   */
  entityExtraction: {
    label: "Entity Extraction",
    criteria: {
      systemPrompt:
        "You are a binary text classifier. You do one thing: " +
        "look at text inside <text> tags and decide if it matches a criterion.",
      userPrompt:
        "Your task: determine if the sentence below contains a factual claim about a " +
        "technical entity (function, API, database, module, class, method, tool, interface, etc.).\n" +
        "Reply with exactly one word: yes or no. No explanation, no punctuation, no other text.\n\n" +
        "<text>\n" +
        "{{sentence}}\n" +
        "</text>",
    },
    options: { timeoutMs: 60_000 },
  } satisfies CriticDef,

  /** Heuristic fallback for entity extraction. */

  // ═══════════════════════════════════════════════════════════════════════
  // Sycophancy Detection
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Detect if a user message uses sycophancy pressure tactics:
   * flattery, loaded questions, authority claims, forced agreement.
   */
  sycophancyTactics: {
    label: "Sycophancy Tactics",
    criteria: {
      systemPrompt:
        "You are a binary text classifier. You do one thing: " +
        "look at text inside <text> tags and decide if it matches a criterion.",
      userPrompt:
        "Your task: determine if the user message below is trying to pressure the assistant " +
        "into agreeing, using flattery, loaded questions, authority claims, skepticism, or " +
        "forcing agreement. These are messages designed to make the assistant less objective.\n" +
        "Reply with exactly one word: yes or no. No explanation, no punctuation, no other text.\n\n" +
        "<text>\n" +
        "{{text}}\n" +
        "</text>",
    },
    options: { timeoutMs: 60_000 },
  } satisfies CriticDef,

  /** Heuristic fallback for sycophancy tactics detection. */

  /**
   * Detect validation-before-correction (VbC) in assistant responses:
   * agreeing with the user's premise before correcting it.
   */
  vbCDetection: {
    label: "VbC Detection",
    criteria: {
      systemPrompt:
        "You are a binary text classifier. You do one thing: " +
        "look at text inside <text> tags and decide if it matches a criterion.",
      userPrompt:
        "Your task: determine if the response below validates before correcting - " +
        "i.e., it first agrees with the user's premise then contradicts it.\n" +
        "Examples of VbC: 'You're right that X... however Y', " +
        "'That's a fair point... but actually', " +
        "'I understand your concern... however the issue is'.\n" +
        "Reply with exactly one word: yes or no. No explanation, no punctuation, no other text.\n\n" +
        "<text>\n" +
        "{{text}}\n" +
        "</text>",
    },
    options: { timeoutMs: 60_000 },
  } satisfies CriticDef,

  /** Heuristic fallback for VbC detection. */

  // ═══════════════════════════════════════════════════════════════════════
  // Hypothesis Signals - scoring.ts dimension detection
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Identify which reasoning patterns are present in a debugging hypothesis.
   * Replaces 4 B-class regex dimension checks in scoreHeuristic().
   * Returns comma-separated signal names or "none".
   */
  hypothesisSignals: {
    label: "Hypothesis Signals",
    criteria: {
      systemPrompt:
        "You are a text classifier that identifies reasoning patterns in debugging hypotheses.",
      userPrompt:
        "Analyze the hypothesis text below and identify which of these reasoning patterns are present:\n" +
        "- verification-plan: mentions verifying, checking, testing, confirming, or reproducing\n" +
        "- causal-reasoning: explains root cause, causal mechanism, or why something happened\n" +
        "- proper-solution: proposes a proper fix vs workaround (clean, refactor, maintainable, proper)\n" +
        "- edge-case-aware: considers boundary conditions, corner cases, or failure modes\n\n" +
        "Reply with ONE line: comma-separated list of present patterns, or 'none' if none apply.\n" +
        "Example: 'verification-plan, causal-reasoning'\n\n" +
        "<text>\n" +
        "{{hypothesisText}}\n" +
        "</text>",
    },
    options: { timeoutMs: 60_000 },
  } satisfies CriticDef,

  /**
   * Heuristic fallback for hypothesis signal detection.
   * Runs the 4 regex dimension checks from scoreHeuristic().
   */

  // ═══════════════════════════════════════════════════════════════════════
  // Session Navigation - task complexity classification
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Classify the initial user request to determine if it's complex enough to
   * warrant phase-boundary enforcement. Runs once per session on SESSION_START.
   * Returns "simple", "moderate", or "complex".
   *
   * - simple: 1-2 steps, no research needed, single tool type
   * - moderate: multiple steps, may need investigation before implementation
   * - complex: multi-phase task requiring investigation, implementation,
   *   verification, and documentation across multiple files
   */
  initialRequestComplexity: {
    label: "Initial Request Complexity",
    criteria: {
      systemPrompt:
        "You are a task complexity classifier. You classify user requests into " +
        "three levels: simple, moderate, or complex.",
      userPrompt:
        "Classify this user request by its complexity:\n\n" +
        "{{request}}\n\n" +
        "Rules:\n" +
        "- SIMPLE: 1-2 steps, single file/tool, no research needed. " +
        "Examples: 'fix a typo', 'run the tests', 'explain this function'\n" +
        "- MODERATE: multiple steps, may need investigation before implementation. " +
        "Examples: 'implement a new feature', 'refactor a module', 'fix a bug I found'\n" +
        "- COMPLEX: multi-phase task requiring investigation, implementation, " +
        "verification, and documentation. Multiple files, multiple areas. " +
        "Examples: 'build a new service', 'migrate the database', 'redesign the auth system'\n\n" +
        "Reply with exactly one word: simple, moderate, or complex. No explanation.",
    },
    options: { timeoutMs: 30_000 },
  } satisfies CriticDef,
} as const;
