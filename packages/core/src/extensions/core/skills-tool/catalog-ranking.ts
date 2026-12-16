/**
 * Catalog ranking: the deterministic order behind a `list_skills` relevance
 * read.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSkillsRankingMode } from "../../../lib/config/braid-settings.js";
import type { SkillsRankingMode } from "../../../lib/config/braid-settings.js";
import { rankSkillsDeterministic } from "./auto-inject.js";
import type { DeterministicRanking, RankedSkill, RelevanceReason } from "./auto-inject.js";
import { catalogOrder } from "./loading-guidance.js";
import type { CachedSkill } from "./skill-cache.js";

// Relevance ranking: the deterministic order
//
// A model tier was built here and measured against this scorer: it never lost
// a case and won the two prose prompts the scorer misses, but it did not clear
// its pre-registered bar, and a tier that buys two wins with a call on every
// ambiguous read is a finding about the scorer, not a feature. So the read is
// answered by rankSkillsDeterministic() alone: no provider, no cache, no
// counters. The `braid.skills.ranking` setting and the `ranking` report
// survive because they are the seam a later tier plugs into.

/** The evidence label a row reports (see RelevanceReason in auto-inject.ts). */
export type RowRelevanceReason = RelevanceReason;

/** What a ranked row says about its own position. */
export interface RowRelevance {
  /** The deterministic score behind the row. */
  score: number;
  reason: RowRelevanceReason;
}

/** Why the deterministic verdict is what it is, and who answered. */
export interface RankingReport {
  /** Always "keyword": the deterministic scorer is the only tier. */
  tier: "keyword";
  basis: DeterministicRanking["basis"];
  /**
   * The configured `braid.skills.ranking` value, echoed so an operator can see
   * what the policy asked for. Only "keyword" has an implementation today; the
   * other two are reserved for a model tier that was measured and not kept, and
   * they evaluate to the keyword path.
   */
  policy: SkillsRankingMode;
}

/**
 * The current task text: the newest user message on the live branch.
 *
 * A tool call carries no prompt of its own and pi hands tools no turn prompt,
 * but the branch does — and its newest user message is the task the agent is
 * working on. A resumed session therefore ranks against its real task even
 * though this process never saw the prompt arrive. Best-effort: no branch, an
 * unreadable entry, or a non-text message yields "", and the caller then
 * returns the catalog order rather than inventing a task.
 */
export function currentTaskText(ctx: ExtensionContext): string {
  try {
    const sm = (ctx as { sessionManager?: { getBranch?: () => unknown[] } }).sessionManager;
    const branch = sm?.getBranch?.() ?? [];
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i] as { type?: string; message?: { role?: string; content?: unknown } };
      if (entry?.type !== "message" || entry.message?.role !== "user") continue;
      const content = entry.message.content;
      if (typeof content === "string") return content;
      if (Array.isArray(content)) {
        return content
          .map((part) => part as { type?: string; text?: string })
          .filter((part) => part?.type === "text" && typeof part.text === "string")
          .map((part) => part.text as string)
          .join("\n");
      }
      return "";
    }
  } catch {
    // Best-effort: a stale ctx or an absent tree yields no text.
  }
  return "";
}

/** Reorder `skills` by `names`, appending everything the list did not mention. */
function orderByNames(skills: CachedSkill[], names: string[]): CachedSkill[] {
  const byName = new Map(skills.map((s) => [s.name, s]));
  const out: CachedSkill[] = [];
  for (const name of names) {
    const skill = byName.get(name);
    if (!skill) continue;
    byName.delete(name);
    out.push(skill);
  }
  for (const skill of skills) if (byName.has(skill.name)) out.push(skill);
  return out;
}

/** One catalog read's complete ranking answer. */
export interface RankingAnswer {
  order: CachedSkill[];
  /** Absent for `rank: "catalog"` — an unranked read has no tier or evidence. */
  ranking?: RankingReport;
  relevance: Map<string, RowRelevance>;
}

/**
 * Resolve the catalog order for one read.
 *
 * `keyword` and `catalog` are the two answers: the deterministic ranking (with
 * its verdict on how confident that ranking is), or the plain catalog. A
 * missing task text is nobody's question, so the catalog order stands and the
 * report says `no-task` rather than pretending to rank.
 */
export function resolveRanking(
  ctx: ExtensionContext,
  skills: CachedSkill[],
  options: { rank: "relevance" | "catalog"; policy?: SkillsRankingMode },
): RankingAnswer {
  if (options.rank === "catalog") return { order: catalogOrder(skills), relevance: new Map() };

  const det = rankSkillsDeterministic(skills, currentTaskText(ctx));
  const relevance = new Map<string, RowRelevance>();
  for (const row of det.ranked) relevance.set(row.skill.name, rowOf(row));
  const order =
    det.basis === "no-task"
      ? skills
      : orderByNames(
          skills,
          det.ranked.map((row) => row.skill.name),
        );
  return {
    order,
    ranking: {
      tier: "keyword",
      basis: det.basis,
      policy: options.policy ?? getSkillsRankingMode(),
    },
    relevance,
  };
}

/** A ranked row as the response reports it (only rows with evidence get here). */
function rowOf(row: RankedSkill): RowRelevance {
  return { score: row.score, reason: row.reason ?? "description" };
}
