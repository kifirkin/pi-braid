/**
 * Population stamps: parse what a gate recorded it scanned, compare the
 * tracked-entry census at the named revision, and report the standing delta.
 */

// ── Population stamps (the merge-side census read) ────────────────────────
// A gate whose subject is a population of files or rows may record what it
// scanned, and at which revision, as an optional `stamp` on its evidence row:
//
//   scanned <n> <unit> at <revision>
//
// `n` is a non-negative integer, `unit` one lowercase word (`files`, `rows`,
// `test-files` — lowercase letters and digits, hyphen/underscore-joined), and
// `revision` a 7-to-40-char hex sha or a ref name. The stamp is the reporter's
// own claim, so it is worth exactly what one comparison against git makes it
// worth: the merge path resolves the named revision, counts the entries that
// revision's tree holds, and refuses the merge when the recorded number sits
// below that census (a scan that ran before staging, certifying fewer tracked
// entries than the commit carries). The parse and the comparison are pure,
// with the count supplied by the caller; nothing here reads what the scanned
// files mean.

export interface PopulationStamp {
  /** Population size the gate recorded. */
  n: number;
  /** The population's unit, one lowercase word. */
  unit: string;
  /** Commit sha or ref name the gate read. */
  revision: string;
}

/**
 * Bare-token revision rules: an all-hex token is a sha only at 7-40 chars, so
 * a six-char prefix does not slip through the ref-name alternative as a
 * revision git can never resolve.
 *
 * The unit is one token of lowercase letters and digits, joined by single
 * hyphens or underscores and starting with a letter: a reporter writes
 * `test-files` as readily as `files`, and the earlier letters-only rule threw
 * that evidence away as unreadable. A unit is never a phrase — `scanned 5 test
 * files at main` stays refused, because a two-word unit cannot be told from a
 * malformed stamp.
 */
const POPULATION_STAMP_RE =
  /^scanned (\d+) ([a-z][a-z0-9]*(?:[_-][a-z0-9]+)*) at ([0-9a-fA-F]{7,40}|[A-Za-z0-9][A-Za-z0-9._/-]*)$/;
const ALL_HEX_RE = /^[0-9a-fA-F]+$/;

/** Parse the stamp shape above; null when the value is not that shape. */
export function parsePopulationStamp(value: unknown): PopulationStamp | null {
  if (typeof value !== "string") return null;
  const match = POPULATION_STAMP_RE.exec(value);
  if (!match) return null;
  const [, rawN, unit, revision] = match;
  if (ALL_HEX_RE.test(revision) && (revision.length < 7 || revision.length > 40)) return null;
  return { n: Number(rawN), unit, revision };
}

/** What one gate row's stamp read decided. */
export type PopulationVerdict =
  | "absent"
  | "unreadable"
  | "other-subject"
  | "unresolved"
  | "match"
  | "below"
  | "above";

export interface PopulationRowRead {
  /** Zero-based index into the close's gate rows. */
  row: number;
  /** The row's command, as recorded (empty when the row carries none). */
  cmd: string;
  /** The raw stamp value, as recorded; undefined when the field is absent. */
  raw: unknown;
  /** True when the row carries a stamp field at all (even an unreadable one). */
  present: boolean;
  /** The parsed stamp, or null when absent or unreadable. */
  stamp: PopulationStamp | null;
  /** The census at the stamp's revision, or null when not compared. */
  census: number | null;
  /** `census - recorded`, or null when there is no comparison. */
  delta: number | null;
  verdict: PopulationVerdict;
}

export interface PopulationRead {
  rows: PopulationRowRead[];
  /** Rows whose unit is `files` and whose revision resolved (the comparisons). */
  comparisons: PopulationRowRead[];
  /** The first comparison recorded below its census; null when none stands. */
  standing: PopulationRowRead | null;
  /** True when any row carries a parseable `files` stamp. */
  recorded: boolean;
  /** The report lines, one per readable row, in row order. */
  lines: string[];
}

/** The census lookup the caller supplies: revision to tree size, or null. */
export type PopulationCensus = (revision: string) => number | null;

