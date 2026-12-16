/**
 * The JSONL row reader: one record per line, versioned by declaration, with
 * unusable lines counted by class instead of thrown away.
 */
import { existsSync, readFileSync } from "node:fs";

import { PROBLEM_LIMIT, isRecord, reasonOf, stepOf, supportedVersions } from "./shared.js";
import { StoreRefusal } from "./types.js";
import type { JsonlProblem, JsonlRead, JsonlReadOptions, JsonlSummary } from "./types.js";

/**
 * Read one JSONL file under the version rule, counting every line that could
 * not be used instead of throwing the file away for it.
 */
export function readVersionedJsonl(path: string, options: JsonlReadOptions): JsonlRead {
  const supported = supportedVersions("readVersionedJsonl", options.supported);
  const highest = supported[supported.length - 1];
  const declaredRow = options.rowVersion;

  if (!Number.isInteger(declaredRow) || declaredRow < 0) {
    throw new Error(
      `readVersionedJsonl: rowVersion is ${JSON.stringify(declaredRow)}, which is not a version`,
    );
  }
  if (!supported.includes(declaredRow)) {
    throw new StoreRefusal(
      `${path}: rows are declared at version ${declaredRow}; this reader supports ` +
        `${supported.join(", ")}`,
      path,
      declaredRow,
      supported,
      "version",
    );
  }

  const required = options.required ?? [];
  const optional = options.optional ?? [];
  const empty: JsonlSummary = {
    path,
    present: false,
    rowVersion: highest,
    lines: 0,
    rows: 0,
    partial: 0,
    unparseable: 0,
    incomplete: 0,
    unknownVersion: 0,
    migratedRows: 0,
    problems: [],
    problemsOmitted: 0,
  };
  if (!existsSync(path)) return { rows: [], summary: empty };

  let source: string;
  try {
    source = readFileSync(path, "utf-8");
  } catch (error) {
    throw new StoreRefusal(
      `${path}: cannot be read: ${reasonOf(error)}`,
      path,
      null,
      supported,
      "content",
    );
  }

  const rows: Record<string, unknown>[] = [];
  const problems: JsonlProblem[] = [];
  let lines = 0;
  let partial = 0;
  let unparseable = 0;
  let incomplete = 0;
  let unknownVersion = 0;
  let migratedRows = 0;

  const unusable = (line: number, kind: JsonlProblem["kind"], detail: string): void => {
    if (problems.length < PROBLEM_LIMIT) problems.push({ line, kind, detail });
  };

  const text = source.split("\n");
  for (let index = 0; index < text.length; index++) {
    const raw = text[index];
    if (raw.trim() === "") continue;
    lines++;
    const line = index + 1;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      unparseable++;
      unusable(line, "unparseable", `not JSON: ${reasonOf(error)}`);
      continue;
    }
    if (!isRecord(parsed)) {
      unparseable++;
      unusable(line, "unparseable", "line is not an object");
      continue;
    }

    const declared = parsed.version;
    let rowVersion: number;
    if (declared === undefined || declared === null) {
      rowVersion = declaredRow;
    } else if (!Number.isInteger(declared) || (declared as number) < 0) {
      unknownVersion++;
      unusable(line, "unknown-version", `version ${JSON.stringify(declared)} is not a version`);
      continue;
    } else if (!supported.includes(declared as number)) {
      unknownVersion++;
      unusable(
        line,
        "unknown-version",
        `declares version ${declared}; this reader supports ${supported.join(", ")}`,
      );
      continue;
    } else {
      rowVersion = declared as number;
    }

    let row: Record<string, unknown> = parsed;
    for (let version = rowVersion; version < highest; version++) {
      row = stepOf(path, options.migrate, version, rowVersion, supported)(row) as Record<
        string,
        unknown
      >;
      migratedRows++;
    }

    const missing = required.filter((field) => !Object.hasOwn(row, field));
    if (missing.length > 0) {
      incomplete++;
      unusable(line, "incomplete", `missing ${missing.join(", ")}`);
      continue;
    }
    if (optional.some((field) => !Object.hasOwn(row, field))) partial++;
    rows.push(row);
  }

  return {
    rows,
    summary: {
      path,
      present: true,
      rowVersion: highest,
      lines,
      rows: rows.length,
      partial,
      unparseable,
      incomplete,
      unknownVersion,
      migratedRows,
      problems,
      problemsOmitted: Math.max(0, unparseable + incomplete + unknownVersion - problems.length),
    },
  };
}
