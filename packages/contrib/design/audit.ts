/**
 * The ruler's pure half: a snapshot of one rendered page in, an audit out.
 *
 * No I/O, no clock, no randomness. The adapter records the snapshot; this
 * module decides what it measures, so a gate can run on files and produce the
 * same numbers on a machine with no browser.
 *
 * A snapshot is a flat array of node records in document order. Every child
 * index is greater than its parent's, which lets the ancestor walk for an
 * effective background stay a linear memo instead of a re-traversal per node.
 *
 * Bounds, stated because a measurement that hides them is a lie:
 * - colour coverage paints node boxes in document order; sibling overlap is
 *   resolved topmost-last, and z-index is not read;
 * - a background narrower than its element box (gradient, image, clip) is
 *   counted as the element box in its computed solid colour;
 * - text contrast reads the element's own computed colour and direct text, so
 *   a painted decoration behind the glyphs is not modelled;
 * - the inline-text exemption from the 44px pointer-target rule is not
 *   applied: a link box below the minimum is reported;
 * - `offGrid` counts distinct values (font sizes off the type scale, spacing
 *   not a multiple of the grid step), not element alignment; text overlap is
 *   not measured.
 *
 * The implementation lives in the sibling `audit/*.ts` modules (`types.ts`
 * the snapshot and report contracts with the width bounds, `helpers.ts` the
 * parsing, validation and interval helpers, `measure.ts` the per-snapshot
 * measurement, `aggregate.ts` the multi-width verdict); this file is the
 * entry point re-exporting the module's public surface.
 */

export type {
  Audit,
  AuditOptions,
  ClippedTextFinding,
  ColorUse,
  ContrastFailure,
  ContrastReport,
  ControlsReport,
  FindingsAtWidth,
  FindingsCount,
  FocusReport,
  FontLoadFinding,
  HeadingEntry,
  Inventory,
  MediaFinding,
  MediaReport,
  OverflowFinding,
  ReducedMotionReport,
  Snapshot,
  SnapshotFocus,
  SnapshotMedia,
  SnapshotNode,
  SnapshotRect,
  SnapshotReducedMotion,
  SnapshotStyle,
  TapTarget,
  TinyTextFinding,
  UnlabeledControl,
  ValueUse,
  WidthAudit,
} from "./audit/types.js";
export {
  DEFAULT_GRID_STEP,
  DEFAULT_MIN_FONT_PX,
  DEFAULT_MIN_TARGET,
  DEFAULT_TYPE_SCALE,
  DEFAULT_WIDTHS,
  MAX_WIDTH,
  MAX_WIDTHS,
  MIN_WIDTH,
  normaliseWidths,
} from "./audit/types.js";
export { auditSnapshot } from "./audit/measure.js";
export { auditSnapshots } from "./audit/aggregate.js";
