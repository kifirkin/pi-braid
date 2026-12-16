/**
 * Shared helpers behind both versioned-store readers: the problem-list cap,
 * error and record guards, the supported-version normalization, and the
 * migration-step lookup. Both readers call these; none of them knows what a
 * store means.
 */

import { StoreRefusal, type StoreMigration } from "./types.js";

/**
 * How many unusable lines carry a detail string. A store read at session start
 * must not turn a file with thousands of torn lines into thousands of objects
 * held for the session; the counts stay complete, so nothing is lost from the
 * accounting, only from the per-line list a reader prints.
 */
export const PROBLEM_LIMIT = 100;

export function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The supported set as a sorted, ascending list. A wiring error rather than a
 * refusal: no file is named because the caller is the thing that is wrong.
 */
export function supportedVersions(caller: string, supported: readonly number[]): number[] {
  if (!Array.isArray(supported) || supported.length === 0) {
    throw new Error(`${caller}: supported must list at least one version`);
  }
  for (const version of supported) {
    if (!Number.isInteger(version) || version < 0) {
      throw new Error(
        `${caller}: supported holds ${JSON.stringify(version)}, which is not a version`,
      );
    }
  }
  return [...supported].sort((left, right) => left - right);
}

/** One step, or the refusal that names the gap between two versions this reader claimed. */
export function stepOf(
  path: string,
  migrate: StoreMigration | undefined,
  from: number,
  found: number | null,
  supported: readonly number[],
): (data: unknown) => unknown {
  const step = migrate?.[from];
  if (step === undefined) {
    throw new StoreRefusal(
      `${path}: no migration step from version ${from} to ${from + 1}; this reader supports ` +
        `${supported.join(", ")}`,
      path,
      found,
      supported,
      "version",
    );
  }
  return step;
}
