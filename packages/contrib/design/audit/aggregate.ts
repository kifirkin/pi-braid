/**
 * The multi-width audit: one measurement per snapshot, with the narrowest
 * width supplying the audit-level verdict.
 */

import { NO_TOKENS } from "../tokens.js";
import { auditSnapshot } from "./measure.js";
import {
  DEFAULT_GRID_STEP,
  DEFAULT_MIN_FONT_PX,
  DEFAULT_MIN_TARGET,
  DEFAULT_TYPE_SCALE,
  type Audit,
  type AuditOptions,
  type Snapshot,
} from "./types.js";

/**
 * Measure a set of snapshots, one per width. Widths are sorted ascending and
 * must be unique; the narrowest width supplies the audit-level verdict.
 */
export function auditSnapshots(
  snapshots: Snapshot[],
  options: AuditOptions = {},
): Audit {
  if (!Array.isArray(snapshots) || snapshots.length === 0) {
    throw new Error("auditSnapshots: at least one snapshot is required");
  }
  const sorted = [...snapshots].sort(
    (a, b) => a.viewportWidth - b.viewportWidth,
  );
  const seen = new Set<number>();
  for (const snapshot of sorted) {
    if (seen.has(snapshot.viewportWidth)) {
      throw new Error(
        `auditSnapshots: duplicate snapshot width ${snapshot.viewportWidth}`,
      );
    }
    seen.add(snapshot.viewportWidth);
  }
  const widths = sorted.map((snapshot) => auditSnapshot(snapshot, options));
  const narrowest = widths[0];

  const tokens = options.designTokens ?? NO_TOKENS;
  return {
    target: sorted[0].url ?? null,
    widths,
    params: {
      minTargetPx: options.minTargetPx ?? DEFAULT_MIN_TARGET,
      gridStepPx: options.gridStepPx ?? DEFAULT_GRID_STEP,
      minimumFontPx: options.minimumFontPx ?? DEFAULT_MIN_FONT_PX,
      typeScale:
        tokens.present.fontSizes && tokens.fontSizes.length > 0
          ? tokens.fontSizes
          : DEFAULT_TYPE_SCALE,
      tokenFile: tokens !== NO_TOKENS,
      tokenCount: tokens.tokenCount,
    },
    findings: { width: narrowest.width, ...narrowest.findings },
  };
}
