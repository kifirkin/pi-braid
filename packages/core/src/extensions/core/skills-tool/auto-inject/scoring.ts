/**
 * Skills auto-inject — keyword relevance scoring for the catalog read
 * (matchSkill, scoreSkill, compareScored).
 */

import { tokenize } from "../../../../lib/utils/tokenize.js";
import { isProcessPhrase } from "../process-vocabulary.js";
import { triggerMatches } from "../skill-triggers.js";
import type { CachedSkill } from "./cached-skills.js";
import { COMMON_KEYWORD_DF, MIN_NON_NAME_SIGNALS } from "./constants.js";

// Relevance Scoring

/**
 * The text a skill contributes to the corpus-frequency count: its description
 * plus its own catalog path (`<dir>/skill.md`). Deliberately NOT the absolute
 * path: a checkout root puts its own directory names ("private", "packages",
 * a worktree name) in every one of the 22 documents — measured at df 22 for
 * `private`, `package`, `pack` and `core`, and different on every machine the
 * agent runs on. On description plus the skill's own directory those four
 * measure df 0, 1, 1 and 2; `skill` and `kill` stay catalog-wide because the
 * file itself is named SKILL.md, and the rarity gate is what removes them.
 * Lowercased; the matcher tests substrings. Pure.
 */
export function skillCorpusDocument(skill: CachedSkill): string {
  const tail = skill.filePath.toLowerCase().split(/[\\/]/).filter(Boolean).slice(-2).join("/");
  return `${skill.description.toLowerCase()} ${tail}`;
}

/**
 * Document frequency of each keyword across the cached skills: how many skill
 * documents contain it as a substring (the test every weak leg performs).
 * Computed once per turn from the cache, for the prompt's keywords only. Pure
 * given the cache.
 */
export function corpusKeywordFrequency(
  keywords: string[],
  skills: CachedSkill[],
): Map<string, number> {
  const docs = skills.map(skillCorpusDocument);
  const freq = new Map<string, number>();
  for (const kw of keywords) {
    let n = 0;
    for (const doc of docs) if (doc.includes(kw)) n++;
    freq.set(kw, n);
  }
  return freq;
}

/** One skill's match against a prompt: points, distinct signals, evidence rarity. */
export interface SkillMatch {
  /** Score the qualification bar and the ranking read (same scale as before). */
  score: number;
  /** Distinct matched signals: each trigger phrase, each distinct keyword. */
  signals: number;
  /** Summed document frequency of the matched keywords — lower is rarer. */
  evidenceDf: number;
  /** Strongest evidence behind the score; null when the skill did not qualify. */
  reason: RelevanceReason | null;
  /**
   * What the row stands on, one entry per term the row was awarded: the term
   * itself, the field it was found in, and whether it is dispatch vocabulary
   * (see PROCESS_VOCABULARY). The catalog read reports the row's strongest
   * term, so a row can never be read as more than the terms it matched.
   */
  terms: MatchTerm[];
  /**
   * True when the row matched on the dispatch's own vocabulary and nothing
   * else: a prompt saying `braid docs` reached braid-reference's phrase, which
   * is a fact about the dispatch, not about the task. The catalog read reports
   * it as such and never treats it as the row's reason.
   */
  processOnly: boolean;
  /**
   * True when the best evidence is the author's own relevance signal — an
   * authored phrase naming the work, or a keyword in the identity part of the
   * skill's name (never the class noun, never the weak legs).
   */
  identity: boolean;
}

/** One term a match was awarded, with the field that carried it. */
export interface MatchTerm {
  term: string;
  field: "trigger" | "heading" | "name" | "description" | "path";
  /** Dispatch vocabulary: recorded, printed, never qualifying. */
  process: boolean;
}

/**
 * What the strongest evidence for a row was. Short on purpose: a ranking row
 * says "trigger", not a sentence — the reader is choosing a read, not reading
 * an explanation.
 *
 *   trigger     — an authored phrase from frontmatter or the description tail
 *   heading     — an authored phrase from a `## trigger:` body heading
 *   name        — a keyword in the skill's own name
 *   description — a description or catalog-path keyword (the weak legs)
 */
export type RelevanceReason = "trigger" | "heading" | "name" | "description";

/** Evidence strength for the row's single `reason` field. */
const REASON_STRENGTH: Record<RelevanceReason, number> = {
  trigger: 4,
  heading: 3,
  name: 2,
  description: 1,
};

/**
 * Where a keyword occurs in a skill name: which token it names, and whether it
 * is that whole token or only its start. Null when it occurs nowhere.
 *
 * The spellings matter because they carry different authority. The third
 * answer — no occurrence — is the earlier fix: the name leg used to award
 * points to any substring anywhere in the name, so a corpus-common word ("line",
 * df 7 of 22) scored +2 for two coined names that ended -line and -pipeline and
 * carried the name-hit exemption from the qualification bar with it. A word
 * buried inside a coined token names the author's coinage, not the prompt's
 * subject; a word that starts a token still reads as the author's own
 * vocabulary ("engine" starting "engineer").
 */
