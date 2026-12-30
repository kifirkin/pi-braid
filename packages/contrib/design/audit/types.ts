/**
 * The audit contract: the snapshot record the adapter writes, the audit
 * reports the ruler returns, the width bounds and the width normaliser.
 */

import type { DesignTokens } from "../tokens.js";

export interface SnapshotRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The computed style fields the audit reads. */
export interface SnapshotStyle {
  color: string;
  backgroundColor: string;
  fontSize: string;
  fontWeight: string;
  lineHeight: string;
  marginTop: string;
  marginRight: string;
  marginBottom: string;
  marginLeft: string;
  paddingTop: string;
  paddingRight: string;
  paddingBottom: string;
  paddingLeft: string;
  borderRadius: string;
  boxShadow: string;
  display: string;
  visibility: string;
  opacity: string;
  /** Computed font-family stack; absent in older recorded snapshots. */
  fontFamily?: string;
  /** Computed border colour when a border is painted; absent otherwise. */
  borderColor?: string;
  /** Computed outline colour when an outline is painted; absent otherwise. */
  outlineColor?: string;
}

export interface SnapshotMedia {
  kind: "image" | "video";
  /** Images: whether the `alt` attribute is present (empty alt is present). */
  hasAlt?: boolean;
  alt?: string | null;
  /** Videos: whether `poster` names a non-empty URL. */
  hasPoster?: boolean;
  hasControls?: boolean;
  /** Images: `complete && naturalWidth === 0`. */
  broken?: boolean;
  naturalWidth?: number;
}

export interface SnapshotReducedMotion {
  /** Whether `window.matchMedia` exists. */
  supported: boolean;
  /** Current `(prefers-reduced-motion: reduce)` match, best effort. */
  prefersReducedMotion: boolean | null;
  /** Animations present at capture time (including frozen animations). */
  activeAnimationCount: number;
  /** Whether a stylesheet rule mentions `prefers-reduced-motion`. */
  definesReducedMotion: boolean | null;
}

export interface SnapshotFocus {
  /** Static count of stylesheet rules mentioning `:focus` or `:focus-visible`. */
  focusVisibleRules: number | null;
}

export interface SnapshotNode {
  /** Lowercase tag name. */
  tag: string;
  /** Stable selector path from `html`, tag plus `:nth-of-type`. */
  path: string;
  /** Index of the parent node, or null for the root. Always below the node's index. */
  parent: number | null;
  rect: SnapshotRect;
  style: SnapshotStyle;
  /** Direct text of the element, whitespace collapsed; empty when it is a container. */
  text: string;
  /** Code points in `text`. */
  textLength: number;
  interactive: boolean;
  scrollWidth: number;
  clientWidth: number;
  /** Trimmed collapsed textContent, recorded for headings. */
  textContent?: string;
  /** Accessible name from aria-label/title/textContent, recorded for controls. */
  accessibleName?: string;
  /** Media metadata, recorded for img and video elements. */
  media?: SnapshotMedia;
}

export interface Snapshot {
  /** Recording metadata; never measured. */
  url?: string;
  viewportWidth: number;
  viewportHeight: number;
  documentWidth?: number;
  documentHeight: number;
  /** The opaque colour the browser paints behind the page. */
  canvasColor: string;
  nodes: SnapshotNode[];
  /** Motion probe metadata; absent in older recorded snapshots. */
  reducedMotion?: SnapshotReducedMotion;
  /** Static focus-rule probe; absent in older recorded snapshots. */
  focus?: SnapshotFocus;
  /** Primary family -> `document.fonts.check` verdict, best effort. */
  fontChecks?: Record<string, boolean | null>;
}

export interface AuditOptions {
  designTokens?: DesignTokens | null;
  /** Smallest accepted pointer target, both axes. */
  minTargetPx?: number;
  /** Spacing values are on-grid when they are a multiple of this. */
  gridStepPx?: number;
  /** Visible text below this computed size is reported as tiny. */
  minimumFontPx?: number;
}

export interface ValueUse {
  /** The value as rendered, for example `16px`, `400`, `normal`, or a shadow. */
  value: string;
  /** The comparable number: px for dimensions, the weight itself; null otherwise. */
  numeric: number | null;
  count: number;
  /**
   * Font size on the type scale, or spacing on the grid step. This is a
   * per-value judgement, not element alignment; null where not judged.
   */
  onGrid: boolean | null;
  /** In the project token file; null when the file has no comparable section. */
  inTokens: boolean | null;
}

export interface Inventory {
  fontSizes: ValueUse[];
  fontWeights: ValueUse[];
  lineHeights: ValueUse[];
  fontFamilies: ValueUse[];
  spacings: ValueUse[];
  radii: ValueUse[];
  shadows: ValueUse[];
  /** Distinct CSS colour values used for text, backgrounds, borders and outlines. */
  colorValues: ValueUse[];
}

export interface ContrastFailure {
  path: string;
  text: string;
  foreground: string;
  background: string;
  ratio: number;
  required: number;
  fontSizePx: number;
  fontWeight: number;
}

