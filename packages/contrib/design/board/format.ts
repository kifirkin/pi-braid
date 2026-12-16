/**
 * The board's format: the record's types, its metric table, its version, the
 * per-width record builders and the manifest digest.
 *
 * Nothing here reads a clock, and the manifest carries no timestamp. The
 * record is what `--check` compares a fresh render against, so a record that
 * changed on every run could never be checked; the page digest is derived
 * from the manifest, not stamped beside it.
 */

import { createHash } from "node:crypto";
import type { FindingsCount, Snapshot, WidthAudit } from "../audit.js";
import { auditSnapshot } from "../audit.js";
import type { BoardShot } from "../board-page.js";

/** Manifest schema. A change here invalidates every recorded board. */
export const BOARD_FORMAT_VERSION = 1;

export type MetricDirection = "lower" | "higher" | null;

/** How a metric's per-width values become the one number a column compares. */
export type MetricAggregate = "worst" | "least";

export type BoardMetricId =
  | "contrastFailures"
  | "worstRatio"
  | "tapTargets"
  | "overflow"
  | "distinctValues"
  | "palette"
  | "dominantShare";

export interface BoardMetric {
  id: BoardMetricId;
  label: string;
  unit: string;
  direction: MetricDirection;
  aggregate: MetricAggregate;
  detail: string;
}

/**
 * The numbers a choice turns on, in the order the table prints them.
 *
 * `direction` is the whole point of a comparison and is stated per metric
 * rather than assumed: a count of failures is better small, a ratio better
 * large, and the dominant colour's share has no better direction at all, so
 * that column is printed and never marked.
 */
export const BOARD_METRICS: BoardMetric[] = [
  {
    id: "contrastFailures",
    label: "contrast failures",
    unit: "pairs",
    direction: "lower",
    aggregate: "worst",
    detail: "Text pairs below their WCAG minimum, at the worst measured width.",
  },
  {
    id: "worstRatio",
    label: "weakest ratio",
    unit: ":1",
    direction: "higher",
    aggregate: "least",
    detail:
      "The lowest ratio any text pair reached. A page can pass every pair and still creep toward the line, so the weakest number is watched, not only the failures.",
  },
  {
    id: "tapTargets",
    label: "tap targets < 44px",
    unit: "",
    direction: "lower",
    aggregate: "worst",
    detail: "Interactive boxes narrower or shorter than the 44px minimum.",
  },
  {
    id: "overflow",
    label: "overflow",
    unit: "",
    direction: "lower",
    aggregate: "worst",
    detail:
      "Elements wider than the viewport or scrolling inside their own box.",
  },
  {
    id: "distinctValues",
    label: "distinct values",
    unit: "",
    direction: "lower",
    aggregate: "worst",
    detail:
      "Font sizes, weights, line heights, spacings, radii and shadows, each counted once. Fewer is a tighter system.",
  },
  {
    id: "palette",
    label: "palette",
    unit: "colours",
    direction: "lower",
    aggregate: "worst",
    detail: "Distinct painted background colours, page ground included.",
  },
  {
    id: "dominantShare",
    label: "dominant colour",
    unit: "%",
    direction: null,
    aggregate: "worst",
    detail:
      "The share its largest colour covers. Printed for the record: neither flatter nor more varied is the better page, so no cell in this column is marked.",
  },
];

export interface BoardDecision {
  variant: string;
  reason: string;
}

export interface BoardVariantSource {
  name: string;
  /** A path or URL as the caller named it; relative paths resolve beside the manifest. */
  source: string;
  sourceKind: "file" | "url";
}

export interface BoardValueCounts {
  total: number;
  fontSizes: number;
  fontWeights: number;
  lineHeights: number;
  spacings: number;
  radii: number;
  shadows: number;
  offGrid: number;
}

export interface BoardWidthRecord {
  width: number;
  documentHeight: number;
  findings: FindingsCount;
  contrast: {
    checked: number;
    skipped: number;
    failing: number;
    smallest: number | null;
    failingPaths: string[];
  };
  tapTargets: number;
  tapTargetPaths: string[];
  overflow: number;
  overflowPaths: string[];
  values: BoardValueCounts;
  palette: number;
  dominant: { value: string; coverage: number } | null;
}

export interface BoardVariantRecord {
  name: string;
  source: string;
  sourceKind: "file" | "url";
  aggregate: Record<string, number | null>;
  widths: BoardWidthRecord[];
}

/** The metric set as the record states it, so an old board keeps its own rules. */
export interface BoardManifestMetric {
  id: BoardMetricId;
  label: string;
  unit: string;
  direction: MetricDirection;
  aggregate: MetricAggregate;
}

export interface BoardManifest {
  format: number;
  tool: "design_board";
  toolVersion: string;
  title: string;
  pageDigest: string;
  widths: number[];
  decision: BoardDecision | null;
  metrics: BoardManifestMetric[];
  variants: BoardVariantRecord[];
}

export interface BoardVariantInput extends BoardVariantSource {
  snapshots: Snapshot[];
}

export interface BoardInput {
  variants: BoardVariantInput[];
  widths: number[];
  decision?: BoardDecision | null;
  toolVersion: string;
  title?: string;
  shots?: BoardShot[];
}

export interface BoardCell {
  metric: BoardMetricId;
  value: number | null;
  /** The value as the page prints it. */
  display: string;
  /** The colour behind a share metric, for a swatch. */
  colour: string | null;
  best: boolean;
}