function nameOccurrence(
  tokens: string[],
  kw: string,
): { index: number; form: "token" | "prefix" } | null {
  const exact = tokens.indexOf(kw);
  if (exact >= 0) return { index: exact, form: "token" };
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.length > kw.length && token.startsWith(kw)) return { index, form: "prefix" };
  }
  return null;
}

const NO_MATCH: SkillMatch = {
  score: 0,
  signals: 0,
  evidenceDf: 0,
  reason: null,
  terms: [],
  processOnly: false,
  identity: false,
};

/**
 * Score a skill against a set of keywords.
 *
 * Scoring rules:
 *   +3  skill name carries a keyword as a whole token (exact match)
 *   +2  skill name starts a token with a keyword, below the frequency gate
 *   +2  a trigger phrase occurs in the prompt (word-bounded)
 *   +1  skill description contains a keyword
 *   +1  the skill's own catalog path contains a keyword (e.g. "research" in
 *       "research/skill.md")
 *
 * A trigger hit counts as a name hit: the phrase is the skill author's own
 * relevance signal, so it qualifies the skill the same way a name match does.
 *
 * A whole-token match on the FINAL token of a compound name is the class noun:
 * the word the name shares with everything else of its kind ("improvement" for
 * a name ending -improvement, "quality" for one ending -quality). It scores —
 * identity vocabulary is ranked — but it qualifies nothing: a prompt about the
 * class carries that word anyway, so it cannot be evidence about this skill,
 * neither on its own nor as the second signal. The tokens before it are the
 * differentia the author chose to separate this skill from everything else of
 * that class; a match on one of them (or the whole name of a one-word skill)
 * qualifies.
 *
 * `keywordDf` is the corpus document frequency of the prompt's keywords (see
 * corpusKeywordFrequency). A keyword at COMMON_KEYWORD_DF or above scores
 * nothing on the weak legs, and nothing on the name leg's token-prefix rule:
 * a common word that only starts a token ("line" in "line-counting") is
 * vocabulary the catalog shares, not the skill's own. Passing no map scores
 * every keyword at full weight (the pre-rarity behavior, which the unit
 * fixtures pin).
 *
 * Qualification bar: a skill whose match never touches the identity part of
 * its name (see the class-noun rule below) must carry at least
 * MIN_NON_NAME_SIGNALS distinct signals — one description keyword is too weak
 * a signal and lets generic skills fire on almost any prompt. Identity and
 * trigger matches always qualify.
 *
 * `promptText` enables trigger matching; omit it where the raw prompt is not
 * available and only keyword scoring should run.
 *
 * A phrase made only of dispatch vocabulary (`braid docs`) scores and is
 * recorded, and qualifies nothing: a dispatch saying it is describing where it
 * runs, not what the work is (see PROCESS_VOCABULARY). A row whose whole
 * evidence is that vocabulary comes back with `processOnly` set, so the caller
 * can report it instead of picking it.
 *
 * Returns the zero match if the skill does not qualify and matched nothing.
 */
