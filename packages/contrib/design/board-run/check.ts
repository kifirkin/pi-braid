/**
 * The board's check half: read a recorded manifest, prove the page and record
 * agree without a browser, then re-render the variants and name every number
 * that moved.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  BOARD_FORMAT_VERSION,
  composeBoard,
  diffBoards,
  driftLine,
  manifestDigest,
  type BoardManifest,
  type BoardVariantSource,
  type DriftEntry,
} from "../board.js";
import {
  PAGE_NAME,
  renderVariants,
  slugify,
  toolVersion,
  type StagedVariant,
} from "./shared.js";
import type {
  BoardCheckOptions,
  BoardCheckResult,
  BoardMeasureContext,
  MeasuredVariant,
} from "./types.js";

interface ParsedRecord {
  manifest: BoardManifest;
  at: string;
}

function parseRecord(path: string): ParsedRecord {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`no board record at ${path}: ${(error as Error).message}`, {
      cause: error,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `board record at ${path} is not JSON: ${(error as Error).message}`,
      { cause: error },
    );
  }
  const record = parsed as Partial<BoardManifest>;
  const problems: string[] = [];
  if (record === null || typeof record !== "object") {
    problems.push("not an object");
  }
  if (record.tool !== "design_board") problems.push("tool is not design_board");
  if (typeof record.format !== "number")
    problems.push("format is not a number");
  if (typeof record.pageDigest !== "string")
    problems.push("pageDigest is missing");
  if (!Array.isArray(record.widths) || record.widths.length === 0) {
    problems.push("widths is empty");
  }
  if (!Array.isArray(record.metrics) || record.metrics.length === 0) {
    problems.push("metrics is empty");
  }
  if (!Array.isArray(record.variants) || record.variants.length === 0) {
    problems.push("variants is empty");
  }
  for (const variant of Array.isArray(record.variants) ? record.variants : []) {
    if (
      typeof variant?.name !== "string" ||
      typeof variant?.source !== "string"
    ) {
      problems.push("a variant has no name or source");
      break;
    }
    if (!Array.isArray(variant.widths) || variant.widths.length === 0) {
      problems.push(`variant "${variant.name}" carries no per-width numbers`);
      break;
    }
    if (variant.aggregate === null || typeof variant.aggregate !== "object") {
      problems.push(`variant "${variant.name}" carries no aggregate numbers`);
      break;
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `board record at ${path} is unusable: ${problems.join("; ")}`,
    );
  }
  return { manifest: record as BoardManifest, at: path };
}

/**
 * The page and the record must describe each other. Two independent tests:
 * the record's digest must match its own body (a hand-edited manifest), and
 * the page must carry that digest (a page rendered before the record moved).
 * Neither needs a browser, so a stale artifact is caught in seconds.
 */
function digestDrift(record: ParsedRecord, pagePath: string): DriftEntry[] {
  const drift: DriftEntry[] = [];
  const recomputed = manifestDigest(record.manifest);
  if (recomputed !== record.manifest.pageDigest) {
    drift.push({
      kind: "record",
      subject: "the record's own digest",
      recorded: record.manifest.pageDigest,
      fresh: recomputed,
    });
  }
  if (!existsSync(pagePath)) {
    drift.push({
      kind: "page",
      subject: "the page",
      recorded: record.manifest.pageDigest,
      fresh: "missing",
    });
    return drift;
  }
  if (!readFileSync(pagePath, "utf8").includes(record.manifest.pageDigest)) {
    drift.push({
      kind: "page",
      subject: "the page's digest",
      recorded: record.manifest.pageDigest,
      fresh: "the page does not carry it",
    });
  }
  return drift;
}

function checkHeader(record: BoardManifest, manifestPath: string): string[] {
  return [
    `design_board --check: ${manifestPath}`,
    `Recorded by ${record.tool} ${record.toolVersion}; ` +
      `${record.variants.length} variant${record.variants.length === 1 ? "" : "s"} × ` +
      `${record.widths.length} width${record.widths.length === 1 ? "" : "s"} ` +
      `(${record.widths.map((width) => `${width}px`).join(", ")}).`,
  ];
}

/**
 * Check a recorded board against a fresh render.
 *
 * Exit codes: 0 no drift, 1 drift, 2 the record could not be read. The page
 * and digest tests run first and need no browser: a page that already
 * disagrees with its manifest does not become worth measuring.
 */
