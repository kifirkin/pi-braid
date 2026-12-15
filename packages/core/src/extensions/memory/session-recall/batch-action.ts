/**
 * The `batch` action of the `session` tool: pattern aggregation across sessions
 * by project and month, led by ranked matched passages.
 */

import { basename } from "node:path";
import { asyncExists } from "../../../lib/utils/async-fs.js";
import {
  getSessionsDir,
  projectFromPath,
  pathMatchesProject,
  dateFromPath,
  searchFiles,
  excludeSessionPath,
} from "./search.js";
import { callingSessionFile, batchPassages } from "./action-helpers.js";
import { positiveLimit } from "./schema.js";

export async function runBatchAction(params: any, _ctx: any): Promise<any> {
  if (!params.pattern) {
    return {
      content: [{ type: "text" as const, text: "action=batch requires 'pattern' parameter" }],
      details: { error: true, action: "batch" },
    };
  }
  const sessionsDir = getSessionsDir(_ctx);
  if (!(await asyncExists(sessionsDir))) {
    return {
      content: [{ type: "text" as const, text: "No sessions directory found." }],
      details: { error: true, matchCount: 0 },
    };
  }
  const ownSession = callingSessionFile(_ctx);
  const allMatches = excludeSessionPath(await searchFiles(params.pattern, sessionsDir), ownSession);
  if (allMatches.length === 0) {
    return {
      content: [
        {
          type: "text" as const,
          text: `No sessions found matching "${params.pattern}".`,
        },
      ],
      details: { matchCount: 0, pattern: params.pattern },
    };
  }

  const projectFilter =
    params.project === "all" ? null : (params.project ?? (_ctx?.cwd ? basename(_ctx.cwd) : null));
  let filtered = allMatches;
  if (projectFilter) {
    filtered = allMatches.filter((m) => pathMatchesProject(m.path, projectFilter));
  }

  if (params.since) {
    const sinceTs = new Date(params.since + "T00:00:00.000Z").getTime();
    if (!isNaN(sinceTs)) {
      filtered = filtered.filter((m) => {
        const dateStr = dateFromPath(m.path);
        if (!dateStr || dateStr === "unknown") return false;
        return new Date(dateStr + "T00:00:00.000Z").getTime() >= sinceTs;
      });
    }
  }

  if (filtered.length === 0) {
    return {
      content: [
        {
          type: "text" as const,
          text: `No sessions found matching "${params.pattern}" with the given filters.`,
        },
      ],
      details: { matchCount: 0, pattern: params.pattern },
    };
  }

  filtered.sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));

  // Aggregate by project
  const byProject: Record<string, number> = {};
  for (const m of filtered) {
    const proj = projectFromPath(m.path);
    byProject[proj] = (byProject[proj] || 0) + m.count;
  }

  // Aggregate by month
  const byMonth: Record<string, number> = {};
  for (const m of filtered) {
    const dateStr = dateFromPath(m.path);
    if (dateStr && dateStr !== "unknown") {
      const month = dateStr.slice(0, 7); // YYYY-MM
      byMonth[month] = (byMonth[month] || 0) + m.count;
    }
  }

  // Total matches
  const totalMatches = filtered.reduce((sum, m) => sum + m.count, 0);

  // Top N sessions. A blank limit is read as absent (see positiveLimit),
  // never as the old unbounded mode.
  const limit = positiveLimit(params.limit) ?? 10;
  const topSessions = filtered.slice(0, limit);

  // The result leads with passages, not a count: aggregate numbers
  // say how much matched, never what matched. Reads are bounded by
  // the session limit above and MAX_BATCH_LINES below.
  const passages = await batchPassages(topSessions, params.pattern);

  const lines: string[] = [
    `## Batch: "${params.pattern}"`,
    ``, //
  ];
  if (passages.length > 0) {
    lines.push(`**Matched lines** (${passages.length} of ${totalMatches} matches, ranked):`);
    lines.push(...passages);
  } else {
    lines.push(
      `**Matched lines:** none rendered - the matching sessions carry the pattern only in ` +
        `text this reader does not extract (tool results, metadata).`,
    );
  }
  lines.push("");
  lines.push(
    `**Aggregates:** ${totalMatches} match${totalMatches === 1 ? "" : "es"} in ${filtered.length} session${filtered.length === 1 ? "" : "s"}`,
  );
  lines.push("");

  // By project
  const projectEntries = Object.entries(byProject).sort((a, b) => b[1] - a[1]);
  lines.push("**By project:**");
  for (const [proj, count] of projectEntries) {
    lines.push(`  ${proj}: ${count}`);
  }
  lines.push("");

  // By month (timeline)
  const monthEntries = Object.entries(byMonth).sort((a, b) => a[0].localeCompare(b[0]));
  lines.push("**By month:**");
  for (const [month, count] of monthEntries) {
    lines.push(`  ${month}: ${count}`);
  }
  lines.push("");

  // Top sessions
  lines.push("**Top sessions:**");
  for (const m of topSessions) {
    const date = dateFromPath(m.path);
    const proj = projectFromPath(m.path);
    lines.push(`  ${date} ${proj}: ${m.count} matches`);
    lines.push(`    ${m.path}`);
  }

  return {
    content: [{ type: "text" as const, text: lines.join("\n") }],
    details: {
      action: "batch",
      pattern: params.pattern,
      totalMatches,
      sessionCount: filtered.length,
      renderedPassages: passages.length,
      selfSessionExcluded: Boolean(ownSession),
      byProject: projectEntries,
      byMonth: monthEntries,
      topSessions: topSessions.map((m) => ({
        path: m.path,
        date: dateFromPath(m.path),
        project: projectFromPath(m.path),
        matches: m.count,
      })),
      appliedFilters: {
        project: projectFilter,
        since: params.since ?? null,
        limit,
      },
    },
  };
}
