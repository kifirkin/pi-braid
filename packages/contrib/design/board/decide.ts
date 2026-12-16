/**
 * The board's comparison and decision half: the comparison table with the
 * best value in each column marked, decision validation and the composed
 * board, the markdown summary, and the drift diff a check reports.
 *
 * The record's types, metric table and per-width builders live in
 * `./format.ts`; this module reads them and never the other way round.
 */

import { renderBoardPage } from "../board-page.js";
import {
  BOARD_FORMAT_VERSION,
  BOARD_METRICS,
  buildVariant,
  manifestDigest,
  manifestMetric,
  round2,
  sameNumber,
  type BoardInput,
  type BoardManifest,
  type BoardManifestMetric,
  type BoardMetricId,
  type BoardRow,
  type BoardTable,
  type BoardVariantRecord,
  type BoardWidthRecord,
  type ComposedBoard,
} from "./format.js";

function displayValue(
  metric: BoardManifestMetric,
  value: number | null,
): string {
  if (value === null) return "—";
  if (metric.id === "worstRatio") return value.toFixed(2);
  if (metric.id === "dominantShare") return `${value.toFixed(1)}%`;
  return String(value);
}

/** The colour behind a share aggregate: the widest width that reached it. */
function colourFor(
  variant: BoardVariantRecord,
  metric: BoardManifestMetric,
  value: number | null,
): string | null {
  if (metric.id !== "dominantShare" || value === null) return null;
  for (const record of [...variant.widths].reverse()) {
    if (
      record.dominant !== null &&
      sameNumber(record.dominant.coverage, value)
    ) {
      return record.dominant.value;
    }
  }
  return null;
}

function bestOf(
  values: Array<number | null>,
  metric: BoardManifestMetric,
): number | null {
  if (metric.direction === null) return null;
  const present = values.filter((value): value is number => value !== null);
  // A column where one variant carries a value has no second place to
  // compare against; marking the only number would read as a verdict.
  if (present.length < 2) return null;
  return metric.direction === "lower"
    ? Math.min(...present)
    : Math.max(...present);
}

/**
 * The comparison table, with the best value in each column marked.
 *
 * Ties are marked on every tying cell: two variants that both reach zero
 * contrast failures are both best at it, and saying so is cheaper than
 * inventing a tie-break the numbers do not support.
 */
export function comparisonTable(manifest: BoardManifest): BoardTable {
  const metrics = manifest.metrics;
  const columns = metrics.map((metric) => ({
    metric,
    values: manifest.variants.map(
      (variant) => variant.aggregate[metric.id] ?? null,
    ),
  }));
  const bests = columns.map((column) => bestOf(column.values, column.metric));

  const rows: BoardRow[] = manifest.variants.map((variant, rowIndex) => ({
    name: variant.name,
    cells: columns.map((column, columnIndex) => {
      const value = column.values[rowIndex];
      const best = bests[columnIndex];
      return {
        metric: column.metric.id,
        value,
        display: displayValue(column.metric, value),
        colour: colourFor(variant, column.metric, value),
        best: value !== null && best !== null && sameNumber(value, best),
      };
    }),
  }));

  const marks = bests.some((best) => best !== null);
  let note: string;
  if (manifest.variants.length < 2) {
    note =
      "One variant: a board of one has nothing to compare, so no cell is marked best.";
  } else if (!marks) {
    note =
      "No column carries two comparable values, so no cell is marked best.";
  } else {
    note =
      "A marked cell holds the best value in its column; ties are marked on " +
      "every tying cell, and a column with one measured value is not marked.";
  }
  return { metrics, rows, marks, note };
}

