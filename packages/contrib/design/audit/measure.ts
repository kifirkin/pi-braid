/**
 * The per-snapshot measurement: one snapshot in, one width's audit out.
 */

import {
  composite,
  contrastRatio,
  parseColor,
  toHex,
  type Rgba,
} from "../colors.js";
import { NO_TOKENS } from "../tokens.js";
import {
  WHITE,
  assertSnapshot,
  hasText,
  isRendered,
  largeText,
  mergeIntervals,
  parseNumber,
  parsePx,
  round2,
  snippet,
  uniqueSorted,
  uncovered,
  type Layer,
} from "./helpers.js";
import {
  DEFAULT_GRID_STEP,
  DEFAULT_MIN_FONT_PX,
  DEFAULT_MIN_TARGET,
  type AuditOptions,
  type ColorUse,
  type ContrastFailure,
  type FindingsCount,
  type OverflowFinding,
  type Snapshot,
  type TapTarget,
  type WidthAudit,
} from "./types.js";
import { measureSnapshotFindings } from "./findings.js";
import { measureInventory } from "./inventory.js";

/** Measure one snapshot. Throws on a malformed snapshot; never on a weird page. */
export function auditSnapshot(
  snapshot: Snapshot,
  options: AuditOptions = {},
): WidthAudit {
  assertSnapshot(snapshot, "auditSnapshot");

  const tokens = options.designTokens ?? NO_TOKENS;
  const minTargetPx = options.minTargetPx ?? DEFAULT_MIN_TARGET;
  const gridStepPx = options.gridStepPx ?? DEFAULT_GRID_STEP;
  const minimumFontPx = options.minimumFontPx ?? DEFAULT_MIN_FONT_PX;
  const width = snapshot.viewportWidth;
  const height = snapshot.documentHeight;
  const pageArea = width * height;
  const nodes = snapshot.nodes;

  const canvasBase = parseColor(snapshot.canvasColor) ?? WHITE;
  const canvas = canvasBase.a >= 1 ? canvasBase : composite(canvasBase, WHITE);

  const backgrounds: Array<Rgba | undefined> = new Array(nodes.length);

  /** The opaque colour painted behind this element, ancestors included. */
  function backgroundAt(index: number): Rgba {
    const chain: number[] = [];
    let base = canvas;
    let cursor: number | null = index;
    while (cursor !== null) {
      const cached = backgrounds[cursor];
      if (cached !== undefined) {
        base = cached;
        break;
      }
      chain.push(cursor);
      const parent: number | null = nodes[cursor].parent;
      cursor = parent === null || parent >= cursor ? null : parent;
    }
    for (let at = chain.length - 1; at >= 0; at -= 1) {
      const node = nodes[chain[at]];
      const own = parseColor(node.style.backgroundColor);
      if (own !== null && own.a > 0) {
        base = composite(own, base);
        if (base.a < 1) base = composite(base, canvas);
      }
      backgrounds[chain[at]] = base;
    }
    return base;
  }

  // Contrast: direct text against the flattened background.
  const failures: ContrastFailure[] = [];
  let checked = 0;
  let skipped = 0;
  let smallest: number | null = null;
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    if (!isRendered(node) || !hasText(node)) continue;
    const foreground = parseColor(node.style.color);
    const fontSizePx = parsePx(node.style.fontSize);
    const fontWeight = parseNumber(node.style.fontWeight);
    // A transparent computed colour is text painted by something else (a
    // gradient clipped to the glyphs, an image fill); its contrast is not in
    // the record, so it is skipped rather than measured as background-on-background.
    if (
      foreground === null ||
      foreground.a <= 0 ||
      fontSizePx === null ||
      fontWeight === null
    ) {
      skipped += 1;
      continue;
    }
    const background = backgroundAt(index);
    const flattenedForeground = toHex(composite(foreground, background));
    const ratio = contrastRatio(foreground, background);
    const required = largeText(fontSizePx, fontWeight) ? 3 : 4.5;
    checked += 1;
    if (smallest === null || ratio < smallest) smallest = ratio;
    if (ratio + 1e-9 < required) {
      failures.push({
        path: node.path,
        text: snippet(node.text),
        foreground: flattenedForeground,
        background: toHex(background),
        ratio: round2(ratio),
        required,
        fontSizePx: round2(fontSizePx),
        fontWeight: round2(fontWeight),
      });
    }
  }
  failures.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  // Colour coverage: page area, topmost painted box per region.
  const layers: Layer[] = [
    { color: toHex(canvas), x0: 0, y0: 0, x1: width, y1: height, order: -1 },
  ];
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    if (!isRendered(node)) continue;
    const own = parseColor(node.style.backgroundColor);
    if (own === null || own.a <= 0) continue;
    const x0 = Math.max(0, node.rect.x);
    const y0 = Math.max(0, node.rect.y);
    const x1 = Math.min(width, node.rect.x + node.rect.width);
    const y1 = Math.min(height, node.rect.y + node.rect.height);
    if (x1 <= x0 || y1 <= y0) continue;
    layers.push({
      color: toHex(backgroundAt(index)),
      x0,
      y0,
      x1,
      y1,
      order: index,
    });
  }

  const areas = new Map<string, number>();
  if (pageArea > 0 && layers.length > 0) {
    const xs = uniqueSorted(layers.flatMap((layer) => [layer.x0, layer.x1]));
    for (let xi = 0; xi < xs.length - 1; xi += 1) {
      const x0 = xs[xi];
      const x1 = xs[xi + 1];
      if (x1 <= x0) continue;
      const active = layers
        .filter((layer) => layer.x0 <= x0 && layer.x1 >= x1)
        .sort((a, b) => b.order - a.order);
      if (active.length === 0) continue;
      const covered: Array<[number, number]> = [];
      for (const layer of active) {
        for (const [y0, y1] of uncovered(layer.y0, layer.y1, covered)) {
          const area = (x1 - x0) * (y1 - y0);
          areas.set(layer.color, (areas.get(layer.color) ?? 0) + area);
        }
        covered.push([layer.y0, layer.y1]);
        mergeIntervals(covered);
      }
    }
  }

  // Percentages are a partition of the page: apportion the rounding so the
  // printed values sum to exactly 100.00 instead of drifting by the cents each
  // independent round-off loses.
  interface Draft {
    value: string;
    area: number;
    cents: number;
    remainder: number;
  }
  const drafts: Draft[] = [...areas.entries()].map(([value, area]) => {
    const exact = pageArea > 0 ? (area / pageArea) * 100 : 0;
    const cents = Math.floor(exact * 100 + 1e-9);
    return {
      value,
      area: round2(area),
      cents,
      remainder: exact * 100 - cents,
    };
  });
  const targetCents = pageArea > 0 ? 10000 : 0;
  let assigned = drafts.reduce((sum, draft) => sum + draft.cents, 0);
  const byRemainder = [...drafts].sort((a, b) =>
    b.remainder !== a.remainder
      ? b.remainder - a.remainder
      : a.value < b.value
        ? -1
        : a.value > b.value
          ? 1
          : 0,
  );
  for (const draft of byRemainder) {
    if (assigned >= targetCents) break;
    draft.cents += 1;
    assigned += 1;
  }
  for (
    let at = byRemainder.length - 1;
    at >= 0 && assigned > targetCents;
    at -= 1
  ) {
    const draft = byRemainder[at];
    if (draft.cents === 0) continue;
    draft.cents -= 1;
    assigned -= 1;
  }
  const colors: ColorUse[] = drafts
    .map((draft) => ({
      value: draft.value,
      coverage: draft.cents / 100,
      area: draft.area,
    }))
    .sort((a, b) =>
      b.coverage !== a.coverage
        ? b.coverage - a.coverage
        : a.value < b.value
          ? -1
          : a.value > b.value
            ? 1
            : 0,
    );
  const coverageTotal = round2(
    colors.reduce((sum, color) => sum + color.coverage, 0),
  );

  const inventory = measureInventory(nodes, tokens, gridStepPx);

  // Tap targets.
  const tapTargets: TapTarget[] = [];
  for (const node of nodes) {
    if (!node.interactive || !isRendered(node)) continue;
    if (node.rect.width >= minTargetPx && node.rect.height >= minTargetPx) {
      continue;
    }
    tapTargets.push({
      path: node.path,
      width: round2(node.rect.width),
      height: round2(node.rect.height),
    });
  }
  tapTargets.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  // Overflow: the element's own scrollbox, or its right edge past the viewport.
  const overflow: OverflowFinding[] = [];
  for (const node of nodes) {
    if (node.tag === "html" || node.tag === "body") continue;
    if (!isRendered(node)) continue;
    if (node.style.display === "inline" || node.style.display === "contents") {
      continue;
    }
    const right = node.rect.x + node.rect.width;
    if (node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1) {
      overflow.push({
        path: node.path,
        reason: "scroll",
        right: round2(right),
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
      });
      continue;
    }
    if (right > width + 0.5) {
      overflow.push({
        path: node.path,
        reason: "viewport",
        right: round2(right),
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
      });
    }
  }
  overflow.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const {
    tinyText,
    clippedText,
    headings,
    missingH1,
    controls,
    unlabeledControls,
    media,
    reducedMotion,
    focus,
    fontLoads,
  } = measureSnapshotFindings(snapshot, minimumFontPx);

  const inventoryValues = [
    ...inventory.fontSizes,
    ...inventory.fontWeights,
    ...inventory.lineHeights,
    ...inventory.fontFamilies,
    ...inventory.spacings,
    ...inventory.radii,
    ...inventory.shadows,
    ...inventory.colorValues,
  ];
  const offGrid = inventoryValues.filter(
    (value) => value.onGrid === false,
  ).length;
  const missingTokens = inventoryValues.filter(
    (value) => value.inTokens === false,
  ).length;
  const findings: FindingsCount = {
    contrast: failures.length,
    offGrid,
    missingTokens,
    tapTargets: tapTargets.length,
    overflow: overflow.length,
    tinyText: tinyText.length,
    clippedText: clippedText.length,
    unlabeledControls: unlabeledControls.length,
    missingH1: missingH1 ? 1 : 0,
    media: media.findings.length,
    motion: reducedMotion.finding ? 1 : 0,
    fonts: fontLoads.filter((font) => font.loaded === false).length,
    total: 0,
  };
  findings.total =
    findings.contrast +
    findings.offGrid +
    findings.missingTokens +
    findings.tapTargets +
    findings.overflow +
    findings.tinyText +
    findings.clippedText +
    findings.unlabeledControls +
    findings.missingH1 +
    findings.media +
    findings.motion +
    findings.fonts;

  return {
    width,
    documentHeight: round2(height),
    colors,
    coverageTotal,
    contrast: {
      checked,
      skipped,
      smallest: smallest === null ? null : round2(smallest),
      failures,
    },
    inventory,
    tapTargets,
    overflow,
    tinyText,
    clippedText,
    headings,
    missingH1,
    controls,
    unlabeledControls,
    media,
    reducedMotion,
    focus,
    fontLoads,
    findings,
  };
}
