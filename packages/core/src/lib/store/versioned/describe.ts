/**
 * One-line descriptions of a JSON or JSONL read summary for logs and reports.
 */
import type { JsonSummary, JsonlSummary } from "./types.js";

/** One JSON read as a line: the version, the tolerance used, the steps it ran. */
export function describeJsonSummary(summary: JsonSummary): string {
  if (!summary.present) return "absent";
  const parts: string[] = [];
  if (summary.legacy !== null) {
    parts.push(`legacy ${summary.legacy.version} accepted`);
  }
  if (summary.migrated.length > 0) {
    parts.push(`migrated ${summary.migrated.join(", ")}`);
  }
  const version = `version ${summary.version}`;
  return parts.length === 0 ? version : `${version} (${parts.join(", ")})`;
}

/** One JSONL read as a line: rows first, then every class that is not zero. */
export function describeJsonlSummary(summary: JsonlSummary): string {
  if (!summary.present) return "absent";
  const rows = `${summary.rows} row${summary.rows === 1 ? "" : "s"}`;
  const classes: string[] = [];
  if (summary.partial > 0) classes.push(`${summary.partial} partial`);
  if (summary.incomplete > 0) classes.push(`${summary.incomplete} incomplete`);
  if (summary.unparseable > 0) classes.push(`${summary.unparseable} unparseable`);
  if (summary.unknownVersion > 0) classes.push(`${summary.unknownVersion} unknown-version`);
  return classes.length === 0 ? rows : `${rows}, ${classes.join(", ")}`;
}
