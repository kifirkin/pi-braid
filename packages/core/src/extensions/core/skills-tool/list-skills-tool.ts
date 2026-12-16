/**
 * The `list_skills` tool registration: catalog schema and execute handler.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Static } from "typebox";
import { noteObligationListed } from "./auto-inject.js";
import { resolveRanking } from "./catalog-ranking.js";
import { formatSource, getCachedSkills } from "./skill-cache.js";
import {
  clampSectionsMax,
  DEFAULT_SECTIONS_MAX,
  SECTIONS_MAX_LIMIT,
  readSkillReach,
} from "./reach.js";
import { checkArgumentValues } from "../../../lib/utils/argument-report.js";

/**
 * `list_skills` arguments: one action, one page of the catalog.
 *
 * The action is named here rather than inferred, because a pager call and a
 * full-catalog call are the same call and the schema is what the model reads
 * before choosing. The tool fills it when the call omits it (`prepareArguments`
 * below), so a bare pager call behaves as the listing it obviously is while an
 * unknown action is still refused.
 */
const listSkillsSchema = Type.Object({
  action: Type.Literal("list", {
    description:
      "list = paginated catalog with per-skill reach (reachable, lines, bytes, chars, estTokens, sectionCount, sections)",
  }),
  page: Type.Optional(
    Type.Number({
      minimum: 1,
      description:
        "Page number, for a caller that wants a window: naming it (or pageSize) is what paginates at all",
    }),
  ),
  pageSize: Type.Optional(
    Type.Number({
      minimum: 1,
      maximum: 50,
      default: 10,
      description:
        "Entries per page when paginating; omit both page and pageSize to get the whole catalog",
    }),
  ),
  sectionsMax: Type.Optional(
    Type.Number({
      minimum: 0,
      maximum: SECTIONS_MAX_LIMIT,
      default: DEFAULT_SECTIONS_MAX,
      description: "Headings reported per skill; 0 omits the section list and keeps sectionCount",
    }),
  ),
  rank: Type.Optional(
    Type.Union([Type.Literal("relevance"), Type.Literal("catalog")], {
      default: "catalog",
      description:
        "catalog (default) = the whole catalog in the prompt's own order, unchanged call to call; relevance = order by fit to the current task, with per-row evidence and a ranking verdict",
    }),
  ),
});

/**
 * Result shape of `list_skills`: the payload its text content serialises,
 * declared so a codemode script receives it as an object instead of
 * re-parsing the text and guessing. A row is the catalog entry plus the reach
 * price (`reach.ts`); an unreachable file reports only `reachable` and
 * `bytes`, so every price field is optional.
 */
const listSkillsOutputSchema = Type.Object({
  page: Type.Number(),
  pageSize: Type.Number(),
  total: Type.Number(),
  hasMore: Type.Boolean(),
  ranking: Type.Optional(
    Type.Object({
      tier: Type.Literal("keyword"),
      basis: Type.Union([
        Type.Literal("no-task"),
        Type.Literal("short-task"),
        Type.Literal("no-score"),
        Type.Literal("unambiguous"),
        Type.Literal("tie"),
        Type.Literal("thin-margin"),
      ]),
      policy: Type.String(),
    }),
  ),
  skills: Type.Array(
    Type.Object({
      name: Type.String(),
      filePath: Type.String(),
      description: Type.String(),
      source: Type.String(),
      reachable: Type.Boolean(),
      lines: Type.Optional(Type.Number()),
      bytes: Type.Optional(Type.Number()),
      chars: Type.Optional(Type.Number()),
      estTokens: Type.Optional(Type.Number()),
      sectionCount: Type.Optional(Type.Number()),
      sections: Type.Optional(
        Type.Array(Type.Object({ line: Type.Number(), text: Type.String() })),
      ),
      relevance: Type.Optional(Type.Object({ score: Type.Number(), reason: Type.String() })),
    }),
  ),
});

export function registerListSkillsTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "list_skills",
    label: "List Skills",
    description:
      "Discover skills on demand: the catalog (name, filePath, description, source) with each skill's reach (reachable, lines, bytes, chars, estTokens, sectionCount, section headings with line numbers), so the price of a read is visible before the read. By default it answers the whole catalog in the order the prompt renders it — the same list, unchanged call to call; pass page/pageSize to look at a window of it, or rank: 'relevance' to order it against the current task (rows then carry relevance {score, reason} and the response carries ranking {tier, basis, policy}). `read` a SKILL.md to load it.",
    parameters: listSkillsSchema,
    outputSchema: listSkillsOutputSchema,
    // Paging without an action is a listing call: fill the action the call
    // implies before pi validates, and refuse a guessed value with the accepted
    // one named. The schema above stays the only description of the contract.
    prepareArguments: (args: unknown) => {
      const prepared =
        args && typeof args === "object" && (args as { action?: unknown }).action == null
          ? { ...args, action: "list" }
          : args;
      checkArgumentValues("list_skills", listSkillsSchema, prepared);
      return prepared as Static<typeof listSkillsSchema>;
    },
    execute: async (_id, params, signal, _onUpdate, ctx) => {
      // Pagination is opt-in: a call that names no page and no page size asks
      // for the catalog, and the catalog is what it gets. The window exists for
      // a caller that wants one, and it defaults to the shipped page length.
      const pageAsked = params.page != null || params.pageSize != null;
      const sectionsMax = clampSectionsMax(params.sectionsMax);
      const rank = (params.rank as "relevance" | "catalog" | undefined) ?? "catalog";
      // Explicit-invocation-only skills stay out of the catalog; the cache
      // itself stays unfiltered for the read-detector that counts explicit
      // loads.
      const visible = getCachedSkills().filter((s) => !s.disableModelInvocation);
      const answer = resolveRanking(ctx, visible, { rank });
      const total = answer.order.length;
      const page = pageAsked ? ((params.page as number) ?? 1) : 1;
      const pageSize = pageAsked ? ((params.pageSize as number) ?? 10) : total;
      const start = pageAsked ? (page - 1) * pageSize : 0;
      const slice = answer.order.slice(start, start + pageSize);
      const hasMore = start + pageSize < total;

      const skills = slice.map((s) => ({
        name: s.name,
        filePath: s.filePath,
        description: (s.description ?? "").slice(0, 280),
        source: formatSource(s),
        ...readSkillReach(s.filePath, sectionsMax),
        // Evidence where it exists: a row with no match carries no relevance
        // field. Every row paying ~60 bytes for "nothing matched" pushed the
        // shipped page past its measured prompt budget (12.0KB -> 12.8KB), and
        // the empty object carried no information the absence does not.
        ...(answer.relevance.has(s.name) ? { relevance: answer.relevance.get(s.name) } : {}),
      }));

      // A listed row is one of the session's obligation legs: the catalog is
      // where a body becomes findable without a whisper. Recorded before the
      // response is built so the row and the page describe the same read.
      noteObligationListed(
        ctx,
        skills.map((s) => s.name),
      );

      // The text content is this object serialised, and the same object is what
      // a script receives; the model's text cannot drift from the declaration.
      const payload: Static<typeof listSkillsOutputSchema> = {
        page,
        pageSize,
        total,
        hasMore,
        ...(answer.ranking ? { ranking: answer.ranking } : {}),
        skills,
      };

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(payload, null, 2),
          },
        ],
        details: {
          total,
          page,
          pageSize,
          hasMore,
          returned: skills.length,
          ...(answer.ranking ? { tier: answer.ranking.tier, basis: answer.ranking.basis } : {}),
        },
        structuredContent: payload,
      };
    },
  });
}
