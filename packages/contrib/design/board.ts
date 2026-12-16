/**
 * The board's pure half: several rendered answers to one screen in, a
 * comparison page and its manifest out.
 *
 * The ruler measures (`./audit.ts`) and the adapter renders
 * (`./adapter.ts`); this module decides only what a board is: which numbers a
 * choice turns on, which value in each column is best, and what the record
 * says while nobody has chosen.
 *
 * Nothing here reads a clock, and the manifest carries no timestamp. The
 * record is what `--check` compares a fresh render against, so a record that
 * changed on every run could never be checked; the page digest is derived
 * from the manifest, not stamped beside it.
 *
 * The implementation lives in the sibling `board/*.ts` modules: `format.ts`
 * owns the record's types, metric table, version, digest and per-width record
 * builders; `decide.ts` owns the comparison table, decision validation, the
 * composed board, the markdown summary and the drift diff. This file is the
 * entry point re-exporting the module's public surface.
 */

export type {
  BoardCell,
  BoardDecision,
  BoardInput,
  BoardManifest,
  BoardManifestMetric,
  BoardMetric,
  BoardMetricId,
  BoardRow,
  BoardTable,
  BoardVariantInput,
  BoardVariantRecord,
  BoardVariantSource,
  BoardValueCounts,
  BoardWidthRecord,
  ComposedBoard,
  MetricAggregate,
  MetricDirection,
} from "./board/format.js";
export {
  BOARD_FORMAT_VERSION,
  BOARD_METRICS,
  manifestDigest,
} from "./board/format.js";
export type { DriftEntry } from "./board/decide.js";
export {
  comparisonTable,
  composeBoard,
  diffBoards,
  driftLine,
  renderBoardSummary,
} from "./board/decide.js";
