/**
 * Skills auto-inject — the steer whisper: skill body reading and the two-tier
 * message renderer.
 */

import { readFileSync } from "node:fs";
import type { CachedSkill } from "./cached-skills.js";
import { FULL_BODY_MAX_CHARS, MAX_EXCERPT_CHARS } from "./constants.js";

// Steer Whisper Content

/**
 * Strip YAML frontmatter from a SKILL.md body. Pure.
 *
 * Agent Skills files open with `---\nkey: value...\n---`; the frontmatter
 * duplicates the metadata we already have (name/description), so the excerpt
 * starts at the actual instructions. Tolerant: files without frontmatter
 * (or with an unclosed `---` block) are returned as-is.
 */
export function stripSkillFrontmatter(content: string): string {
  const text = content.replace(/^\uFEFF/, "");
  if (!text.startsWith("---")) return text;
  const lines = text.split(/\r?\n/);
  if (lines.length < 3) return text;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      return lines
        .slice(i + 1)
        .join("\n")
        .trim();
    }
  }
  return text; // no closing delimiter — treat the whole doc as body
}

/**
 * Whole body when it fits, else a cut at a word boundary with the truncation
 * mark. Pure.
 *
 * One rule for both tiers: a pointer row's 300-character excerpt and a
 * first-class body at FULL_BODY_MAX_CHARS cut the same way, so a body ending
 * mid-word reads as a cut in either, and the cut lands at whitespace whenever
 * the text carries any in the last stretch before the cap.
 */
export function cutSkillBody(body: string, maxChars: number): string {
  if (body.length <= maxChars) return body;
  const cut = body.slice(0, maxChars);
  const boundary = cut.lastIndexOf(" ");
  return (boundary > maxChars * 0.6 ? cut.slice(0, boundary) : cut).trimEnd() + "…";
}

/**
 * Bounded excerpt of a skill body: strip frontmatter, trim, cap at maxChars,
 * mark truncation. Pure.
 */
export function extractSkillExcerpt(content: string, maxChars: number = MAX_EXCERPT_CHARS): string {
  return cutSkillBody(stripSkillFrontmatter(content).trim(), maxChars);
}

/**
 * Read a SKILL.md from disk and return a bounded body excerpt.
 * Returns "" on any error (missing file, unreadable) — the caller falls
 * back to the skill description.
 */
export function readSkillExcerpt(filePath: string, maxChars: number = MAX_EXCERPT_CHARS): string {
  try {
    return extractSkillExcerpt(readFileSync(filePath, "utf-8"), maxChars);
  } catch {
    return "";
  }
}

/** A SKILL.md body as the whisper carries it, and whether the cap cut it. */
export interface SkillBody {
  text: string;
  truncated: boolean;
}

/**
 * Read a SKILL.md into a deliverable body at the body-tier cap.
 * Returns undefined on any error (missing file, unreadable) AND on an empty
 * body: the caller stays on the pointer tier, because a body that never
 * arrived must not be counted as delivered.
 */
export function readSkillBody(
  filePath: string,
  maxChars: number = FULL_BODY_MAX_CHARS,
): SkillBody | undefined {
  try {
    const body = stripSkillFrontmatter(readFileSync(filePath, "utf-8")).trim();
    if (!body) return undefined;
    return { text: cutSkillBody(body, maxChars), truncated: body.length > maxChars };
  } catch {
    return undefined;
  }
}

/** Collapse whitespace/newlines to single spaces for a one-line whisper bullet. */
function toOneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The whisper's opening line when every row is a pointer. */
const WHISPER_HEADER =
  "[SKILL SUGGESTION] These skills match your current task; their content is excerpted below:";

/** The closing catalog pointer every message carries. */
const WHISPER_TRAILER =
  "(Use `list_skills` to see all available skills; read a SKILL.md file for full context.)";

/** The opening line for the extra read pointers beside the slotted rows. */
const ALSO_HEADER = "Also suggested to read (read the SKILL.md if the task needs it):";

/** One also-read pointer: name, the ranker's why clause, and the read path. */
function alsoRow(skill: AlsoReadSkill): string {
  const why = toOneLine(skill.why).replace(/[.;,\s]+$/, "");
  return `- ${skill.name}: ${why} — read \`${skill.filePath}\` for the full skill.`;
}

/** The also-read block, or empty when no skill was named beside the slots. */
function alsoBlock(also: readonly AlsoReadSkill[]): string {
  return also.length ? [ALSO_HEADER, ...also.map(alsoRow)].join("\n") : "";
}

/**
 * One pointer row: a bounded body excerpt (or the description when the file
 * is unreadable), collapsed to one line, followed by the read pointer.
 */
