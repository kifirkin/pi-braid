/**
 * virtual-router-thinking.ts — the thinking-level ladder, pi's support rule and
 * the level resolver.
 *
 * Part of the virtual-router split; re-exported by virtual-router.ts.
 */

import type { ModelThinkingLevel } from "@earendil-works/pi-ai";

// Thinking levels

/**
 * pi's extended level ladder, lowest effort first. The order IS the capability
 * order: a level's index is its effort rank.
 */
export const CANONICAL_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type CanonicalThinkingLevel = (typeof CANONICAL_THINKING_LEVELS)[number];

/** pi's two canonical names for the top effort bucket. */
const TOP_LEVELS: readonly CanonicalThinkingLevel[] = ["xhigh", "max"];

/**
 * The subset of a `Model` the level resolver reads. Stated structurally so the
 * resolver is testable without a registry or pi-ai at runtime.
 */
export interface ThinkingProfile {
  reasoning?: boolean;
  thinkingLevelMap?: Partial<
    Record<CanonicalThinkingLevel, string | null>
  > | null;
}

/**
 * The levels a target model can accept, using pi's own support rule
 * (`getSupportedThinkingLevels`): a non-reasoning model offers `off` alone; a
 * level mapped to `null` is unsupported; `xhigh`/`max` are unsupported unless
 * the map names them explicitly (they sit beyond most catalogs' declared
 * range, so silence is not a claim).
 */
export function supportedThinkingLevels(
  profile: ThinkingProfile | undefined,
): CanonicalThinkingLevel[] {
  if (!profile?.reasoning) return ["off"];
  const map = profile.thinkingLevelMap ?? null;
  return CANONICAL_THINKING_LEVELS.filter((level) => {
    const mapped = map ? map[level] : undefined;
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

/**
 * Resolve one requested level against one target model.
 *
 * Order of decisions:
 *   1. the model supports the requested level — take it;
 *   2. the request is a top name (`xhigh`/`max`) and the model declares the
 *      other top name — take that: they are pi's two spellings of one bucket,
 *      so a pinned ceiling does not drop to `high` on a route switch;
 *   3. otherwise the highest level the model supports AT OR BELOW the request,
 *      which keeps the switch from raising effort the caller did not ask for;
 *   4. otherwise the lowest level the model supports above the request (a model
 *      whose floor is above the request still has to answer);
 *   5. otherwise `off`.
 * An unknown level name (never produced by pi) falls to the model's floor.
 */
export function resolveThinkingLevel(
  profile: ThinkingProfile | undefined,
  requested: string,
): ModelThinkingLevel {
  const supported = supportedThinkingLevels(profile);
  const wanted = requested as CanonicalThinkingLevel;
  if (supported.includes(wanted)) return wanted;
  const requestedIndex = CANONICAL_THINKING_LEVELS.indexOf(wanted);
  if (requestedIndex === -1) return supported[0] ?? "off";
  if (TOP_LEVELS.includes(wanted)) {
    const other = wanted === "xhigh" ? "max" : "xhigh";
    if (supported.includes(other)) return other;
  }
  for (let i = requestedIndex; i >= 0; i--) {
    if (supported.includes(CANONICAL_THINKING_LEVELS[i])) {
      return CANONICAL_THINKING_LEVELS[i];
    }
  }
  for (let i = requestedIndex + 1; i < CANONICAL_THINKING_LEVELS.length; i++) {
    if (supported.includes(CANONICAL_THINKING_LEVELS[i])) {
      return CANONICAL_THINKING_LEVELS[i];
    }
  }
  return supported[0] ?? "off";
}
