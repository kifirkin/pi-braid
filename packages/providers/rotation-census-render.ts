/**
 * The rotation-census renderer: the pure `ring_health` section text built
 * from a census record and a clock.
 *
 * A sibling part of the rotation-census module (`./rotation-census.ts` is the
 * entry and re-exports this surface).
 */

import {
  CENSUS_WINDOW_DAYS,
  ROTATION_CLASSES,
  dayKey,
} from "./rotation-census-types";
import type {
  RotationCensus,
  RotationRow,
  RotationSectionOptions,
} from "./rotation-census-types";

// Rendering

/**
 * The `ring_health` section: one header line, one line per class, per-pair
 * counts inside each class line, highest count first. Pure: same record and
 * same clock in means same text out.
 *
 * Three readings, kept apart on purpose:
 *
 *   - a record that could not be read, or no record handed in at all, prints
 *     `no record`: a broken instrument must not render as a table of zeros;
 *   - a host that has recorded nothing inside the window prints the zero table
 *     with one line saying so, so a quiet week cannot be read as a broken
 *     instrument either;
 *   - a populated window prints every class a rotation can carry (a `key` zero
 *     answers "did the credentials die") plus any class the record holds.
 */
export function formatRotationSection(
  census: RotationCensus | null | undefined,
  options: RotationSectionOptions = {},
): string {
  const days = Math.max(1, Math.trunc(options.days ?? CENSUS_WINDOW_DAYS));
  const now = options.now ?? Date.now();
  const header = `rotations, last ${days} day(s):`;
  if (!census || census.state === "unavailable") return `${header} no record`;
  const rows = rowsInWindow(census, now, days);
  if (rows.length === 0) {
    return `${header} 0 total\n  no rotations in this window`;
  }
  const byClass = new Map<string, Map<string, number>>();
  for (const row of rows) {
    let pairs = byClass.get(row.class);
    if (!pairs) {
      pairs = new Map();
      byClass.set(row.class, pairs);
    }
    const pair = `${row.from} -> ${row.to}`;
    pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
  }
  const lines = [`${header} ${rows.length} total`];
  for (const entry of classCounts(byClass)) {
    const pairs = [...(byClass.get(entry.name) ?? new Map<string, number>())];
    pairs.sort((a, b) => b[1] - a[1] || compare(a[0], b[0]));
    const detail =
      pairs.length === 0
        ? ""
        : `   ${pairs.map(([pair, n]) => `${pair} (${n})`).join(", ")}`;
    lines.push(
      `  ${entry.name.padEnd(11)}${String(entry.count).padStart(2)}${detail}`,
    );
  }
  return lines.join("\n");
}

/**
 * Every class the section prints: the classes a rotation can carry, plus any
 * class the record actually holds, so a stored row is never hidden. Highest
 * count first, ties by name, which puts the zero lines last.
 */
function classCounts(
  byClass: ReadonlyMap<string, ReadonlyMap<string, number>>,
): { name: string; count: number }[] {
  const names = new Set<string>([...ROTATION_CLASSES, ...byClass.keys()]);
  return [...names]
    .map((name) => ({
      name,
      count: [...(byClass.get(name)?.values() ?? [])].reduce(
        (sum, n) => sum + n,
        0,
      ),
    }))
    .sort((a, b) => b.count - a.count || compare(a.name, b.name));
}

/** The rows whose day key falls in the window, flattened. */
function rowsInWindow(
  census: RotationCensus,
  now: number,
  days: number,
): RotationRow[] {
  const keys = new Set(dayKeysEndingAt(now, days));
  const rows: RotationRow[] = [];
  for (const [key, bucket] of Object.entries(census.days)) {
    if (keys.has(key)) rows.push(...bucket);
  }
  return rows;
}

/**
 * The window's day keys, today first. Built from local calendar fields
 * (`getDate() - i`) rather than by subtracting 24 h, so a daylight-saving
 * boundary cannot repeat or skip a day.
 */
function dayKeysEndingAt(now: number, days: number): string[] {
  const today = new Date(now);
  const keys: string[] = [];
  for (let i = 0; i < days; i++) {
    keys.push(
      dayKey(
        new Date(
          today.getFullYear(),
          today.getMonth(),
          today.getDate() - i,
          12,
        ).getTime(),
      ),
    );
  }
  return keys;
}

/** Locale-independent string order, so the text is byte-identical on any host. */
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
