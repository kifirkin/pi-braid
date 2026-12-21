// Width-free formatting primitives for the voice panel: the mic meter, the Jev
// scale and the small text helpers the line builders share.

export const PANEL_ELLIPSIS = "…";

const METER_FILL = "█";
const METER_EMPTY = "░";
const METER_EIGHTHS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];
const DEFAULT_METER_CELLS = 10;
const DEFAULT_JEV_CELLS = 17;
const LABEL_COLUMN_WIDTH = 6;

export interface JevThresholds {
  askAt: number;
  deferBelow: number;
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

export function labelPrefix(label: string): string {
  return `  ${label.padEnd(LABEL_COLUMN_WIDTH)} `;
}

export function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function compactRatio(value: number): string {
  const fixed = clamp01(value).toFixed(2);
  return fixed.startsWith("0.") ? fixed.slice(1) : fixed;
}

/** Filled block meter for a 0..1 mic level, with eighth-block partial cells. */
export function renderMeter(
  level: number,
  cells = DEFAULT_METER_CELLS,
): string {
  const size = Math.max(1, Math.floor(cells));
  const eighths = Math.round(clamp01(level) * size * 8);
  const full = Math.floor(eighths / 8);
  const partial = eighths % 8;
  let out = METER_FILL.repeat(Math.min(full, size));
  let used = Math.min(full, size);
  if (partial > 0 && used < size) {
    out += METER_EIGHTHS[partial];
    used += 1;
  }
  return out + METER_EMPTY.repeat(size - used);
}

/**
 * Scale for a Jev probability: `├` marks deferBelow, `┤` marks askAt, `●` is
 * p. On a tick, p renders as `◉`, which marks both the threshold and the
 * exact position; the numeric values beside the scale stay exact too.
 */
export function renderJevScale(
  p: number | null,
  thresholds: JevThresholds,
  cells = DEFAULT_JEV_CELLS,
): string {
  const size = Math.max(3, Math.floor(cells));
  const last = size - 1;
  const chars = Array.from({ length: size }, () => "─");
  const askIndex = Math.round(clamp01(thresholds.askAt) * last);
  const deferIndex = Math.round(clamp01(thresholds.deferBelow) * last);
  if (askIndex === deferIndex) chars[askIndex] = "┼";
  else {
    chars[deferIndex] = "├";
    chars[askIndex] = "┤";
  }
  if (p !== null && Number.isFinite(p)) {
    const pIndex = Math.round(clamp01(p) * last);
    chars[pIndex] = pIndex === askIndex || pIndex === deferIndex ? "◉" : "●";
  }
  return chars.join("");
}