function pointerRow(skill: CachedSkill): string {
  const excerpt = readSkillExcerpt(skill.filePath) || skill.description;
  // Strip the truncation mark (if any) — the read pointer follows immediately.
  const lead = toOneLine(excerpt)
    .slice(0, MAX_EXCERPT_CHARS)
    .replace(/\.\.\.$/, "")
    .replace(/…$/, "");
  return `- ${skill.name}: ${lead} — read \`${skill.filePath}\` for the full skill.`;
}

/** A skill named beyond the slot budget as an advisory read pointer. */
export interface AlsoReadSkill {
  name: string;
  filePath: string;
  why: string;
}

/** The body a whisper carried first-class, and whether the cap cut it. */
export interface DeliveredBody {
  name: string;
  truncated: boolean;
}

export interface WhisperContent {
  /** The message text. */
  text: string;
  /** The body carried first-class; absent when the message carried pointers only. */
  body?: DeliveredBody;
}

/**
 * Format the steer whisper for a recommendation, in two tiers.
 *
 * `fullBodySkill` names the one skill whose SKILL.md body the message carries
 * first-class. The caller decides it from the session's already-delivered set
 * (see pickFullBodySkill), so a re-match, an unreadable file or a skill this
 * session already received leaves the message on the pointer tier.
 *
 * `why` is the ranker's own clause for the leading row; when present the
 * opening line carries it, because "best match" is a claim and a claim without
 * its evidence is what this message used to be. The clause is printed on the
 * body tier only: the pointer tier's header makes no best-match claim to back.
 *
 * A body inside the cap is delivered whole and the message says so, which is
 * what makes the read call unnecessary for that skill; a body past it is cut
 * once at a word boundary, the file is named, and the message says the rest
 * is there. Every other row keeps the pointer tier: MAX_EXCERPT_CHARS of
 * body, one line, plus the path.
 *
 * The returned `body` is the fact the counter and the once-per-session record
 * are written from, and it is present only when a body actually landed.
 */
export function formatWhisperContent(
  skills: CachedSkill[],
  fullBodySkill?: string,
  why?: string,
  also: readonly AlsoReadSkill[] = [],
): WhisperContent {
  const lead = fullBodySkill ? skills.find((s) => s.name === fullBodySkill) : undefined;
  const body = lead ? readSkillBody(lead.filePath) : undefined;
  const alsoText = alsoBlock(also);
  if (!lead || !body) {
    const parts = [WHISPER_HEADER];
    if (alsoText) parts.push(alsoText);
    parts.push(skills.map(pointerRow).join("\n"), WHISPER_TRAILER);
    return { text: parts.join("\n") };
  }
  const rows = skills.filter((s) => s.name !== lead.name).map(pointerRow);
  const on = why ? `; ${why.replace(/[.;,\s]+$/, "")}` : "";
  const parts = [
    body.truncated
      ? `[SKILL SUGGESTION] ${lead.name} is the best match for this task${on}; its text is included below up to ${FULL_BODY_MAX_CHARS} characters.`
      : `[SKILL SUGGESTION] ${lead.name} is the best match for this task${on}; its full text is included below, so no read call is needed for it.`,
    "",
  ];
  if (alsoText) parts.push(alsoText, "");
  parts.push(
    body.truncated
      ? `## ${lead.name} (first ${FULL_BODY_MAX_CHARS} characters, \`${lead.filePath}\`)`
      : `## ${lead.name} (full text, \`${lead.filePath}\`)`,
    body.text,
  );
  if (body.truncated) {
    parts.push(
      "",
      `The rest of ${lead.name} is in \`${lead.filePath}\`; read it for the remainder.`,
    );
  }
  if (rows.length) parts.push("", rows.join("\n"));
  parts.push("", WHISPER_TRAILER);
  return { text: parts.join("\n"), body: { name: lead.name, truncated: body.truncated } };
}

/**
 * Format the steer whisper content for a set of recommended skills.
 *
 * `skills` arrives ranked (best first). The text is the pointer tier for
 * every row; pass `fullBodySkill` to deliver one body first-class — see
 * formatWhisperContent, which this delegates to.
 */
export function formatWhisper(
  skills: CachedSkill[],
  fullBodySkill?: string,
  also: readonly AlsoReadSkill[] = [],
): string {
  return formatWhisperContent(skills, fullBodySkill, undefined, also).text;
}

/**
 * Which skill the whisper may carry first-class: the best-ranked match, and
 * only while this session has not delivered that skill's body already.
 *
 * The rule fixes the payload at one body per message and one per skill per
 * session. A re-match is a pointer because the body is in context; a lower
 * rank is never expanded because the rank is what the body tier is for. Pure.
 */
export function pickFullBodySkill(
  ranked: readonly CachedSkill[],
  delivered: ReadonlySet<string>,
): string | undefined {
  const top = ranked[0];
  if (!top) return undefined;
  return delivered.has(top.name) ? undefined : top.name;
}