/** Compose the page and the record from rendered snapshots. Pure. */
export function composeBoard(input: BoardInput): ComposedBoard {
  if (input.variants.length === 0) {
    throw new Error("a board needs at least one variant");
  }
  const names = new Set<string>();
  for (const variant of input.variants) {
    const name = variant.name.trim();
    if (name === "") throw new Error("every variant needs a name");
    if (names.has(name)) throw new Error(`two variants are named "${name}"`);
    names.add(name);
  }
  const widths = [...new Set(input.widths)].sort((a, b) => a - b);
  if (widths.length === 0) throw new Error("a board needs at least one width");

  const decision = input.decision ?? null;
  if (decision !== null) {
    if (typeof decision.variant !== "string") {
      throw new Error("a decision needs a variant name");
    }
    if (!names.has(decision.variant)) {
      throw new Error(
        `the decision names "${decision.variant}", which is not a variant on this board (${[...names].join(", ")})`,
      );
    }
    if (typeof decision.reason !== "string" || decision.reason.trim() === "") {
      throw new Error(
        "a decision needs a reason: the record has to say what the numbers were read as",
      );
    }
  }

  const manifest: BoardManifest = {
    format: BOARD_FORMAT_VERSION,
    tool: "design_board",
    toolVersion: input.toolVersion,
    title: input.title?.trim() || "Variant board",
    pageDigest: "",
    widths,
    decision,
    metrics: BOARD_METRICS.map(manifestMetric),
    variants: input.variants.map((variant) =>
      buildVariant({ ...variant, name: variant.name.trim() }, widths),
    ),
  };
  manifest.pageDigest = manifestDigest(manifest);

  const table = comparisonTable(manifest);
  const html = renderBoardPage({
    manifest,
    table,
    shots: input.shots ?? [],
  });
  return { manifest, table, html };
}

/**
 * The table as markdown, for the tool's own result: the same numbers the page
 * prints, so a report can paste one and a reader can check the other.
 */
export function renderBoardSummary(manifest: BoardManifest): string {
  const table = comparisonTable(manifest);
  const lines: string[] = [];
  lines.push(`# ${manifest.title}`);
  lines.push("");
  lines.push(
    `${manifest.variants.length} variant${manifest.variants.length === 1 ? "" : "s"} × ` +
      `${manifest.widths.length} width${manifest.widths.length === 1 ? "" : "s"} ` +
      `(${manifest.widths.map((width) => `${width}px`).join(", ")}).`,
  );
  lines.push("");
  const header = `| variant | ${table.metrics
    .map(
      (metric) =>
        `${metric.label}${metric.direction === "lower" ? " ↓" : metric.direction === "higher" ? " ↑" : ""}`,
    )
    .join(" | ")} | verdict |`;
  lines.push(header);
  lines.push(`| --- | ${table.metrics.map(() => "---").join(" | ")} | --- |`);
  for (const row of table.rows) {
    const cells = row.cells.map((cell) => {
      const text =
        cell.colour === null ? cell.display : `${cell.display} ${cell.colour}`;
      return cell.best ? `**${text}**` : text;
    });
    lines.push(`| ${row.name} | ${cells.join(" | ")} | |`);
  }
  lines.push("");
  lines.push(table.note);
  lines.push("");
  for (const variant of manifest.variants) {
    const perWidth = variant.widths
      .map(
        (record) =>
          `${record.width}px: contrast ${record.contrast.checked}/${record.contrast.failing} ` +
          `weakest ${record.contrast.smallest === null ? "—" : record.contrast.smallest} ` +
          `taps ${record.tapTargets} overflow ${record.overflow} ` +
          `values ${record.values.total} palette ${record.palette}`,
      )
      .join(" · ");
    lines.push(`- **${variant.name}** (${variant.source}): ${perWidth}`);
  }
  lines.push("");
  if (manifest.decision === null) {
    lines.push(
      "Decision: undecided. The record carries `decision: null`; name a variant and a reason, then regenerate the board.",
    );
  } else {
    lines.push(
      `Decision: **${manifest.decision.variant}** — ${manifest.decision.reason}`,
    );
  }
  return lines.join("\n");
}

export interface DriftEntry {
  kind:
    | "format"
    | "record"
    | "page"
    | "variant-set"
    | "widths"
    | "metric"
    | "width-number";
  variant?: string;
  metric?: BoardMetricId;
  subject: string;
  recorded: number | string | null;
  fresh: number | string | null;
}

