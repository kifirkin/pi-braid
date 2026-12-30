/**
 * Semantic memory write gate.
 *
 * Long-term memory is for knowledge that will matter in another session. A
 * session's live status log, an open goal, and a provider error that resolved
 * on retry are operational state: they belong in the scratchpad or an episode,
 * not in the semantic store where they crowd out reusable patterns after a
 * few days. This module is the pure classifier that separates the two; it has
 * no I/O and no extension dependencies.
 */

import type { CognitiveMemoryEntry, CognitiveMemoryType } from "./types.js";

export interface SemanticMemoryGateOptions {
  tags?: string[];
  ttl?: number;
  supersedes?: string[];
  existingMemories?: CognitiveMemoryEntry[];
}

export interface SemanticMemoryGateResult {
  allowed: boolean;
  reason?: string;
  suggestedType?: "episodic" | "scratchpad";
  redirect?: string;
  warning?: string;
}

const DURABILITY_TAGS = new Set(["standing", "owner-directive", "durable", "cross-session"]);

const TIMESTAMP_PATTERNS: RegExp[] = [
  /\b20\d{2}-\d{2}-\d{2}\b/,
  /\b\d{1,2}:\d{2}\s*(?:MSK|UTC|GMT|Z|[A-Z]{2,4})\b/,
];

const STATUS_PATTERNS: RegExp[] = [
  /\bshipped\b/i,
  /\bin[- ]flight\b/i,
  /\bcurrently running\b/i,
  /\bcurrently\b/i,
  /\bqueued\b/i,
  /\bpid\s+\d+/i,
  /\bw[o]rker\b[^\n]{0,60}\brunning\b/i,
  /\btelegram msg\s+\d+/i,
  /\bnext steps\b/i,
  /\blive verified\b/i,
  /\bstanding by\b/i,
  /\bstarted at\b/i,
];

const TRANSIENT_ERROR_PATTERNS: RegExp[] = [
  /\bprovider\b[^\n]{0,100}\b(?:401|403|429|5\d\d)\b/i,
  /\b(?:401|403|429|5\d\d)\b[^\n]{0,100}\b(?:provider|quota|rate[-\s]?limit|unauthorized|forbidden|billing|insufficient)\b/i,
  /\bconnection error\b/i,
  /\bsocket hang up\b/i,
  /\bquota exhausted\b/i,
  /\binsufficient[_ ]quota\b/i,
  /\binsufficient balance\b/i,
  /\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND)\b/,
];

const REUSABLE_LESSON_PATTERN =
  /\b(?:root[-\s]?cause|mechanism|because|caused by|generaliz\w*|pattern|mitigation|lesson|whenever|always|never|fallback|retry with|in general|rule:|fix(?:ed|es)? by|solution)\b/i;

function normalizeText(content: string): string {
  return content.trim().replace(/\s+/g, " ");
}

function normalizedTags(tags: string[] | undefined): string[] {
  return (tags ?? []).map((tag) => tag.trim().toLowerCase());
}

/** Explicit durability: a positive ttl or a standing/owner/durable/cross-session tag. */
export function hasExplicitDurability(options: SemanticMemoryGateOptions | undefined): boolean {
  if (!options) return false;
  if (typeof options.ttl === "number" && options.ttl > 0) return true;
  return normalizedTags(options.tags).some((tag) => DURABILITY_TAGS.has(tag));
}

function isSessionLocalStatusLog(content: string): boolean {
  const hasTimestamp = TIMESTAMP_PATTERNS.some((pattern) => pattern.test(content));
  const statusMatches = STATUS_PATTERNS.reduce(
    (count, pattern) => count + (pattern.test(content) ? 1 : 0),
    0,
  );
  return (hasTimestamp && statusMatches >= 1) || statusMatches >= 2;
}

function isTransientErrorReport(content: string): boolean {
  if (!TRANSIENT_ERROR_PATTERNS.some((pattern) => pattern.test(content))) return false;
  return !REUSABLE_LESSON_PATTERN.test(content);
}

/**
 * Decide whether a write belongs in long-term semantic memory.
 *
 * Rules:
 *   - explicit durability (ttl or a standing/owner-directive/durable/
 *     cross-session tag) passes the ephemeral checks;
 *   - timestamped live-status/goal logs are rejected unless explicitly durable;
 *   - transient provider/transport errors without a reusable mechanism are
 *     rejected for semantic types and redirected to episodes;
 *   - a goal without explicit durability is session-local and redirected to
 *     the scratchpad;
 *   - updating an open goal without `supersedes` is allowed but warns.
 */
export function classifySemanticMemory(
  content: string,
  memoryType: CognitiveMemoryType | string,
  options?: SemanticMemoryGateOptions,
): SemanticMemoryGateResult {
  const explicitDurable = hasExplicitDurability(options);

  if (!explicitDurable && isSessionLocalStatusLog(content)) {
    return {
      allowed: false,
      reason:
        "Session-local status log detected (timestamps or live progress markers are not durable knowledge).",
      suggestedType: "scratchpad",
      redirect:
        "Keep session state in scratchpad (add_note / add_learning). Pass ttl or tag the memory standing/owner-directive only if it must outlive the session.",
    };
  }

  if (!explicitDurable && isTransientErrorReport(content)) {
    if (memoryType !== "episodic") {
      return {
        allowed: false,
        reason: "Transient provider or transport error without a reusable root cause or fix.",
        suggestedType: "episodic",
        redirect:
          'Record the occurrence with memoryType "episodic" (or keep it in scratchpad), and store only the reusable root cause, pattern, or fix.',
      };
    }
  }

  if (!explicitDurable && memoryType === "goal") {
    return {
      allowed: false,
      reason: "Session-local goal: goals belong in the scratchpad unless they are standing.",
      suggestedType: "scratchpad",
      redirect:
        "Track the goal with scratchpad (set_goal / add_plan). Store a goal in long-term memory only with a ttl or a standing/owner-directive tag.",
    };
  }

  let warning: string | undefined;
  if (memoryType === "goal" && !options?.supersedes?.length) {
    const normalized = normalizeText(content);
    const openGoal = (options?.existingMemories ?? []).find(
      (entry) =>
        entry.type === "goal" && !entry.supersededBy && normalizeText(entry.content) !== normalized,
    );
    if (openGoal) {
      warning = "Updating an open goal: pass supersedes to retire the prior goal";
    }
  }

  return warning ? { allowed: true, warning } : { allowed: true };
}

/** Convenience predicate for callers that only need the boolean verdict. */
export function isSessionLocalOrTransientContent(
  content: string,
  memoryType: CognitiveMemoryType | string,
  options?: SemanticMemoryGateOptions,
): boolean {
  return !classifySemanticMemory(content, memoryType, options).allowed;
}
