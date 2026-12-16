/**
 * Fleet store and deferral facts shared by the supervisor parts and the
 * commands: the node-state vocabulary, the undeliverable predicate, the
 * SQLite busy-error test, the synchronous pause a drain retry takes, the
 * deferred-fact file and its reader, and the JSON meta reader.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

export const NODE_STATES = ["settled", "waiting_on_child", "waiting_on_human", "failed", "done"];

/**
 * Where a maintenance fact goes when the store will not take the write: beside
 * the journal, because a fact about a wedged store is the one fact the store
 * cannot hold. `status` reads it, and the first pass that gets through copies it
 * into the journal and removes it.
 */
export const DEFERRED_FILE = "store-deferred.json";

/**
 * Why no future turn can carry a message for this node, or null.
 *
 * `done` and `failed`-at-its-attempt-bound are the two states the scheduler
 * skips for good, so a message queued for one of them is not early, it is
 * undeliverable. Every other state can still be driven - an open ask gets an
 * answer, a turn in flight ends - so a message queued there is only waiting.
 *
 * `maxAttempts` is the caller's policy, and a caller that does not have one
 * passes null and learns only the `done` half: the command line cannot see the
 * bound a supervisor is running with.
 */
export function undeliverableReason(node, maxAttempts = null) {
  if (node.state === "done") return "the node is done";
  if (maxAttempts != null && node.state === "failed" && node.attempts >= maxAttempts) {
    return `the node failed after ${node.attempts} attempts`;
  }
  return null;
}

export const DEFAULT_ANSWER = "No decision arrived before the deadline. Continue with the charter's stated default.";

/**
 * Is this error SQLite saying "another process holds the write lock"?
 *
 * The primary result codes are what decide: 5 is SQLITE_BUSY, 6 is
 * SQLITE_LOCKED, and 517 is SQLITE_BUSY_SNAPSHOT, which node:sqlite can report
 * as an extended code. The message is the fallback for a driver that hands over
 * a bare Error, and it matches SQLite's own strings rather than the word
 * "locked" on its own, so a schema complaint cannot be mistaken for contention.
 */
export function isBusyError(error) {
  const code = Number(error?.errcode);
  if (code === 5 || code === 6 || code === 517) return true;
  return /database is locked|database table is locked|SQLITE_BUSY/i.test(String(error?.message ?? ""));
}

/**
 * Block the current thread for `ms`. The drain is synchronous on purpose: its
 * claim and its queue are one transaction, and a promise there would mean the
 * transaction spans an await, which is the shape that lets a second writer in
 * between the two halves. So the pause between two attempts blocks.
 */
export function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** A JSON meta value, or null when the key is absent or unreadable. */
export function jsonMeta(meta, key) {
  if (!meta[key]) return null;
  try {
    return JSON.parse(meta[key]);
  } catch {
    return null;
  }
}

/**
 * The deferral a wedged or dead supervisor left beside the store, or null.
 *
 * Exported because `status` reads it too: when the store cannot be opened at all,
 * this is the one fact about why the fleet is idle that is still readable.
 */
export function deferralFromDisk(root) {
  try {
    return JSON.parse(readFileSync(join(root, DEFERRED_FILE), "utf8"));
  } catch {
    return null;
  }
}
