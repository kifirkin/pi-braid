/**
 * Cross-session route state.
 *
 * The key ring already remembers which keys are dead; this store remembers
 * what a ROUTE was last observed to be — its most recent probe, its last
 * recorded death, its fail-back target and the model ids it has warmed. A
 * fresh session therefore does not have to re-learn any of it.
 *
 * Placement: this module is pure mechanism. It stores one opaque record per
 * provider id and never interprets it — no provider id, no death-class
 * vocabulary and no probe-state vocabulary appears here. The words "ok",
 * "degraded" and "unavailable" live in the probe layer; the death classes live
 * with the rotation code that classifies errors. This store writes them down
 * and reads them back. A death record carries the caller's class name plus
 * whichever identity the caller knows — a key hash, a model id, an HTTP status
 * — and which of those is meaningful is the caller's business, not this
 * store's.
 *
 * Secret discipline: key identity is a HASH supplied by the caller (the same
 * convention as the key ring's persisted state). This module never receives a
 * key value, so it cannot persist one.
 *
 * Durability discipline: the file is shared by every pi process on the host,
 * so mutations copy the key ring's protocol verbatim — an exclusive `.lock`
 * beside the file serializes read-merge-write across processes (stale locks
 * stolen after a TTL), a monotonic `rev` is the compare-and-swap version, and
 * the write is a same-directory temp file renamed over the target. There is no
 * second locking mechanism.
 *
 * Read discipline: reads never throw. An absent file is the normal empty state
 * and stays silent; a corrupt or partial file yields the empty state plus ONE
 * throttled diagnostic, because that is a fault rather than a fresh install.
 *
 * The implementation lives in the sibling `route-state-*.ts` modules
 * (`route-state-types.ts` the persisted record shapes and document version,
 * `route-state-normalize.ts` tolerant document normalization and the shared
 * string helpers, `route-state-store.ts` the in-memory document, lock, CAS
 * write and mutation protocol); this file is the entry point re-exporting the
 * module's public surface.
 *
 * @module
 */

export type {
  RouteDeathRecord,
  RouteFailbackRecord,
  RouteProbeRecord,
  RouteState,
  RouteStateEntry,
} from "./route-state-types";

export {
  clearFailback,
  readRouteState,
  recordDeath,
  recordFailback,
  recordProbe,
  setWarmModels,
} from "./route-state-store";
