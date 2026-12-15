/**
 * The `stats` action of the `session` tool: session-file count, size, and
 * distribution by project and month.
 */

import { asyncExists } from "../../../lib/utils/async-fs.js";
import { getSessionsDir, walkJsonlFiles } from "./search.js";
import { collectSessionStats } from "./stats.js";
import { positiveLimit } from "./schema.js";

export async function runStatsAction(params: any, _ctx: any): Promise<any> {
  const sessionsDir = getSessionsDir(_ctx);
  if (!(await asyncExists(sessionsDir))) {
    return {
      content: [{ type: "text" as const, text: "No sessions directory found." }],
      details: { error: true, matchCount: 0 },
    };
  }

  const allFiles = await walkJsonlFiles(sessionsDir);
  if (allFiles.length === 0) {
    return {
      content: [{ type: "text" as const, text: "No session files found." }],
      details: { sessionCount: 0 },
    };
  }

  const projectFilter = params.project === "all" ? null : (params.project ?? null);

  const sinceTs = params.since ? new Date(params.since + "T00:00:00.000Z").getTime() : null;
  const untilTs = params.until ? new Date(params.until + "T23:59:59.999Z").getTime() : null;

  // Stat each file: size, project, date, archive class
  const {
    entries: sessionStats,
    totalSize,
    archives,
  } = await collectSessionStats(allFiles, {
    project: projectFilter,
    since: sinceTs,
    until: untilTs,
  });

  if (sessionStats.length === 0) {
    return {
      content: [{ type: "text" as const, text: "No session files match the given filters." }],
      details: { sessionCount: 0 },
    };
  }

  // Aggregate by project
  const byProject: Record<string, { count: number; size: number }> = {};
  for (const s of sessionStats) {
    if (!byProject[s.project]) byProject[s.project] = { count: 0, size: 0 };
    byProject[s.project].count++;
    byProject[s.project].size += s.size;
  }

  // Aggregate by month
  const byMonth: Record<string, { count: number; size: number }> = {};
  for (const s of sessionStats) {
    const month = s.date.slice(0, 7);
    if (!byMonth[month]) byMonth[month] = { count: 0, size: 0 };
    byMonth[month].count++;
    byMonth[month].size += s.size;
  }

  const limit = positiveLimit(params.limit) ?? 10;
  const topSessions = [...sessionStats].sort((a, b) => b.size - a.size).slice(0, limit);

  function formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  const avgSize = sessionStats.length > 0 ? totalSize / sessionStats.length : 0;

  const lines: string[] = [
    `## Session Statistics`,
    ``, //
    `**Total sessions:** ${sessionStats.length}`,
    `**Total size:** ${formatSize(totalSize)}`,
    `**Average session size:** ${formatSize(avgSize)}`,
    `**Archives:** ${archives.files} of these file${archives.files === 1 ? "" : "s"}, carrying ${archives.messages} archived message${archives.messages === 1 ? "" : "s"}`,
    ``, //
  ];

  // By project
  const projectEntries = Object.entries(byProject).sort((a, b) => b[1].count - a[1].count);
  lines.push("**By project:**");
  for (const [proj, stats] of projectEntries) {
    lines.push(
      `  ${proj}: ${stats.count} session${stats.count === 1 ? "" : "s"}, ${formatSize(stats.size)}`,
    );
  }
  lines.push("");

  // By month (timeline)
  const monthEntries = Object.entries(byMonth).sort((a, b) => a[0].localeCompare(b[0]));
  lines.push("**By month (timeline):**");
  for (const [month, stats] of monthEntries) {
    lines.push(
      `  ${month}: ${stats.count} session${stats.count === 1 ? "" : "s"}, ${formatSize(stats.size)}`,
    );
  }
  lines.push("");

  // Top sessions by size
  lines.push(
    `**Top ${topSessions.length} session${topSessions.length === 1 ? "" : "s"} by size:**`,
  );
  for (const s of topSessions) {
    lines.push(`  ${s.date} ${s.project}: ${formatSize(s.size)}`);
    lines.push(`    ${s.path}`);
  }

  return {
    content: [{ type: "text" as const, text: lines.join("\n") }],
    details: {
      action: "stats",
      sessionCount: sessionStats.length,
      totalSize,
      avgSize: Math.round(avgSize),
      archives: { files: archives.files, messages: archives.messages },
      byProject: projectEntries.map(([project, st]) => ({
        project,
        count: st.count,
        size: st.size,
      })),
      byMonth: monthEntries.map(([month, st]) => ({
        month,
        count: st.count,
        size: st.size,
      })),
      topSessions: topSessions.map((s) => ({
        path: s.path,
        date: s.date,
        project: s.project,
        size: s.size,
      })),
      appliedFilters: {
        project: projectFilter,
        since: params.since ?? null,
        until: params.until ?? null,
        limit,
      },
    },
  };
}
