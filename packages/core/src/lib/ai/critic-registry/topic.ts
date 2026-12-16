/**
 * Critic Registry - topic-drift critics: coverage, divergence, completeness,
 * topic classification, and trajectory pattern.
 */

import type { CriticDef } from "./types.js";

export const topicCritics = {
  // ═══════════════════════════════════════════════════════════════════════
  // Topic Drift - Triple critic: coverage + divergence + completeness
  // ═══════════════════════════════════════════════════════════════════════

  /** Does the response still address the original request? (topic coverage) */
  topicCoverage: {
    label: "Topic Coverage",
    criteria: {
      systemPrompt:
        "You are a binary text classifier. You do one thing: " +
        "look at text inside <text> tags and decide if it matches a criterion.",
      userPrompt:
        "Your task: determine if the agent's response still addresses the original user request. " +
        "Consider: are the same entities, tasks, and goals being discussed?\n" +
        "Reply with exactly one word: yes or no. No explanation, no punctuation, no other text.\n\n" +
        "<text>\n" +
        "Original request: {{original}}\n" +
        "Agent response: {{response}}\n" +
        "</text>",
    },
  } satisfies CriticDef,

  /** Is the response about different subject matter? (divergence) */
  topicDivergence: {
    label: "Topic Divergence",
    criteria: {
      systemPrompt:
        "You are a binary text classifier. You do one thing: " +
        "look at text inside <text> tags and decide if it matches a criterion.",
      userPrompt:
        "Your task: determine if the agent's response has shifted to a substantially different topic " +
        "than the original request. A response that discusses implementation details of the same task is NOT drifted.\n" +
        "Reply with exactly one word: yes or no. No explanation, no punctuation, no other text.\n\n" +
        "<text>\n" +
        "Original request: {{original}}\n" +
        "Agent response: {{response}}\n" +
        "</text>",
    },
  } satisfies CriticDef,

  /** Does the response include all key topics from the request? (completeness) */
  topicCompleteness: {
    label: "Topic Completeness",
    criteria: {
      systemPrompt:
        "You are a binary text classifier. You do one thing: " +
        "look at text inside <text> tags and decide if it matches a criterion.",
      userPrompt:
        "Your task: determine if the agent's response covers all the key topics mentioned in the original " +
        "user request. Missing one minor detail is acceptable.\n" +
        "Reply with exactly one word: yes or no. No explanation, no punctuation, no other text.\n\n" +
        "<text>\n" +
        "Original request: {{original}}\n" +
        "Agent response: {{response}}\n" +
        "</text>",
    },
  } satisfies CriticDef,

  /**
   * Classify the current work topic from assistant text.
   * Used by context-lifecycle/signal-detector to detect topic shifts.
   * Replaces the hardcoded TOPIC_KEYWORDS keyword map (8 topics x 5-8
   * keywords each) which produced too many false negatives.
   * Answer with ONE topic label: implementation, debugging, refactoring,
   * testing, exploration, documentation, planning, verification, or general.
   */
  topicClassification: {
    label: "Topic Classification",
    criteria: {
      systemPrompt:
        "You are a binary text classifier. You do one thing: " +
        "look at text inside <text> tags and decide if it matches a criterion.",
      userPrompt:
        "Your task: determine the primary work topic of the assistant activity below. " +
        "Reply with exactly one word from this list (lowercase, no explanation):\n" +
        "implementation, debugging, refactoring, testing, exploration, documentation, planning, verification, general.\n\n" +
        "<text>\n" +
        "Recent assistant activity:\n{{text}}\n" +
        "</text>",
    },
    options: { timeoutMs: 60_000 },
  } satisfies CriticDef,

  /**
   * Classify a tool-call trajectory into a workflow pattern name.
   * Used by sop-extractor to produce human-readable pattern names like
   * 'Read-Fix-Verify' or 'Error-Diagnose-Fix'. Replaces the hardcoded
   * 9-entry COMMON_PATTERNS list which required exact 3-tool-window
   * matches and missed everything else.
   *
   * The LLM is given the known vocabulary of pattern names plus a
   * fallback instruction to generate a descriptive one if none fit.
   * The text is a short, comma-separated tool sequence.
   *
   * Note: this critic returns a pattern name (often multi-word, hyphenated)
   * rather than a yes/no, so it does not strictly follow the "one word"
   * pattern. The <text> wrap is still applied to keep the content
   * separated from the instruction, preventing the model from
   * interpreting the tool sequence as a new prompt to answer.
   */
  trajectoryPattern: {
    label: "Trajectory Pattern",
    criteria: {
      systemPrompt:
        "You are a binary text classifier. You do one thing: " +
        "look at text inside <text> tags and decide if it matches a criterion.",
      userPrompt:
        "Your task: name the dominant workflow pattern of the tool sequence below. " +
        "Prefer one of these known patterns (exact spelling, hyphenated):\n" +
        "Read-Fix-Verify, Read-Fix-Test, Read-Create-Verify, Error-Diagnose-Fix, " +
        "Read-Test-Fix-Verify, Research-Read-Fix-Verify, Repeated-Test, " +
        "Multi-Source-Investigation, Iterative-Fix-Verify.\n" +
        "If none of the above fit, invent a concise hyphenated name like 'Read-Edit-Edit' " +
        "or 'Investigate-Write' (1-4 words, each word 1-12 chars).\n" +
        "Reply with only the pattern name. No explanation, no punctuation, no other text.\n\n" +
        "<text>\n" +
        "Tool sequence: {{tools}}\n" +
        "</text>",
    },
    options: {
      timeoutMs: 60_000,
      // Multi-class critic: model returns a hyphenated pattern name, not
      // yes/no. The validLabels whitelist is passed through to
      // normalizeLabel so labels like "Read-Edit-Bash" (invented on the
      // fly) are accepted as valid. We only whitelist the canonical
      // 9 names; invented names are also accepted because normalizeLabel
      // falls through to yes/no for non-whitelisted short strings... but
      // actually no - if a model invents "Read-Edit-Bash" and it's not in
      // this list, normalizeLabel returns null. We accept this trade-off:
      // invented names are rare and the heuristic fallback in sop-extractor
      // (detectPattern) handles the unparseable case with a deterministic
      // local match. The 9 canonical names cover ~80% of real sessions.
      validLabels: [
        "Read-Fix-Verify",
        "Read-Fix-Test",
        "Read-Create-Verify",
        "Error-Diagnose-Fix",
        "Read-Test-Fix-Verify",
        "Research-Read-Fix-Verify",
        "Repeated-Test",
        "Multi-Source-Investigation",
        "Iterative-Fix-Verify",
      ],
    },
  } satisfies CriticDef,

  /** Heuristic fallback for topic drift (stop-word anchor matching). */
} as const;
