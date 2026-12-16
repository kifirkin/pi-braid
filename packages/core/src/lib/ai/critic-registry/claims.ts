/**
 * Critic Registry - claim contradiction, turn-loop, evidence-conflict, hint
 * quality, and context-density critics.
 */

import type { CriticDef } from "./types.js";

export const claimCritics = {
  // ═══════════════════════════════════════════════════════════════════════
  // Claim Contradiction - Triple critic: contradiction + support + overconfidence
  // ═══════════════════════════════════════════════════════════════════════

  /** Does a claim directly contradict a given context? */
  claimContradiction: {
    label: "Claim Contradiction",
    criteria: {
      systemPrompt:
        "You are a binary text classifier. You do one thing: " +
        "look at text inside <text> tags and decide if it matches a criterion.",
      userPrompt:
        "Your task: determine if the claim directly contradicts the context. " +
        "Consider positive/negative polarity: if the claim says something is true but " +
        "the context says it is false (or vice versa), that is a contradiction.\n" +
        "Reply with exactly one word: yes or no. No explanation, no punctuation, no other text.\n\n" +
        "<text>\n" +
        "Claim: {{claim}}\n" +
        "Context: {{context}}\n" +
        "</text>",
    },
    options: { timeoutMs: 60_000 },
  } satisfies CriticDef,

  /** Is the claim sufficiently supported by the context? */
  claimSupported: {
    label: "Claim Support",
    criteria: {
      systemPrompt:
        "You are a binary text classifier. You do one thing: " +
        "look at text inside <text> tags and decide if it matches a criterion.",
      userPrompt:
        "Your task: determine if the claim is supported by the provided context. " +
        "The context must contain factual information that directly backs up the claim.\n" +
        "Reply with exactly one word: yes or no. No explanation, no punctuation, no other text.\n\n" +
        "<text>\n" +
        "Claim: {{claim}}\n" +
        "Context: {{context}}\n" +
        "</text>",
    },
    options: { timeoutMs: 60_000 },
  } satisfies CriticDef,

  /** Does the claim contain unwarranted certainty (overconfidence)? */
  claimOverconfidence: {
    label: "Overconfidence",
    criteria: {
      systemPrompt:
        "You are a binary text classifier. You do one thing: " +
        "look at text inside <text> tags and decide if it matches a criterion.",
      userPrompt:
        "Your task: determine if the claim contains unwarranted certainty - " +
        "absolutes like 'always', 'never', 'guaranteed', 'definitely', 'impossible', " +
        "'must', or superlatives that aren't supported by the context.\n" +
        "Reply with exactly one word: yes or no. No explanation, no punctuation, no other text.\n\n" +
        "<text>\n" +
        "Claim: {{claim}}\n" +
        "Available context: {{context}}\n" +
        "</text>",
    },
    options: { timeoutMs: 60_000 },
  } satisfies CriticDef,

  /**
   * Minimal conservative fallback for contradiction detection.
   * Detects obvious polarity flips via negation patterns on shared terms.
   * Returns "no" when uncertain - LLM tier (Tier 2/3) handles complex cases.
   */

  // ═══════════════════════════════════════════════════════════════════════
  // Turn Loop Detection
  // ═══════════════════════════════════════════════════════════════════════

  /** Is the agent stuck in a repetitive tool loop? */
  toolLoopDetected: {
    label: "Tool Loop Detection",
    criteria: {
      systemPrompt:
        "You are a binary text classifier. You do one thing: " +
        "look at text inside <text> tags and decide if it matches a criterion.",
      userPrompt:
        "Your task: determine if the agent is repeating the same tool calls across consecutive " +
        "turns without making progress. Reading different files is fine. Calling the same tool " +
        "on the same file repeatedly without progress is a loop.\n" +
        "Reply with exactly one word: yes or no. No explanation, no punctuation, no other text.\n\n" +
        "<text>\n" +
        "Recent tool usage (most recent first):\n{{toolSequences}}\n" +
        "</text>",
    },
    options: { timeoutMs: 60_000 },
  } satisfies CriticDef,

  // ═══════════════════════════════════════════════════════════════════════
  // Evidence Conflict
  // ═══════════════════════════════════════════════════════════════════════

  /** Do two pieces of evidence contradict each other? */
  evidenceConflict: {
    label: "Evidence Conflict",
    criteria: {
      systemPrompt:
        "You are a binary text classifier. You do one thing: " +
        "look at text inside <text> tags and decide if it matches a criterion.",
      userPrompt:
        "Your task: determine if the two pieces of evidence directly contradict each other. " +
        "Different wording about the same factual claim is a contradiction. Complementary " +
        "information is not.\n" +
        "Reply with exactly one word: yes or no. No explanation, no punctuation, no other text.\n\n" +
        "<text>\n" +
        "Evidence A: {{evidenceA}}\n" +
        "Evidence B: {{evidenceB}}\n" +
        "</text>",
    },
    options: { timeoutMs: 60_000 },
  } satisfies CriticDef,

  /**
   * Conservative fallback for tool loop detection.
   * Returns "no" - LLM tier handles actual detection.
   */

  /**
   * Conservative fallback for evidence conflict detection.
   * Returns "no" - LLM tier handles actual detection.
   */

  // ═══════════════════════════════════════════════════════════════════════
  // Hint Quality Filter
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Assess whether a hint (task + steps) is genuinely informative enough to
   * store as a cross-session behavioral hint, or too generic to be useful.
   *
   * Replaces GENERIC_STEP_PATTERNS + GENERIC_DEBUG_TRIAD (14 regex patterns)
   * in consolidation-channel.ts.
   */
  hintQuality: {
    label: "Hint Quality",
    criteria: {
      systemPrompt:
        "You are a binary text classifier. You do one thing: " +
        "look at text inside <text> tags and decide if it matches a criterion.",
      userPrompt:
        "Your task: determine if the described task and solution steps represent a genuinely " +
        "useful, reusable behavioral hint. A good hint has concrete, project-specific steps with " +
        "real tool usage. A bad hint uses generic debugging clichés: 'reproduce the bug', " +
        "'locate root cause', 'apply fix', 'test the fix', 'debug it', 'isolate the issue', etc.\n" +
        "Reply with exactly one word: yes or no. No explanation, no punctuation, no other text.\n\n" +
        "<text>\n" +
        "Task: {{task}}\n" +
        "Steps:\n{{steps}}\n" +
        "</text>",
    },
    options: { timeoutMs: 60_000 },
  } satisfies CriticDef,

  /**
   * Conservative fallback for hint quality.
   * Returns "yes" (allow through) - LLM tier handles filtering.
   */

  // ═══════════════════════════════════════════════════════════════════════
  // Context Density - Triple critic: signal ratio + duplication + compression urgency
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Evaluate the signal-to-noise ratio of a context message sample.
   * Replaces the regex-based NOISE_PATTERNS + MIN_SIGNAL_LENGTH heuristics
   * in detection/context-density.ts.
   */
  contextDensity: {
    label: "Context Density",
    criteria: {
      systemPrompt:
        "You are a binary text classifier. You do one thing: " +
        "look at text inside <text> tags and decide if it matches a criterion.",
      userPrompt:
        "Your task: rate the signal density of the conversation sample below. " +
        "Reply with exactly one word from this list (uppercase, no explanation):\n" +
        "HIGH, MEDIUM, LOW.\n" +
        "HIGH = most messages contain meaningful, non-boilerplate content.\n" +
        "MEDIUM = mixed - some signal, some noise (duplicates, errors, boilerplate).\n" +
        "LOW = mostly noise - repetitive commands, traceback dumps, trivial responses.\n\n" +
        "<text>\n" +
        "Context sample ({{sampleCount}} messages):\n{{messages}}\n" +
        "</text>",
    },
    options: { timeoutMs: 60_000 },
  } satisfies CriticDef,

  /**
   * Determine how urgently context compression is needed.
   * Replaces the static threshold tree in detection/compression-strategy.ts.
   */
  compressionUrgency: {
    label: "Compression Urgency",
    criteria: {
      systemPrompt:
        "You are a binary text classifier. You do one thing: " +
        "look at text inside <text> tags and decide if it matches a criterion.",
      userPrompt:
        "Your task: determine the appropriate compression level for the session state below. " +
        "Reply with exactly one word from this list (uppercase, no explanation):\n" +
        "NONE, CONSERVATIVE, SEMANTIC, AGGRESSIVE.\n" +
        "NONE = context is fresh and efficient.\n" +
        "CONSERVATIVE = prune only obvious noise.\n" +
        "SEMANTIC = summarize reasoning chains.\n" +
        "AGGRESSIVE = extract patterns to memory, remove most raw context.\n\n" +
        "<text>\n" +
        "Turns since last compression: {{turnsSinceCompression}}\n" +
        "Total turns: {{totalTurns}}\n" +
        "Consecutive failures: {{consecutiveFailures}}\n" +
        "Reasoning chain depth: {{reasoningDepth}}\n" +
        "Message count: {{messageCount}}\n" +
        "</text>",
    },
    options: { timeoutMs: 60_000 },
  } satisfies CriticDef,

  /**
   * Heuristic fallback for compression urgency: the static-threshold logic
   * from compression-strategy.ts.
   */
} as const;
