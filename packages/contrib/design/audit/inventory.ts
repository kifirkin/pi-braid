/**
 * Value inventory for one snapshot: distinct font sizes, weights, line heights,
 * font families, spacings, radii, shadows and colour values with token verdicts.
 */

import { canonicalColor } from "../colors.js";
import {
  fontFamilyKey,
  normaliseFontFamily,
  primaryFontFamily,
  type DesignTokens,
} from "../tokens.js";
import {
  bump,
  formatNumber,
  hasText,
  isRendered,
  near,
  parseNumber,
  parsePx,
  pxValue,
  valueUses,
  verdict,
  type ValueBucket,
} from "./helpers.js";
import {
  DEFAULT_TYPE_SCALE,
  type Inventory,
  type SnapshotNode,
} from "./types.js";

export function measureInventory(
  nodes: SnapshotNode[],
  tokens: DesignTokens,
  gridStepPx: number,
): Inventory {
  // The value inventory.
  const fontSizes = new Map<string, ValueBucket>();
  const fontWeights = new Map<string, ValueBucket>();
  const lineHeights = new Map<string, ValueBucket>();
  const fontFamilies = new Map<string, ValueBucket>();
  const spacings = new Map<string, ValueBucket>();
  const radii = new Map<string, ValueBucket>();
  const shadows = new Map<string, ValueBucket>();
  const colorValues = new Map<string, ValueBucket>();

  for (const node of nodes) {
    if (!isRendered(node)) continue;
    if (hasText(node)) {
      const size = parsePx(node.style.fontSize);
      if (size !== null) bump(fontSizes, pxValue(size), size);
      const weight = parseNumber(node.style.fontWeight);
      if (weight !== null) bump(fontWeights, formatNumber(weight), weight);
      const heightPx = parsePx(node.style.lineHeight);
      if (heightPx !== null) {
        bump(lineHeights, pxValue(heightPx), heightPx);
      } else if (node.style.lineHeight.trim() !== "") {
        bump(lineHeights, node.style.lineHeight.trim(), null);
      }
      if (typeof node.style.fontFamily === "string") {
        const family = normaliseFontFamily(node.style.fontFamily);
        if (family !== "") bump(fontFamilies, family, null);
      }
      const textColor = canonicalColor(node.style.color);
      if (textColor !== null) bump(colorValues, textColor, null);
    }
    for (const raw of [
      node.style.backgroundColor,
      node.style.borderColor,
      node.style.outlineColor,
    ]) {
      const color = canonicalColor(raw);
      if (color !== null) bump(colorValues, color, null);
    }

    const sides = [
      node.style.marginTop,
      node.style.marginRight,
      node.style.marginBottom,
      node.style.marginLeft,
      node.style.paddingTop,
      node.style.paddingRight,
      node.style.paddingBottom,
      node.style.paddingLeft,
    ];
    for (const side of sides) {
      const value = parsePx(side);
      if (value === null || value === 0) continue;
      bump(spacings, pxValue(value), value);
    }

    const radiusTokens = new Set(
      node.style.borderRadius.split("/")[0].trim().split(/\s+/).filter(Boolean),
    );
    for (const token of radiusTokens) {
      const value = parsePx(token);
      if (value !== null) {
        if (value === 0) continue;
        bump(radii, pxValue(value), value);
      } else if (/^\d+(?:\.\d+)?%$/.test(token)) {
        bump(radii, token, null);
      }
    }

    const shadow = node.style.boxShadow.trim();
    if (shadow !== "" && shadow !== "none") {
      bump(shadows, shadow, null);
    }
  }

  const typeScale =
    tokens.present.fontSizes && tokens.fontSizes.length > 0
      ? tokens.fontSizes
      : DEFAULT_TYPE_SCALE;

  const tokenFamilyKeys = new Set(tokens.fontFamilies.map(fontFamilyKey));
  const tokenPrimaryKeys = new Set(
    tokens.fontFamilies
      .map((family) => fontFamilyKey(primaryFontFamily(family)))
      .filter((family) => family !== ""),
  );
  const tokenColors = new Set(tokens.colors);

  const inventory: Inventory = {
    fontSizes: valueUses(fontSizes, (numeric) => ({
      onGrid:
        numeric === null ? null : typeScale.some((size) => near(size, numeric)),
      inTokens: verdict(numeric, tokens.fontSizes, tokens.present.fontSizes),
    })),
    fontWeights: valueUses(fontWeights, (numeric) => ({
      onGrid: null,
      inTokens: verdict(
        numeric,
        tokens.fontWeights,
        tokens.present.fontWeights,
      ),
    })),
    lineHeights: valueUses(lineHeights, (numeric) => ({
      onGrid: null,
      inTokens: verdict(
        numeric,
        tokens.lineHeights,
        tokens.present.lineHeights,
      ),
    })),
    fontFamilies: valueUses(fontFamilies, (_numeric, value) => ({
      onGrid: null,
      inTokens: tokens.present.fontFamilies
        ? tokenFamilyKeys.has(fontFamilyKey(value)) ||
          tokenPrimaryKeys.has(fontFamilyKey(primaryFontFamily(value)))
        : null,
    })),
    spacings: valueUses(spacings, (numeric) => ({
      onGrid:
        numeric === null
          ? null
          : near(numeric % gridStepPx, 0, 0.001) ||
            near(numeric % gridStepPx, gridStepPx, 0.001),
      inTokens: verdict(numeric, tokens.spacings, tokens.present.spacings),
    })),
    radii: valueUses(radii, (numeric) => ({
      onGrid: null,
      inTokens: verdict(numeric, tokens.radii, tokens.present.radii),
    })),
    shadows: valueUses(shadows, () => ({ onGrid: null, inTokens: null })),
    colorValues: valueUses(colorValues, (_numeric, value) => ({
      onGrid: null,
      inTokens: tokens.present.colors ? tokenColors.has(value) : null,
    })),
  };

  return inventory;
}