export async function checkBoard(
  manifestPath: string,
  options: BoardCheckOptions = {},
): Promise<BoardCheckResult> {
  const pagePath = join(dirname(manifestPath), PAGE_NAME);
  let record: ParsedRecord;
  try {
    record = parseRecord(manifestPath);
  } catch (error) {
    return {
      manifestPath,
      pagePath,
      drift: [],
      notes: [],
      exitCode: 2,
      text: `design_board --check: ${(error as Error).message}`,
    };
  }

  const notes: string[] = [];
  const recordDrift = digestDrift(record, pagePath);
  if (recordDrift.length > 0) {
    return {
      manifestPath,
      pagePath,
      drift: recordDrift,
      notes,
      exitCode: 1,
      text: [
        ...checkHeader(record.manifest, manifestPath),
        "",
        "DRIFT",
        ...recordDrift.map((entry) => `  ${driftLine(entry)}`),
        "",
        "The page and the record must agree before the numbers are worth re-measuring.",
        "Regenerate the board, or restore the page. Verdict: drift.",
      ].join("\n"),
    };
  }

  if (record.manifest.format !== BOARD_FORMAT_VERSION) {
    return {
      manifestPath,
      pagePath,
      drift: [
        {
          kind: "format",
          subject: "manifest format",
          recorded: record.manifest.format,
          fresh: BOARD_FORMAT_VERSION,
        },
      ],
      notes,
      exitCode: 1,
      text: [
        ...checkHeader(record.manifest, manifestPath),
        "",
        "DRIFT",
        `  the record is format ${record.manifest.format}; this tool writes format ${BOARD_FORMAT_VERSION}.`,
        "A record from another schema cannot be compared. Regenerate the board. Verdict: drift.",
      ].join("\n"),
    };
  }

  if (record.manifest.toolVersion !== toolVersion()) {
    notes.push(
      `record written by ${record.manifest.tool} ${record.manifest.toolVersion}, ` +
        `checked by ${toolVersion()}; the numbers are compared, the presentation may differ.`,
    );
  }

  const measure = options.measure ?? renderRecordedVariants;
  let fresh;
  try {
    const verified = await measure(
      record.manifest.variants.map((variant) => ({
        name: variant.name,
        source: variant.source,
        sourceKind: variant.sourceKind,
      })),
      record.manifest.widths,
      { baseDir: dirname(manifestPath), timeoutMs: options.timeoutMs },
    );
    fresh = composeBoard({
      variants: verified.map((variant) => ({
        ...variant.source,
        snapshots: variant.snapshots,
      })),
      widths: record.manifest.widths,
      decision: record.manifest.decision,
      toolVersion: record.manifest.toolVersion,
      title: record.manifest.title,
    });
  } catch (error) {
    return {
      manifestPath,
      pagePath,
      drift: [],
      notes,
      exitCode: 2,
      text: [
        ...checkHeader(record.manifest, manifestPath),
        `design_board --check: could not measure the record's variants: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ].join("\n"),
    };
  }

  const recordedMetrics = record.manifest.metrics
    .map((metric) => metric.id)
    .join(", ");
  const freshMetrics = fresh.manifest.metrics
    .map((metric) => metric.id)
    .join(", ");
  if (recordedMetrics !== freshMetrics) {
    notes.push(
      `the tool compares (${freshMetrics}) where this board records (${recordedMetrics}); ` +
        "the numbers the board carries were compared, and regenerating prints the rest.",
    );
  }

  const drift = diffBoards(record.manifest, fresh.manifest);
  const header = [
    ...checkHeader(record.manifest, manifestPath),
    `Page: ${pagePath} (carries the record's digest)`,
  ];
  const lines =
    drift.length === 0
      ? [
          ...header,
          ...notes.map((note) => `Note: ${note}`),
          "",
          "No number moved. Verdict: clean.",
        ]
      : [
          ...header,
          ...notes.map((note) => `Note: ${note}`),
          "",
          "DRIFT",
          ...drift.map((entry) => `  ${driftLine(entry)}`),
          "",
          `${drift.length} number${drift.length === 1 ? "" : "s"} moved. ` +
            "Regenerate the board and read what changed, or revert the page. Verdict: drift.",
        ];

  return {
    manifestPath,
    pagePath,
    drift,
    notes,
    exitCode: drift.length === 0 ? 0 : 1,
    text: lines.join("\n"),
  };
}

/** Resolve a record's sources beside the record, then render them. */
async function renderRecordedVariants(
  sources: BoardVariantSource[],
  widths: number[],
  context: BoardMeasureContext,
): Promise<MeasuredVariant[]> {
  const staged: StagedVariant[] = sources.map((source, index) => {
    const slug = slugify(source.name) || `variant-${index + 1}`;
    if (source.sourceKind === "url") {
      return { source, target: source.source, slug };
    }
    const beside = resolve(context.baseDir, source.source);
    if (!existsSync(beside)) {
      throw new Error(
        `variant "${source.name}" was recorded as ${source.source}, and no file is there (${beside})`,
      );
    }
    return { source, target: beside, slug };
  });
  return renderVariants(staged, widths, null, context.timeoutMs);
}
