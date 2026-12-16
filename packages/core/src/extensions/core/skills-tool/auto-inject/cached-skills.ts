/**
 * Skills auto-inject — the module-level visible-skill cache and its accessors
 * (written by skill-cache.ts's setCachedSkills).
 */

import type { CatalogEntry } from "../loading-guidance.js";
import type { TriggerSource } from "../skill-triggers.js";

// Cached skills access
// Populated by prompt-builder's before_agent_start via setCachedSkills().
// The single module-level skill cache: skill-cache.ts writes it through
// updateSkillCache, and auto-inject reads it through getCachedSkills.

export interface CachedSkill {
  name: string;
  filePath: string;
  description: string;
  baseDir: string;
  sourceInfo?: { source?: string; package?: string };
  /** pi frontmatter flag: excluded from model selection (explicit invocation only). */
  disableModelInvocation?: boolean;
  /** Frontmatter trigger phrases (setCachedSkills resolves them from SKILL.md). */
  triggers?: string[];
  /** Which source authored each phrase (the row's evidence label). */
  triggerSources?: Record<string, TriggerSource>;
  /** Tool families the file's `governs:` declaration claims (skill-families.ts). */
  families?: string[];
}

// Shared module-level variable rather than a per-module copy: the import
// cycle is safe — skill-cache.ts calls setCachedSkills, auto-inject reads
// getCachedSkills.
let _skillsCache: CachedSkill[] = [];

/** Called by skill-cache.ts's setCachedSkills to write the cache. */
export function updateSkillCache(skills: CachedSkill[]): void {
  _skillsCache = skills;
}

/** The current cache, for the handlers that walk it. */
export function getCachedSkills(): CachedSkill[] {
  return _skillsCache;
}

/**
 * The visible catalog as the prompt floor renders it (see loading-guidance.ts):
 * every cached skill model selection may route to, with the description and
 * path the row needs. Read from this module because the cache lives here; the
 * floor's read root is derived from the paths, never hardcoded.
 */
export function getCachedVisibleSkills(): CatalogEntry[] {
  return _skillsCache
    .filter((s) => !s.disableModelInvocation)
    .map((s) => ({ name: s.name, description: s.description, filePath: s.filePath }));
}

/**
 * Resolve a skill name from a read-tool result: the SKILL.md frontmatter
 * signature (`---\nname: <name>`) first, then the file path against the
 * cached catalog. Returns undefined when the read is not a skill load.
 *
 * Exported for the read-detector tests (the list→read load path): the
 * function is pure given the module-level cache, which tests seed via
 * updateSkillCache().
 */
export function skillNameFromRead(filePath: string | undefined, text: string): string | undefined {
  const fm = text.match(/^\s*---\s*\r?\n\s*name:\s*([^\s]+)/);
  if (fm) return fm[1];
  if (filePath) {
    const hit = _skillsCache.find((s) => s.filePath === filePath);
    if (hit) return hit.name;
    const base = filePath.split(/[\\/]/).pop() ?? "";
    if (base === "SKILL.md") {
      const dir = filePath.split(/[\\/]/).slice(-2, -1)[0] ?? "";
      const byDir = _skillsCache.find((s) => s.name === dir);
      if (byDir) return byDir.name;
    }
  }
  return undefined;
}
