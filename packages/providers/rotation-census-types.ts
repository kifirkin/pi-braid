/**
 * Rotation-census constants, record shapes and the shared day key: the two
 * bounds the store enforces, the reporting window and class list the renderer
 * reads, the public interfaces, and the local wall-clock day formatter both
 * the writer and the renderer bucket by.
 *
 * A sibling part of the rotation-census module (`./rotation-census.ts` is the
 * entry and re-exports this surface).
 */

/**
 * Day buckets kept on disk. Beyond this the oldest bucket is dropped on every
 * write. Two windows wide on purpose: the read surface reports a week, the
 * file keeps a fortnight, so yesterday's table is still there after a quiet
 * week.
 */
export const CENSUS_DAYS = 14;

/**
 * Rows kept per day. A rotation storm is bounded: a broken route that makes
 * every turn rotate writes 200 rows and then keeps the newest 200, instead of
 * growing until the disk fills. The file's ceiling is therefore
 * CENSUS_DAYS * CENSUS_ROWS_PER_DAY rows.
 */
export const CENSUS_ROWS_PER_DAY = 200;

/** Days the `ring_health` section counts back from today, today included. */
export const CENSUS_WINDOW_DAYS = 7;

/**
 * The classes a rotation can carry: exactly the failure classes the walk hands
 * the engage path (`handleMessageEnd` consults it for a WAF block, a shape
 * rejection, a capacity refusal and an exhausted ring, and for nothing else).
 *
 * `payload` and `transport` never rotate: a payload keeps its own recovery
 * (core's offload plus one in-place retry), and a transport failure means the
 * route never answered, so `buildPlan` returns null and the connectivity
 * watchdog owns it. `none` never rotates either. The list exists so a section
 * can print a zero for a class that did not happen this week (a `key` zero is
 * the answer to "did the credentials die"), not to filter the record: a stored
 * class outside this list still prints its own line.
 */
export const ROTATION_CLASSES: readonly string[] = [
  "shape",
  "capacity",
  "waf",
  "key",
];

/** One recorded rotation. Route ids only: no key, no hash, no model id. */
export interface RotationRow {
  /** The route the turn was on when it refused. */
  from: string;
  /** The route the walk engaged. */
  to: string;
  /** The walk's class for the refusal, as handed in. */
  class: string;
  /** The HTTP status the route answered with, when the walk had one. */
  status: number | null;
  /** Epoch ms. */
  at: number;
}

/** Rows per local day key (`YYYY-MM-DD`), oldest first. */
export type RotationDays = Record<string, RotationRow[]>;

/**
 * How the record was found. Kept apart because the two empty readings mean
 * different things to a reader: nothing has been recorded yet (a legitimate
 * zero), or the record cannot be reached at all (no state directory resolves,
 * or a file exists that cannot be read), which must not render as zeros.
 */
export type CensusState = "ok" | "absent" | "unavailable";

/**
 * What a reader gets. `days` is empty for both empty states; `state` is what
 * tells them apart, so a consumer can print a zero table for a fresh host and
 * `no record` for a file it could not read.
 */
export interface RotationCensus {
  state: CensusState;
  savedAt: number;
  days: RotationDays;
}

/** Where the record lives; both legs must be absolute or the write is refused. */
export interface RotationCensusOptions {
  /** Directory holding the record; defaults to the providers state directory. */
  stateDir?: string;
  /** The record's own path; wins over `stateDir` when both are given. */
  file?: string;
}

/** What the rotation path hands the recorder, one per rotation. */
export interface RotationInput {
  from: string;
  to: string;
  class: string;
  status: number | null;
  at: number;
}

/** What a caller may vary: the window and the clock it is measured from. */
export interface RotationSectionOptions {
  /** Days counted back from `now`, today included; defaults to a week. */
  days?: number;
  /** Epoch ms "today" is measured from; defaults to Date.now(). */
  now?: number;
}

/** Local wall-clock day (`YYYY-MM-DD`): "last night" is the owner's local day. */
export function dayKey(at: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
