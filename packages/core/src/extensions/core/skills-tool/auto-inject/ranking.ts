/**
 * Skills auto-inject — the deterministic catalog ranking and the delivery-state
 * filter (cooldown and slot budget) applied to the ranker's answer.
 */

import type { RankedEntry } from "../ranker.js";
import type { CachedSkill } from "./cached-skills.js";
import { COOLDOWN_TURNS, LOADED_COOLDOWN_TURNS, MAX_INJECTED } from "./constants.js";
import { extractKeywords } from "./keywords.js";
import { compareScored, corpusKeywordFrequency, matchSkill } from "./scoring.js";
import type { RelevanceReason } from "./scoring.js";
import type { InjectedSkill } from "./state.js";

export function filterRanked(
  entries: readonly RankedEntry[],
  byName: ReadonlyMap<string, CachedSkill>,
  injected: InjectedSkill[],
  currentTurn: number,
): { skill: CachedSkill; why: string }[] {
  if (!entries.length) return [];
  const available: { skill: CachedSkill; why: string }[] = [];
  for (const entry of entries) {
    const skill = byName.get(entry.name);
    if (!skill) continue;
    if (onCooldown(skill.name, injected, currentTurn)) continue;
    available.push({ skill, why: entry.why });
  }
  if (!available.length) return [];
  const active = injected.filter((i) => i.loadedTurn === undefined);
  const slotBudget = MAX_INJECTED - active.length;
  if (slotBudget <= 0) return [];
  return available.slice(0, slotBudget);
}

/**
 * Qualified entries beyond the slot budget, as advisory read pointers: each
 * carries the ranker's why clause and the skill's file path, no excerpt and no
 * body. A skill on cooldown is skipped here exactly as it is for a slot, so a
 * recent suggestion is not re-named.
 */
export function filterAlsoRead(
  entries: readonly RankedEntry[],
  byName: ReadonlyMap<string, CachedSkill>,
  injected: InjectedSkill[],
  currentTurn: number,
  exclude: ReadonlySet<string>,
  limit: number,
): { skill: CachedSkill; why: string }[] {
  if (!entries.length || limit <= 0) return [];
  const out: { skill: CachedSkill; why: string }[] = [];
  for (const entry of entries) {
    if (exclude.has(entry.name)) continue;
    const skill = byName.get(entry.name);
    if (!skill) continue;
    if (onCooldown(skill.name, injected, currentTurn)) continue;
    out.push({ skill, why: entry.why });
    if (out.length >= limit) break;
  }
  return out;
}

// Deterministic ranking for the catalog read

/**
 * Declared margin: a gap smaller than this between the first and second
 * qualified skill means the top is a coin flip, and the read says so
 * (`thin-margin`) instead of presenting the order as a decision. The number is
 * deliberate, not measured: one description keyword (+1) is exactly the
 * distance the scorer says is too weak to qualify a skill on its own
 * (MIN_NON_NAME_SIGNALS), so a lead that one extra weak hit could erase is not
 * a lead.
 */
export const RANK_MARGIN_THRESHOLD = 2;

/**
 * A task text shorter than this cannot carry a ranking signal: a greeting or a
 * two-word nudge names no domain, so the deterministic tier reports itself
 * short rather than confidently wrong.
 */
export const RANK_SHORT_TASK_CHARS = 24;

/** Why the deterministic tier answered the way it did. */
export type RankingBasis =
  | "no-task"
  | "short-task"
  | "no-score"
  | "unambiguous"
  | "tie"
  | "thin-margin";

/** One skill as the ranking read consumes it: match evidence plus its label. */
export interface RankedSkill {
  skill: CachedSkill;
  score: number;
  signals: number;
  evidenceDf: number;
  reason: RelevanceReason | null;
}

/** The deterministic tier's whole answer: an ordered list and a verdict on it. */
export interface DeterministicRanking {
  /** Qualified skills only, best first (the order the whisper ranks by). */
  ranked: RankedSkill[];
  /** True when the list cannot separate its own top — the escalation trigger. */
  ambiguous: boolean;
  basis: RankingBasis;
}

/**
 * Rank the catalog against a task text without a model. Pure given the cache.
 *
 * Ordering is the whisper's comparator (score, then distinct signals, then
 * summed evidence df, then name) so the two surfaces can never disagree about
 * which skill is better. `ambiguous` is the one thing the whisper does not
 * need: it decides every turn with slots and cooldowns, while a catalog read
 * shows the whole list and therefore must say when its own top is not decided
 * (a tie or a thin margin) or when the task text could not inform it at all.
 *
 * The verdict:
 *   no-task      — no task text at all; nothing to rank.
 *   short-task   — the text carries no significant keyword, or is shorter than
 *                  RANK_SHORT_TASK_CHARS: nothing here can rank a catalog.
 *   no-score     — every skill scored zero: unambiguous (nothing applies).
 *   tie          — the top two score the same: ambiguous.
 *   thin-margin  — the top two sit closer than RANK_MARGIN_THRESHOLD: ambiguous.
 *   unambiguous  — one skill leads the field by at least the margin.
 */
export function rankSkillsDeterministic(
  skills: CachedSkill[],
  taskText: string,
): DeterministicRanking {
  const text = (taskText ?? "").trim();
  if (!text) return { ranked: [], ambiguous: false, basis: "no-task" };
  const keywords = extractKeywords(text);
  const ranked: RankedSkill[] = [];
  if (keywords.length) {
    const keywordDf = corpusKeywordFrequency(keywords, skills);
    for (const skill of skills) {
      const match = matchSkill(skill, keywords, text, keywordDf);
      if (match.score <= 0) continue;
      ranked.push({
        skill,
        score: match.score,
        signals: match.signals,
        evidenceDf: match.evidenceDf,
        reason: match.reason,
      });
    }
  }
  ranked.sort(compareScored);
  if (text.length < RANK_SHORT_TASK_CHARS || !keywords.length) {
    return { ranked, ambiguous: true, basis: "short-task" };
  }
  if (!ranked.length) return { ranked, ambiguous: false, basis: "no-score" };
  if (ranked.length === 1) return { ranked, ambiguous: false, basis: "unambiguous" };
  const margin = ranked[0].score - ranked[1].score;
  if (margin === 0) return { ranked, ambiguous: true, basis: "tie" };
  if (margin < RANK_MARGIN_THRESHOLD) return { ranked, ambiguous: true, basis: "thin-margin" };
  return { ranked, ambiguous: false, basis: "unambiguous" };
}

/**
 * Cooldown gate: the global floor applies to every injection; a skill that
 * was loaded after its injection additionally cools down for
 * LOADED_COOLDOWN_TURNS from the load (it is already in context).
 */
function onCooldown(name: string, injected: InjectedSkill[], currentTurn: number): boolean {
  const prev = injected.find((i) => i.name === name);
  if (!prev) return false;
  if (currentTurn - prev.turnNumber < COOLDOWN_TURNS) return true;
  if (prev.loadedTurn !== undefined && currentTurn - prev.loadedTurn < LOADED_COOLDOWN_TURNS) {
    return true;
  }
  return false;
}