export function matchSkill(
  skill: CachedSkill,
  keywords: string[],
  promptText?: string,
  keywordDf?: ReadonlyMap<string, number>,
): SkillMatch {
  let score = 0;
  let signals = 0;
  let qualifying = 0;
  let evidenceDf = 0;
  let nameHit = false;
  let reason: RelevanceReason | null = null;
  const terms: MatchTerm[] = [];
  const noteReason = (candidate: RelevanceReason) => {
    if (!reason || REASON_STRENGTH[candidate] > REASON_STRENGTH[reason]) reason = candidate;
  };
  const name = skill.name.toLowerCase();
  const nameTokens = tokenize(name);
  // The class the name belongs to: the final token of a compound name.
  const classToken = nameTokens.length > 1 ? nameTokens.length - 1 : -1;
  const desc = skill.description.toLowerCase();
  const path = skill.filePath.toLowerCase().split(/[\\/]/).filter(Boolean).slice(-2).join("/");
  const dfOf = (kw: string) => keywordDf?.get(kw) ?? 0;

  for (const trig of skill.triggers ?? []) {
    if (triggerMatches(trig, promptText ?? "")) {
      score += 2;
      signals++;
      // A curated phrase is the rarest evidence a skill can offer: df 0. Its
      // provenance is what the row reports as its evidence label.
      const field = skill.triggerSources?.[trig] === "heading" ? "heading" : "trigger";
      const process = isProcessPhrase(trig);
      terms.push({ term: trig, field, process });
      noteReason(field);
      if (!process) {
        nameHit = true;
        qualifying++;
      }
    }
  }

  for (const kw of keywords) {
    const df = dfOf(kw);
    const occurrence = nameOccurrence(nameTokens, kw);
    // The class noun: the whole final token of a compound name. A word that
    // only starts that token ("engine" in "engineer") is already gated by
    // corpus frequency, so it keeps the weight of the author's own vocabulary;
    // the whole class token is what every skill of the class shares.
    const classNoun = occurrence?.form === "token" && occurrence.index === classToken;
    if (occurrence?.form === "token") {
      score += 3;
      signals++;
      evidenceDf += df;
      noteReason("name");
      terms.push({ term: kw, field: "name", process: false });
      if (!classNoun) {
        nameHit = true;
        qualifying++;
      }
      continue;
    }
    // Token-prefix match in name ("engine" starting "engineer", "improve"
    // starting "improvement"): ranked evidence, never a qualifying signal on its
    // own. A prefix is a shorter word that happens to start a longer one, and
    // the ordinary word is usually the prefix ("improve" for "improvement"), so
    // a prefix alone is exactly the one-shared-word case the bar exists to
    // refuse. The rarity gate stays: a corpus-common prefix earns nothing.
    if (occurrence?.form === "prefix" && df < COMMON_KEYWORD_DF) {
      score += 2;
      signals++;
      evidenceDf += df;
      noteReason("name");
      terms.push({ term: kw, field: "name", process: false });
      continue;
    }
    // Corpus-common keyword: the weak legs score nothing for it, so a prompt
    // full of generic vocabulary cannot buy a slot.
    if (df >= COMMON_KEYWORD_DF) continue;
    let weakHit = false;
    if (desc.includes(kw)) {
      score += 1;
      terms.push({ term: kw, field: "description", process: false });
      weakHit = true;
    }
    // File path matches (e.g. "research" in "research/SKILL.md")
    if (path.includes(kw)) {
      score += 1;
      terms.push({ term: kw, field: "path", process: false });
      weakHit = true;
    }
    // One signal per distinct keyword: a word present in both the description
    // and the path is one piece of evidence, not two. The score counts both
    // fields; the qualification bar counts the word once.
    if (weakHit) {
      signals++;
      qualifying++;
      evidenceDf += df;
      noteReason("description");
    }
  }

  if (!nameHit && qualifying < MIN_NON_NAME_SIGNALS) {
    // The row matched, and everything it matched was the dispatch's own
    // vocabulary: reportable (the whisper says what it matched and why it is
    // not the work), never qualifying for a slot.
    if (terms.length && terms.every((t) => t.process)) {
      return { score, signals, evidenceDf, reason, terms, processOnly: true, identity: false };
    }
    return NO_MATCH;
  }
  return { score, signals, evidenceDf, reason, terms, processOnly: false, identity: nameHit };
}

/** The score alone (see matchSkill for the rules and the rarity gate). */
export function scoreSkill(
  skill: CachedSkill,
  keywords: string[],
  promptText?: string,
  keywordDf?: ReadonlyMap<string, number>,
): number {
  return matchSkill(skill, keywords, promptText, keywordDf).score;
}

/**
 * A skill with its match evidence, as the catalog ranking consumes it. The
 * evidence fields are optional so a caller holding only a score still ranks;
 * they then default to zero and the name stays the tie-breaker.
 */
export interface ScoredSkill {
  skill: CachedSkill;
  score: number;
  signals?: number;
  evidenceDf?: number;
  /** Identity-grade evidence (see SkillMatch.identity); absent reads false. */
  identity?: boolean;
  /** Matched on dispatch vocabulary only (see SkillMatch.processOnly). */
  processOnly?: boolean;
  /** The terms the score was awarded for, as the message prints them. */
  terms?: MatchTerm[];
}

/**
 * The catalog read's comparator: score, then breadth of match (distinct
 * signals), then rarity of the evidence (summed document frequency), then
 * name. Pure.
 */
export function compareScored(a: ScoredSkill, b: ScoredSkill): number {
  return (
    b.score - a.score ||
    (b.signals ?? 0) - (a.signals ?? 0) ||
    (a.evidenceDf ?? 0) - (b.evidenceDf ?? 0) ||
    a.skill.name.localeCompare(b.skill.name)
  );
}

/**
 * Apply the session's delivery state to the ranker's rows. Pure.
 *
 * The order is the model's, not a score's: the ranker answered which skills
 * apply and in what order, and re-sorting that answer here would be a second
 * relevance judgement with no evidence behind it. What delivery state adds is
 * only what the model cannot know: a skill suggested within COOLDOWN_TURNS is
 * still in context, and a slot held by an unloaded suggestion bounds how many
 * bodies one turn may carry.
 *
 * A loaded skill releases its slot (its body is in the agent's context) and
 * keeps its longer cooldown, unchanged from the rule the matcher obeyed.
 */