export interface ContrastReport {
  /** Text-bearing elements measured. */
  checked: number;
  /** Text-bearing elements whose colour or size could not be read. */
  skipped: number;
  /**
   * The lowest ratio any checked pair reached, failing or passing; null when
   * no pair was measured. A page can pass every pair and still creep toward
   * the line, so the failure list alone does not say how much room is left.
   */
  smallest: number | null;
  failures: ContrastFailure[];
}

export interface ColorUse {
  value: string;
  coverage: number;
  area: number;
}

export interface TapTarget {
  path: string;
  width: number;
  height: number;
}

export interface OverflowFinding {
  path: string;
  reason: "scroll" | "viewport";
  right: number;
  scrollWidth: number;
  clientWidth: number;
}

export interface TinyTextFinding {
  path: string;
  text: string;
  fontSizePx: number;
}

export interface ClippedTextFinding {
  path: string;
  text: string;
  scrollWidth: number;
  clientWidth: number;
}

export interface HeadingEntry {
  level: number;
  tag: string;
  text: string;
  path: string;
}

export interface ControlsReport {
  total: number;
  labeled: number;
  unlabeled: number;
}

export interface UnlabeledControl {
  path: string;
  tag: string;
}

export interface MediaFinding {
  path: string;
  kind: "image" | "video";
  issues: Array<
    "missing-alt" | "broken" | "missing-poster" | "missing-controls"
  >;
}

export interface MediaReport {
  images: number;
  videos: number;
  findings: MediaFinding[];
}

export interface ReducedMotionReport {
  supported: boolean | null;
  prefersReducedMotion: boolean | null;
  activeAnimationCount: number | null;
  definesReducedMotion: boolean | null;
  /** True when animations are present and no reduced-motion rule was found. */
  finding: boolean;
}

export interface FocusReport {
  focusVisibleRules: number | null;
}

export interface FontLoadFinding {
  family: string;
  loaded: boolean | null;
}

export interface FindingsCount {
  contrast: number;
  offGrid: number;
  missingTokens: number;
  tapTargets: number;
  overflow: number;
  tinyText: number;
  clippedText: number;
  unlabeledControls: number;
  missingH1: number;
  media: number;
  motion: number;
  fonts: number;
  total: number;
}

export interface WidthAudit {
  width: number;
  documentHeight: number;
  colors: ColorUse[];
  /** Sum of the rounded colour percentages; 100 when the page has area. */
  coverageTotal: number;
  contrast: ContrastReport;
  inventory: Inventory;
  tapTargets: TapTarget[];
  overflow: OverflowFinding[];
  tinyText: TinyTextFinding[];
  clippedText: ClippedTextFinding[];
  headings: HeadingEntry[];
  missingH1: boolean;
  controls: ControlsReport;
  unlabeledControls: UnlabeledControl[];
  media: MediaReport;
  reducedMotion: ReducedMotionReport;
  focus: FocusReport;
  fontLoads: FontLoadFinding[];
  findings: FindingsCount;
}

export interface FindingsAtWidth extends FindingsCount {
  width: number;
}

export interface Audit {
  target: string | null;
  widths: WidthAudit[];
  params: {
    minTargetPx: number;
    gridStepPx: number;
    minimumFontPx: number;
    typeScale: number[];
    tokenFile: boolean;
    tokenCount: number;
  };
  /** The narrowest measured width: the width a report names as its verdict. */
  findings: FindingsAtWidth;
}

export const DEFAULT_MIN_TARGET = 44;
export const DEFAULT_GRID_STEP = 4;
export const DEFAULT_MIN_FONT_PX = 12;

/** Viewports a ruler is asked about when the caller names none. */
export const DEFAULT_WIDTHS = [320, 390, 768, 1440];

/**
 * A viewport outside this range is refused rather than measured: the area
 * arithmetic clips every box to the page, and a zero or absurd width turns
 * coverage into a division the report cannot explain.
 */
export const MIN_WIDTH = 240;
export const MAX_WIDTH = 3840;
export const MAX_WIDTHS = 8;

export function normaliseWidths(
  input: number[] | undefined,
  subject: string,
): number[] {
  const widths = input ?? DEFAULT_WIDTHS;
  if (widths.length === 0)
    throw new Error("widths must contain at least one width");
  if (widths.length > MAX_WIDTHS) {
    throw new Error(`at most ${MAX_WIDTHS} widths per ${subject}`);
  }
  for (const width of widths) {
    if (!Number.isInteger(width) || width < MIN_WIDTH || width > MAX_WIDTH) {
      throw new Error(
        `width ${String(width)} is outside ${MIN_WIDTH}..${MAX_WIDTH} CSS px`,
      );
    }
  }
  return widths;
}

/** Type sizes treated as a scale when the project has no type tokens. */
export const DEFAULT_TYPE_SCALE = [12, 14, 16, 18, 20, 24, 30, 32, 36, 48, 60];