function populationLines(rows: PopulationRowRead[]): string[] {
  const lines: string[] = [];
  for (const row of rows) {
    if (row.verdict === "unreadable") {
      lines.push(`population stamp unreadable: row ${row.row} ${JSON.stringify(row.raw)}`);
      continue;
    }
    if (row.stamp === null) continue;
    if (row.stamp.unit !== "files") {
      // A stamp names the population it scanned. Only `files` is a census
      // subject here (the tracked-entry count at the revision), so another
      // unit is read and named but never compared — and never dropped as if it
      // had been unreadable, which is what the old unit pattern did to
      // `test-files`.
      lines.push(
        `population recorded: ${row.stamp.n} ${row.stamp.unit} at ${row.stamp.revision} ` +
          `(row ${row.row}; unit is not the tracked-entry census, not compared)`,
      );
      continue;
    }
    if (row.verdict === "unresolved") {
      lines.push(
        `population delta: recorded ${row.stamp.n} at ${row.stamp.revision} ` +
          `(row ${row.row}; revision unresolved, not compared)`,
      );
    } else if (row.census !== null) {
      lines.push(
        `population delta: recorded ${row.stamp.n} vs census ${row.census} at ` +
          `${row.stamp.revision} (row ${row.row})`,
      );
    }
  }
  if (!rows.some((row) => row.stamp !== null && row.stamp.unit === "files")) {
    lines.push("no recorded population");
  }
  return lines;
}

/**
 * Read every gate row for a population stamp and compare the `files` ones
 * against the census the caller supplies for their named revision. Pure: the
 * count is a lookup parameter, so the parse and the comparison are testable
 * without a repository. Rows of another unit are not census subjects: they are
 * read, named in the lines, and left uncompared; an unreadable stamp is named,
 * never silently dropped.
 */
export function readPopulationStamps(gates: unknown, censusAt: PopulationCensus): PopulationRead {
  const rows: PopulationRowRead[] = [];
  const list = Array.isArray(gates) ? gates : [];
  for (let i = 0; i < list.length; i++) {
    const gate: unknown = list[i];
    const record =
      gate && typeof gate === "object" && !Array.isArray(gate)
        ? (gate as Record<string, unknown>)
        : null;
    const cmd = typeof record?.cmd === "string" ? record.cmd : "";
    const present = record !== null && record.stamp !== undefined;
    const raw: unknown = present ? record.stamp : undefined;
    const stamp = present ? parsePopulationStamp(raw) : null;

    let census: number | null = null;
    let delta: number | null = null;
    let verdict: PopulationVerdict;
    if (!present) verdict = "absent";
    else if (stamp === null) verdict = "unreadable";
    else if (stamp.unit !== "files") verdict = "other-subject";
    else {
      census = censusAt(stamp.revision);
      if (census === null) verdict = "unresolved";
      else {
        delta = census - stamp.n;
        verdict = delta === 0 ? "match" : delta > 0 ? "below" : "above";
      }
    }
    rows.push({ row: i, cmd, raw, present, stamp, census, delta, verdict });
  }

  return {
    rows,
    comparisons: rows.filter((row) => row.stamp !== null && row.census !== null),
    standing: rows.find((row) => row.verdict === "below") ?? null,
    recorded: rows.some((row) => row.stamp !== null && row.stamp.unit === "files"),
    lines: populationLines(rows),
  };
}

/**
 * The refusal sentence for the first standing delta: row index, stamp, census,
 * delta, and the remedy. Null when no comparison sits below its census, so a
 * caller cannot refuse on an empty read.
 */
export function populationRefusalDetail(read: PopulationRead): string | null {
  const row = read.standing;
  if (!row || row.stamp === null || row.census === null || row.delta === null) return null;
  return (
    `row ${row.row} stamp "scanned ${row.stamp.n} ${row.stamp.unit} at ${row.stamp.revision}" ` +
    `records ${row.stamp.n} but the census at ${row.stamp.revision} is ${row.census} ` +
    `(delta ${row.delta}); re-run the gate on the staged tree and re-issue the close`
  );
}
