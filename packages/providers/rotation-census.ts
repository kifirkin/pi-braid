/**
 * rotation-census.ts: a durable, bounded count of the route rotations this
 * host performed, grouped by day, by failure class and by route pair.
 *
 * Every rotation the engine performs produces one whisper, and that whisper
 * lives in a session transcript and dies with it. So the question "these
 * sessions moved from one route to another, why" was answerable only by
 * grepping thousands of session files. This module keeps the fact the whisper
 * already carries (from route, to route, class, status, time) in one small
 * file beside the other two provider state files, so the answer exists
 * tomorrow.
 *
 * Three properties hold by construction:
 *
 *   - The class is handed in. This module has no message text, no classifier
 *     and no provider table: a second reading of the same failure is how two
 *     answers to one question start existing. Whatever the walk decided is
 *     what gets counted, even when a later build would decide differently.
 *   - The record is bounded. At most CENSUS_DAYS day buckets and at most
 *     CENSUS_ROWS_PER_DAY rows in one bucket, the oldest dropped first, so the
 *     file cannot grow with history.
 *   - The write never throws. A full disk, a read-only directory or a state
 *     directory that cannot be resolved loses one diagnostic row, never the
 *     turn that rotated. The same shape the poller heartbeat took after a full
 *     disk turned into a dead process.
 *
 * The file is not guarded by a lock, unlike route-state.ts: a lock on the LLM
 * path costs a bounded stall (route-state waits up to 2 s) and this record is a
 * counter, not routing state. Two processes rotating inside the same
 * read-write window can therefore drop one row; the census is diagnostic, and
 * that loss is the price of never delaying a turn.
 *
 * The implementation lives in the sibling `rotation-census-*.ts` modules
 * (`rotation-census-types.ts` the constants, record shapes and the shared day
 * key, `rotation-census-store.ts` the path resolution, tolerant read, bounded
 * append and atomic write, `rotation-census-render.ts` the `ring_health`
 * section text); this file is the entry point re-exporting the module's public
 * surface.
 *
 * @module
 */

export type {
  CensusState,
  RotationCensus,
  RotationCensusOptions,
  RotationDays,
  RotationInput,
  RotationRow,
  RotationSectionOptions,
} from "./rotation-census-types";

export {
  CENSUS_DAYS,
  CENSUS_ROWS_PER_DAY,
  CENSUS_WINDOW_DAYS,
  ROTATION_CLASSES,
} from "./rotation-census-types";

export { recordRotation, readRotationCensus } from "./rotation-census-store";

export { formatRotationSection } from "./rotation-census-render";
