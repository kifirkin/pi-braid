/**
 * Measurement helpers shared by the snapshot audit: number parsing and
 * formatting, snapshot validation, render checks, interval arithmetic and the
 * value-inventory buckets.
 */

import type { Rgba } from "../colors.js";
import type { Snapshot, SnapshotNode, ValueUse } from "./types.js";

export const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function formatNumber(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return String(rounded);
}

export function pxValue(value: number): string {
  return `${formatNumber(value)}px`;
}

export function snippet(text: string): string {
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

export function parsePx(value: string | null | undefined): number | null {
  if (typeof value !== "string") return null;
  const match = /^(-?\d+(?:\.\d+)?)px$/.exec(value.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  return Number.isFinite(amount) ? amount : null;
}

export function parseNumber(value: string | null | undefined): number | null {
  if (typeof value !== "string") return null;
  const amount = Number(value.trim());
  return Number.isFinite(amount) ? amount : null;
}

export function near(a: number, b: number, epsilon = 0.0005): boolean {
  return Math.abs(a - b) < epsilon;
}

export function assertSnapshot(snapshot: Snapshot, where: string): void {
  if (snapshot === null || typeof snapshot !== "object") {
    throw new Error(`${where}: snapshot is not an object`);
  }
  if (
    !(snapshot.viewportWidth > 0) ||
    !Number.isFinite(snapshot.viewportWidth)
  ) {
    throw new Error(`${where}: viewportWidth must be a positive number`);
  }
  if (
    !(snapshot.documentHeight > 0) ||
    !Number.isFinite(snapshot.documentHeight)
  ) {
    throw new Error(`${where}: documentHeight must be a positive number`);
  }
  if (!Array.isArray(snapshot.nodes)) {
    throw new Error(`${where}: nodes must be an array`);
  }
  for (let index = 0; index < snapshot.nodes.length; index += 1) {
    const node = snapshot.nodes[index];
    if (node === null || typeof node !== "object") {
      throw new Error(`${where}: node ${index} is not an object`);
    }
    if (typeof node.path !== "string" || node.path === "") {
      throw new Error(`${where}: node ${index} has no selector path`);
    }
    if (
      node.parent !== null &&
      (!Number.isInteger(node.parent) ||
        node.parent < 0 ||
        node.parent >= index)
    ) {
      throw new Error(
        `${where}: node ${index} (${node.path}) has parent ${String(node.parent)}, ` +
          "which is not an earlier node; snapshots must be in document order",
      );
    }
    const rect = node.rect;
    if (
      rect === null ||
      typeof rect !== "object" ||
      !Number.isFinite(rect.x) ||
      !Number.isFinite(rect.y) ||
      !Number.isFinite(rect.width) ||
      !Number.isFinite(rect.height)
    ) {
      throw new Error(
        `${where}: node ${index} (${node.path}) has no numeric rect`,
      );
    }
    if (node.style === null || typeof node.style !== "object") {
      throw new Error(`${where}: node ${index} (${node.path}) has no style`);
    }
  }
}

export function isRendered(node: SnapshotNode): boolean {
  if (node.style.display === "none") return false;
  if (
    node.style.visibility === "hidden" ||
    node.style.visibility === "collapse"
  ) {
    return false;
  }
  if (node.rect.width <= 0 || node.rect.height <= 0) return false;
  const opacity = parseNumber(node.style.opacity);
  if (opacity !== null && opacity <= 0) return false;
  return true;
}

export function hasText(node: SnapshotNode): boolean {
  return node.textLength > 0 && node.text.trim() !== "";
}

export function largeText(fontSizePx: number, fontWeight: number): boolean {
  return fontSizePx >= 24 || (fontWeight >= 700 && fontSizePx >= 18.66);
}

export interface Layer {
  color: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  order: number;
}

export function uniqueSorted(values: number[]): number[] {
  return [...new Set(values)].sort((a, b) => a - b);
}

/** Subtract already-painted y intervals from one layer's interval. */
export function uncovered(
  y0: number,
  y1: number,
  covered: Array<[number, number]>,
): Array<[number, number]> {
  const pieces: Array<[number, number]> = [];
  let cursor = y0;
  for (const [start, end] of covered) {
    if (end <= cursor) continue;
    if (start >= y1) break;
    if (start > cursor) pieces.push([cursor, Math.min(start, y1)]);
    cursor = Math.max(cursor, end);
    if (cursor >= y1) break;
  }
  if (cursor < y1) pieces.push([cursor, y1]);
  return pieces;
}

export function mergeIntervals(intervals: Array<[number, number]>): void {
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let write = 0;
  for (let read = 0; read < intervals.length; read += 1) {
    if (write > 0 && intervals[read][0] <= intervals[write - 1][1]) {
      intervals[write - 1][1] = Math.max(
        intervals[write - 1][1],
        intervals[read][1],
      );
      continue;
    }
    intervals[write] = intervals[read];
    write += 1;
  }
  intervals.length = write;
}

export interface ValueBucket {
  numeric: number | null;
  count: number;
}

export function bump(
  bucket: Map<string, ValueBucket>,
  value: string,
  numeric: number | null,
): void {
  const existing = bucket.get(value);
  if (existing) {
    existing.count += 1;
    return;
  }
  bucket.set(value, { numeric, count: 1 });
}

export function valueUses(
  bucket: Map<string, ValueBucket>,
  judge: (
    numeric: number | null,
    value: string,
  ) => {
    onGrid: boolean | null;
    inTokens: boolean | null;
  },
): ValueUse[] {
  return [...bucket.entries()]
    .map(([value, entry]) => {
      const judged = judge(entry.numeric, value);
      return {
        value,
        numeric: entry.numeric,
        count: entry.count,
        onGrid: judged.onGrid,
        inTokens: judged.inTokens,
      };
    })
    .sort((a, b) => {
      const left = a.numeric ?? Number.POSITIVE_INFINITY;
      const right = b.numeric ?? Number.POSITIVE_INFINITY;
      if (left !== right) return left - right;
      return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
    });
}

export function verdict(
  numeric: number | null,
  values: number[],
  present: boolean,
): boolean | null {
  if (!present || numeric === null) return null;
  return values.some((value) => near(value, numeric));
}
