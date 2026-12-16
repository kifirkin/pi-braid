/**
 * The board-run module's public types: a run's input and result, a measured
 * variant, and what a `--check` options bag and result carry.
 */

import type { Snapshot } from "../audit.js";
import type {
  BoardDecision,
  BoardManifest,
  BoardVariantSource,
  DriftEntry,
} from "../board.js";
import type { BoardShot } from "../board-page.js";

export interface BoardVariantRequest {
  name: string;
  path_or_html: string;
}

export interface BoardRunInput {
  variants?: BoardVariantRequest[];
  widths?: number[];
  out_dir?: string;
  title?: string;
  decision?: BoardDecision;
  check?: boolean;
  timeout_ms?: number;
}

export interface MeasuredVariant {
  source: BoardVariantSource;
  snapshots: Snapshot[];
  shots: BoardShot[];
}

export interface BoardRunResult {
  outDir: string;
  pagePath: string;
  manifestPath: string;
  /** Null when a check ran against a record that could not be read. */
  manifest: BoardManifest | null;
  drift: DriftEntry[];
  exitCode: 0 | 1 | 2;
  text: string;
}

/** What a re-render is told about the record it is checking. */
export interface BoardMeasureContext {
  /** The record's own directory: relative sources resolve here first. */
  baseDir: string;
  timeoutMs?: number;
}

export interface BoardCheckOptions {
  timeoutMs?: number;
  /**
   * Renders the record's variants. The default drives a real browser; the
   * check's ordering, digest test and diff are the same either way, so a test
   * can drive them from recorded snapshots without a browser in the loop.
   */
  measure?: (
    sources: BoardVariantSource[],
    widths: number[],
    context: BoardMeasureContext,
  ) => Promise<MeasuredVariant[]>;
}

export interface BoardCheckResult {
  manifestPath: string;
  pagePath: string;
  drift: DriftEntry[];
  notes: string[];
  exitCode: 0 | 1 | 2;
  text: string;
}
