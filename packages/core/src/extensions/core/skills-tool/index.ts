/**
 * list_skills tool — on-demand skill discovery.
 *
 * The full skill catalog is NOT rendered in-prompt (bloat reduction).
 * Instead, the agent calls this tool to discover skills by name,
 * description, path, and source, then reads the chosen SKILL.md via
 * the `read` tool. Tool output is transient — compact after reading.
 *
 * Populated by prompt-builder's `before_agent_start` via `setCachedSkills()`.
 * The cache lives in auto-inject/cached-skills.ts and is read through
 * skill-cache.ts.
 *
 * One action:
 *   list — paginated catalog (name, filePath, description, source, reach),
 *          ordered by relevance to the current task unless `rank: "catalog"`.
 *
 * Each row carries the price of the read it names (see reach.ts): reachable,
 * lines, bytes, chars, a token estimate, the file's heading count, and as many
 * of its headings as the caller asked for. Picking a skill is picking a read,
 * and a price is what makes that pick rational.
 *
 * The ordering is the deterministic scorer's answer (see `resolveRanking`):
 * auto-inject.ts owns the ranking, and this handler owns only what needs the
 * extension context — the task text (from the session branch) and the
 * `braid.skills.ranking` policy, which is read and echoed rather than acted on
 * while this read has no model tier of its own.
 *
 * The whisper's relevance judgement is a different surface and a different
 * engine: it asks the utility model (see ranker.ts). This read keeps the scorer
 * because a tool call the model made on purpose is not the automatic delivery
 * the whisper is, and reordering a catalog the caller can already see does not
 * justify a model call inside a tool result.
 *
 * Also registers `skill_stats` — the adoption counter surface.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerAutoInject } from "./auto-inject.js";
import { PROCESS_VOCABULARY } from "./process-vocabulary.js";
import { registerSubjectWordSet } from "../../../lib/memory/subject-word-sets.js";
import { registerListSkillsTool } from "./list-skills-tool.js";
import { registerSkillStatsTool } from "./skill-stats-tool.js";

export { setCachedSkills, getCachedVisibleSkillNames } from "./skill-cache.js";
export { currentTaskText, resolveRanking } from "./catalog-ranking.js";
export type {
  RowRelevanceReason,
  RowRelevance,
  RankingReport,
  RankingAnswer,
} from "./catalog-ranking.js";

// Extension factory:

export default function skillsToolExtension(pi: ExtensionAPI): void {
  registerAutoInject(pi);
  // This side owns the vocabulary that names the loop rather than the work.
  // Memory's subject-term extractor reads it through the registry instead of
  // importing this extension, so the list stays single and the layer boundary
  // holds.
  registerSubjectWordSet("skills-tool/process-vocabulary", PROCESS_VOCABULARY);
  registerListSkillsTool(pi);
  registerSkillStatsTool(pi);
}