/** One width's numbers as flat pairs, so a diff is a loop rather than a list. */
function flatWidth(
  record: BoardWidthRecord,
): Record<string, string | number | null> {
  return {
    "page height": record.documentHeight,
    findings: record.findings.total,
    "contrast findings": record.findings.contrast,
    "off-grid values": record.findings.offGrid,
    "token misses": record.findings.missingTokens,
    "contrast pairs": record.contrast.checked,
    "skipped pairs": record.contrast.skipped,
    "contrast failures": record.contrast.failing,
    "weakest ratio": record.contrast.smallest,
    "failing pairs": record.contrast.failingPaths.join(", ") || null,
    "tap targets": record.tapTargets,
    "tap targets named": record.tapTargetPaths.join(", ") || null,
    overflow: record.overflow,
    "overflow at": record.overflowPaths.join(", ") || null,
    "distinct values": record.values.total,
    "font sizes": record.values.fontSizes,
    "font weights": record.values.fontWeights,
    "line heights": record.values.lineHeights,
    spacings: record.values.spacings,
    radii: record.values.radii,
    shadows: record.values.shadows,
    palette: record.palette,
    "dominant colour": record.dominant?.value ?? null,
    "dominant coverage": record.dominant?.coverage ?? null,
  };
}

/**
 * What moved between a recorded board and a fresh one.
 *
 * Every field the record carries is compared, aggregates and per-width
 * numbers alike: the aggregates are what a choice is made on, and the
 * per-width numbers are what say which width moved. A variant whose name
 * changed or a width that was added is drift too, because the record then
 * describes a board nobody looked at.
 */
export function diffBoards(
  recorded: BoardManifest,
  fresh: BoardManifest,
): DriftEntry[] {
  const drift: DriftEntry[] = [];
  if (recorded.format !== fresh.format) {
    drift.push({
      kind: "format",
      subject: "manifest format",
      recorded: recorded.format,
      fresh: fresh.format,
    });
  }
  if (recorded.widths.join(",") !== fresh.widths.join(",")) {
    drift.push({
      kind: "widths",
      subject: "measured widths",
      recorded: recorded.widths.join(", "),
      fresh: fresh.widths.join(", "),
    });
  }

  const recordedNames = recorded.variants.map((variant) => variant.name);
  const freshNames = fresh.variants.map((variant) => variant.name);
  const variantKey = (names: string[]) => [...names].sort().join(", ");
  if (variantKey(recordedNames) !== variantKey(freshNames)) {
    drift.push({
      kind: "variant-set",
      subject: "variant set",
      recorded: variantKey(recordedNames),
      fresh: variantKey(freshNames),
    });
  }

  for (const before of recorded.variants) {
    const after = fresh.variants.find(
      (variant) => variant.name === before.name,
    );
    if (after === undefined) continue;
    for (const metric of recorded.metrics) {
      const recordedValue = before.aggregate[metric.id] ?? null;
      const freshValue = after.aggregate[metric.id] ?? null;
      if (!sameNumber(recordedValue, freshValue)) {
        drift.push({
          kind: "metric",
          variant: before.name,
          metric: metric.id,
          subject: metric.label,
          recorded: recordedValue,
          fresh: freshValue,
        });
      }
    }
    for (const record of before.widths) {
      const freshRecord = after.widths.find(
        (candidate) => candidate.width === record.width,
      );
      if (freshRecord === undefined) continue;
      const recordedFlat = flatWidth(record);
      const freshFlat = flatWidth(freshRecord);
      for (const key of Object.keys(recordedFlat)) {
        const a = recordedFlat[key];
        const b = freshFlat[key];
        const same =
          typeof a === "number" && typeof b === "number"
            ? sameNumber(a, b)
            : a === b;
        if (!same) {
          drift.push({
            kind: "width-number",
            variant: before.name,
            subject: `${key} at ${record.width}px`,
            recorded: a,
            fresh: b,
          });
        }
      }
    }
  }
  return drift;
}

/** One drift entry as a line of the check's report. */
export function driftLine(entry: DriftEntry): string {
  const show = (value: number | string | null) =>
    value === null ? "nothing" : String(value);
  const where =
    entry.variant === undefined
      ? entry.subject
      : `variant "${entry.variant}": ${entry.subject}`;
  if (typeof entry.recorded === "number" && typeof entry.fresh === "number") {
    return `${where} moved ${signedMetricValue(entry.recorded)} → ${signedMetricValue(entry.fresh)}`;
  }
  return `${where} moved ${show(entry.recorded)} → ${show(entry.fresh)}`;
}

function signedMetricValue(value: number): string {
  const text = Number.isInteger(value) ? String(value) : String(round2(value));
  return text;
}
