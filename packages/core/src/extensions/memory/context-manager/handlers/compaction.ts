// Compaction entry point. The implementation lives in the sibling
// compaction-* modules (state, intercept, owner-input, span, archive,
// boundary, before-compact stages, range, guards, recovery, parking, outcome,
// failed); this file re-exports every name the extension and its tests import.
//
// pi-core 0.85.1 has no `compaction_end` extension event - the cycle's outcome
// stages are wired to the events pi-core actually fires.

export { registerBeforeCompactHandler } from "./compaction-before-compact.js";
export { registerSessionCompactHandler } from "./compaction-parking.js";
export { registerSessionCompactOutcomeHandler } from "./compaction-outcome.js";
export { registerSessionCompactFailedHandler } from "./compaction-failed.js";
export {
  OWNER_INPUT_SEAT_SOURCE,
  tryRestoreAppendMessage,
  clearInterceptState,
} from "./compaction-intercept.js";
export {
  ownerTextSupersedes,
  flushPendingOwnerInputs,
  clearOwnerInputSeats,
} from "./compaction-owner-input.js";
export { clampedBoundary } from "./compaction-boundary.js";
