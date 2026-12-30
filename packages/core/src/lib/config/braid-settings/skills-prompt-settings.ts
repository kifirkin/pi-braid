/**
 * Skills and prompt readers: the list_skills ranking mode, the skill inform
 * line, codemode section compaction, and the prompt prefix trims
 * (catalogFirstSentence, toolsGuidanceCompact).
 */

import { createLogger } from "../../core/logger.js";
import { readSettings } from "./read-settings.js";

const _log = createLogger("braid-settings");

// ── skills ranking (braid.skills.ranking) ──────────────────────────────────

/**
 * Which tier may answer the `list_skills` relevance ranking.
 *
 *   keyword — the deterministic scorer answers (the only implemented value;
 *             the default).
 *   auto    — reserved: the policy wrote down for a model tier that would
 *             answer only on an ambiguous deterministic verdict. Measured and
 *             not kept, so it currently evaluates to the keyword path.
 *   model   — reserved: the model answers whenever a task text exists. Same
 *             status as "auto".
 */
export type SkillsRankingMode = "auto" | "keyword" | "model";

export const SKILLS_RANKING_DEFAULT: SkillsRankingMode = "keyword";

/**
 * Resolve the ranking mode from a raw setting value. Unknown or malformed
 * values fall back to the default rather than guessing: a typo must not turn a
 * cheap catalog read into anything else. Pure.
 */
export function resolveSkillsRankingMode(raw: unknown): SkillsRankingMode {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return value === "keyword" || value === "model" || value === "auto"
    ? (value as SkillsRankingMode)
    : SKILLS_RANKING_DEFAULT;
}

/** Read braid.skills.ranking from settings.json (default: "keyword"). */
export function getSkillsRankingMode(): SkillsRankingMode {
  return resolveSkillsRankingMode(readSettings().braid?.skills?.ranking);
}

// ── skills inform (braid.skills.inform) ────────────────────────────────────

/**
 * What the skills module does when a completed call lands in a tool family a
 * visible skill's file declares with `governs:` and no read of that body is on
 * the session record.
 *
 *   off    - nothing. The declaration still feeds the applied leg of the
 *            session record; it is never spoken about. The default, because a
 *            skill body already has a voice in the suggestion whisper and a
 *            second one must be asked for.
 *   inform - one steer line per session per skill: the file path and the
 *            obligation. It observes a call that already ran; it never
 *            refuses, delays or rewrites one.
 */
export type SkillsInformMode = "off" | "inform";

export const SKILLS_INFORM_DEFAULT: SkillsInformMode = "off";

/**
 * Resolve the inform mode from a raw setting value. Unknown or malformed
 * values fall back to the default: a typo must never turn a whisper on. Pure.
 */
export function resolveSkillsInformMode(raw: unknown): SkillsInformMode {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return value === "inform" || value === "off"
    ? (value as SkillsInformMode)
    : SKILLS_INFORM_DEFAULT;
}

/** Read braid.skills.inform from settings.json (default: "off"). */
export function getSkillsInformMode(): SkillsInformMode {
  return resolveSkillsInformMode(readSettings().braid?.skills?.inform);
}

// ── codemode section compaction (braid.prompt.codemodeCompact) ─────────

/**
 * Shipped default: off. In only mode pi lists every hidden tool inside the
 * codemode section as a full script-call declaration, so the declarations
 * leave the tools channel and return in the prompt. Compacting keeps the
 * names and a one-line purpose and leaves the signature to `api()` /
 * `describeTool()`. Off by default because the section is pi's text and a
 * prompt change is the owner's call, not an extension's.
 */
export const CODEMODE_COMPACT_DEFAULT = false;

/** Warned once per process about a non-boolean braid.prompt.codemodeCompact. */
let _warnedInvalidCodemodeCompact = false;

/**
 * Pure resolver for braid.prompt.codemodeCompact. Absent -> default OFF; a
 * boolean passes through; anything else warns once and falls back to OFF, so
 * a typo can never turn the rewrite on.
 */
export function resolveCodemodeCompact(raw: unknown): boolean {
  if (raw === undefined) return CODEMODE_COMPACT_DEFAULT;
  if (typeof raw === "boolean") return raw;
  if (!_warnedInvalidCodemodeCompact) {
    _warnedInvalidCodemodeCompact = true;
    _log.warn(
      "Invalid braid.prompt.codemodeCompact in settings.json - ignoring and " +
        `using the default (${CODEMODE_COMPACT_DEFAULT}). Expected a boolean.`,
      { value: raw },
    );
  }
  return CODEMODE_COMPACT_DEFAULT;
}

/** Read braid.prompt.codemodeCompact from settings.json (default: false). */
export function getCodemodeCompactEnabled(): boolean {
  return resolveCodemodeCompact(readSettings().braid?.prompt?.codemodeCompact);
}

// ── prompt prefix trims (braid.prompt.catalogFirstSentence / toolsGuidanceCompact) ──
// Two size levers over the seat prefix, both shipped ON: the skills catalog is
// nearly half the prompt and the tools inventory a further quarter. Only a
// literal boolean decides a lever; an absent key or any other value keeps the
// default, and an explicit false restores the uncompacted rendering.

export const CATALOG_FIRST_SENTENCE_DEFAULT = true;
export const TOOLS_GUIDANCE_COMPACT_DEFAULT = true;

/** Pure resolver for braid.prompt.catalogFirstSentence. */
export function resolveCatalogFirstSentence(raw: unknown): boolean {
  return typeof raw === "boolean" ? raw : CATALOG_FIRST_SENTENCE_DEFAULT;
}

/** Pure resolver for braid.prompt.toolsGuidanceCompact. */
export function resolveToolsGuidanceCompact(raw: unknown): boolean {
  return typeof raw === "boolean" ? raw : TOOLS_GUIDANCE_COMPACT_DEFAULT;
}

/** Whether the skills catalog renders each row's first sentence only. */
export function getCatalogFirstSentence(): boolean {
  return resolveCatalogFirstSentence(readSettings().braid?.prompt?.catalogFirstSentence);
}

/** Whether the Available tools inventory renders each row at half length. */
export function getToolsGuidanceCompact(): boolean {
  return resolveToolsGuidanceCompact(readSettings().braid?.prompt?.toolsGuidanceCompact);
}