export interface BoardRow {
  name: string;
  cells: BoardCell[];
}

export interface BoardTable {
  metrics: BoardManifestMetric[];
  rows: BoardRow[];
  /** True when at least one column has two comparable values to mark. */
  marks: boolean;
  note: string;
}

export interface ComposedBoard {
  manifest: BoardManifest;
  table: BoardTable;
  html: string;
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function sameNumber(a: number | null, b: number | null): boolean {
  if (a === null || b === null) return a === b;
  return Math.abs(a - b) < 1e-9;
}

export function manifestMetric(metric: BoardMetric): BoardManifestMetric {
  return {
    id: metric.id,
    label: metric.label,
    unit: metric.unit,
    direction: metric.direction,
    aggregate: metric.aggregate,
  };
}

/** A painted box's own count per family, taken from the ruler's inventory. */
function valueCounts(audit: WidthAudit): BoardValueCounts {
  const inventory = audit.inventory;
  const families = [
    inventory.fontSizes,
    inventory.fontWeights,
    inventory.lineHeights,
    inventory.spacings,
    inventory.radii,
    inventory.shadows,
  ];
  return {
    fontSizes: inventory.fontSizes.length,
    fontWeights: inventory.fontWeights.length,
    lineHeights: inventory.lineHeights.length,
    spacings: inventory.spacings.length,
    radii: inventory.radii.length,
    shadows: inventory.shadows.length,
    total: families.reduce((sum, family) => sum + family.length, 0),
    offGrid: families.reduce(
      (sum, family) =>
        sum + family.filter((use) => use.onGrid === false).length,
      0,
    ),
  };
}

function widthRecord(snapshot: Snapshot, audit: WidthAudit): BoardWidthRecord {
  const dominant = audit.colors[0] ?? null;
  return {
    width: audit.width,
    documentHeight: audit.documentHeight,
    findings: audit.findings,
    contrast: {
      checked: audit.contrast.checked,
      skipped: audit.contrast.skipped,
      failing: audit.contrast.failures.length,
      smallest: audit.contrast.smallest,
      failingPaths: audit.contrast.failures.map((failure) => failure.path),
    },
    tapTargets: audit.tapTargets.length,
    tapTargetPaths: audit.tapTargets.map((target) => target.path),
    overflow: audit.overflow.length,
    overflowPaths: audit.overflow.map((finding) => finding.path),
    values: valueCounts(audit),
    palette: audit.colors.length,
    dominant:
      dominant === null
        ? null
        : { value: dominant.value, coverage: round2(dominant.coverage) },
  };
}

/** The number a metric reports at one width; null when it was not measurable. */
function valueAt(record: BoardWidthRecord, id: BoardMetricId): number | null {
  switch (id) {
    case "contrastFailures":
      return record.contrast.failing;
    case "worstRatio":
      return record.contrast.smallest;
    case "tapTargets":
      return record.tapTargets;
    case "overflow":
      return record.overflow;
    case "distinctValues":
      return record.values.total;
    case "palette":
      return record.palette;
    case "dominantShare":
      return record.dominant === null ? null : record.dominant.coverage;
  }
}

function aggregateOf(
  records: BoardWidthRecord[],
  metric: BoardManifestMetric,
): number | null {
  const values = records
    .map((record) => valueAt(record, metric.id))
    .filter((value): value is number => value !== null);
  if (values.length === 0) return null;
  return metric.aggregate === "least"
    ? Math.min(...values)
    : Math.max(...values);
}

export function buildVariant(
  input: BoardVariantInput,
  widths: number[],
): BoardVariantRecord {
  const byWidth = new Map<number, Snapshot>();
  for (const snapshot of input.snapshots) {
    if (byWidth.has(snapshot.viewportWidth)) {
      throw new Error(
        `variant "${input.name}" carries two ${snapshot.viewportWidth}px snapshots`,
      );
    }
    byWidth.set(snapshot.viewportWidth, snapshot);
  }
  for (const width of widths) {
    if (!byWidth.has(width)) {
      throw new Error(`variant "${input.name}" was not measured at ${width}px`);
    }
  }
  for (const width of byWidth.keys()) {
    if (!widths.includes(width)) {
      throw new Error(
        `variant "${input.name}" carries a ${width}px snapshot the board does not list`,
      );
    }
  }

  const records = widths.map((width) => {
    const snapshot = byWidth.get(width) as Snapshot;
    return widthRecord(snapshot, auditSnapshot(snapshot));
  });
  const aggregate: Record<string, number | null> = {};
  for (const metric of BOARD_METRICS) {
    aggregate[metric.id] = aggregateOf(records, manifestMetric(metric));
  }
  return {
    name: input.name,
    source: input.source,
    sourceKind: input.sourceKind,
    aggregate,
    widths: records,
  };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      out[key] = canonical(source[key]);
    }
    return out;
  }
  return value;
}

/**
 * Digest of the record the page claims to be. Computed with the digest field
 * blanked rather than omitted, so the same call serves the write and the
 * check: a manifest whose numbers were edited without the page being
 * regenerated has a digest that no longer matches its own body, and a page
 * carrying the old string disagrees with both.
 *
 * Pixels are not covered. Screenshots are a visual record; the digest is the
 * numbers and the decision, which is what a reader acts on.
 */
export function manifestDigest(manifest: BoardManifest): string {
  const body = JSON.stringify(canonical({ ...manifest, pageDigest: "" }));
  return `sha256:${createHash("sha256").update(body).digest("hex")}`;
}
