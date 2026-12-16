/**
 * The skills cache: frontmatter enrichment and visibility accessors.
 *
 * The cache itself lives in auto-inject/cached-skills.ts (the one module that
 * holds it); this module owns the write path that resolves triggers, governing
 * families and retired status, and the read faces callers use.
 */

import { createLogger } from "../../../lib/core/logger.js";
import { getCachedSkills, updateSkillCache } from "./auto-inject/cached-skills.js";
import { readSkillFrontmatter } from "./skill-triggers.js";
import type { TriggerSource } from "./skill-triggers.js";
import { readGovernedFamilies } from "./skill-families.js";

const log = createLogger("skills-tool");

// Skill cache rows (populated by before_agent_start)

export interface CachedSkill {
  name: string;
  filePath: string;
  description: string;
  baseDir: string;
  sourceInfo?: { source?: string; package?: string };
  /**
   * Excluded from model selection: pi's own frontmatter flag, or a status this
   * cache reads as retired (see RETIRED_STATUSES). Either way braid keeps the
   * skill out of the surfaces that advertise skills to the model, while the
   * file stays on disk and an explicit read of it still resolves.
   */
  disableModelInvocation?: boolean;
  /** Frontmatter trigger phrases, resolved from SKILL.md at cache time. */
  triggers?: string[];
  /** Which source authored each phrase (a ranking row reports it). */
  triggerSources?: Record<string, TriggerSource>;
}

/**
 * Statuses that mean the skill is no longer the place to look: its content
 * lives in a successor, or the file is kept as history. The vocabulary is the
 * pack's (a `status:` frontmatter key), and the exclusion is this module's:
 * no file is deleted, renamed or edited to make a skill stop being advertised.
 */
const RETIRED_STATUSES = new Set(["merged", "archived", "deprecated"]);

/** Whether a declared status retires the skill from model selection. */
function isRetiredStatus(status: string): boolean {
  return RETIRED_STATUSES.has(status);
}

/**
 * Called from prompt-builder's before_agent_start to populate the cache.
 * Resolves each skill's frontmatter trigger phrases here, once per turn:
 * the matcher scores triggers, pi's skill objects never carry them (fixed
 * shape), and the memoized read makes repeat turns stat-only.
 *
 * The same read answers the file's `status:`, and a retired status rides the
 * `disableModelInvocation` exclusion rather than a second one: every surface
 * that advertises skills already filters on that flag, so one derived field
 * keeps the catalog, the whisper, the at-use line and the accessors in
 * agreement. The row is still cached, so an explicit read of the file is still
 * recognized — the skill stops being advertised, not becoming unreadable.
 */
export function setCachedSkills(skills: CachedSkill[]): void {
  let retired = 0;
  const cachedSkills = skills.map((s) => {
    const { entries, status } = readSkillFrontmatter(s.filePath, s.description);
    const triggerSources: Record<string, TriggerSource> = {};
    for (const entry of entries) triggerSources[entry.phrase] = entry.source;
    const isRetired = isRetiredStatus(status);
    if (isRetired) retired++;
    return {
      ...s,
      triggers: entries.map((entry) => entry.phrase),
      triggerSources,
      // The families the file says its advice directs, resolved from the same
      // frontmatter read the phrases come from (one extra parse per file per
      // process). An empty list is a declaration of no family, not a miss.
      families: readGovernedFamilies(s.filePath),
      disableModelInvocation: s.disableModelInvocation === true || isRetired,
    };
  });
  // Sync with auto-inject subsystem (enriched cache — triggers ride along)
  updateSkillCache(cachedSkills);
  log.debug(
    `Cached ${skills.length} skills for list_skills tool` +
      (retired ? ` (${retired} retired by status)` : ""),
  );
}

/**
 * The installed visible skill names — the same set the list_skills catalog
 * serves (disableModelInvocation skills excluded). Source of truth for any
 * prompt text that must name only skills the catalog actually shows.
 */
export function getCachedVisibleSkillNames(): string[] {
  return getCachedSkills()
    .filter((s) => !s.disableModelInvocation)
    .map((s) => s.name);
}

/** Format a skill's source provenance for display. */
export function formatSource(skill: CachedSkill): string {
  const si = skill.sourceInfo;
  if (!si) return "unknown";
  const src = si.source || "unknown";
  const pkg = si.package;
  if (pkg) return `package:${pkg}`;
  if (src === "user") return "user-global";
  if (src === "project") return "project";
  return src;
}

/** The cache rows, read through the single cache module's accessor. */
export { getCachedSkills };
