/**
 * Timer persistence - the per-project JSONL timer store on disk.
 *
 * Owns the on-disk record shape (`PersistedTimer`) and the disk operations the
 * fire path and the schedule API call: append a timer, remove one, re-arm a
 * recurring one. The store path comes from the shared braid-paths config
 * (one store per project CWD); a persist failure is logged, never thrown.
 */

import { createLogger } from "../../../lib/core/logger.js";
import { readFileSync, existsSync, mkdirSync, appendFileSync } from "node:fs";
import { dirname } from "node:path";
import { getTimerFilePath } from "../../../lib/config/braid-paths.js";
import { writeTimerStore } from "./store-file.js";

const log = createLogger("timer");

type PersistedTimer = {
  id: string;
  sessionId: string;
  firesAt: number;
  reason: string;
  tag?: string;
  createdAt: number;
  wake: boolean;
  /** Recurrence interval in ms. Omitted = one-shot (legacy persisted format). */
  intervalMs?: number;
  /** Optional bound on a recurring timer's lifetime (total fires). */
  count?: number;
  /** Fires delivered so far (persisted so a bounded recurrence resumes mid-cadence). */
  fires?: number;
};

/** Get the timer file path for the current process CWD.
 *  Each project CWD has its own timer file for independent timer pools. */
function timerFilePath(): string {
  return getTimerFilePath(process.cwd());
}

function loadPendingTimers(): PersistedTimer[] {
  try {
    const file = timerFilePath();
    if (!existsSync(file)) return [];
    const raw = readFileSync(file, "utf-8").trim();
    if (!raw) return [];
    return raw.split("\n").map((line) => JSON.parse(line) as PersistedTimer);
  } catch {
    return [];
  }
}

function savePendingTimers(timers: PersistedTimer[]): void {
  try {
    writeTimerStore(
      timerFilePath(),
      timers.map((t) => JSON.stringify(t)),
    );
  } catch (err) {
    // Swallowing a persist failure silently drops every pending timer on
    // restart — surface it, but never break the timer fire path.
    log.warn(`timer persistence failed (timers lost on restart): ${err}`);
  }
}

export function persistTimerToDisk(timer: PersistedTimer): void {
  try {
    const file = timerFilePath();
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify(timer) + "\n", "utf-8");
  } catch (err) {
    // Silent loss here means the timer never fires after restart.
    log.warn(`timer append failed (timer lost on restart): ${err}`);
  }
}

export function removeTimerFromDisk(id: string): void {
  removeTimersFromDisk([id]);
}

/**
 * Remove every named record from the store in one read-modify-write. Used by
 * the cancel paths, which drop a whole tag or a whole session at once: a
 * record left behind by a cancel is a timer that comes back on the next
 * reload, and the store is keyed by id across sessions, so a cancel has to
 * reach the file and not only the in-memory map.
 */
export function removeTimersFromDisk(ids: string[]): void {
  if (ids.length === 0) return;
  const doomed = new Set(ids);
  const timers = loadPendingTimers().filter((t) => !doomed.has(t.id));
  savePendingTimers(timers);
}

/**
 * Persist a recurring timer's re-arm: read-modify-write that replaces the
 * line with the matching id (new firesAt / intervalMs) or appends it if
 * missing. Never called for one-shot timers — those use removeTimerFromDisk.
 */
export function rearmTimerOnDisk(timer: PersistedTimer): void {
  const timers = loadPendingTimers().filter((t) => t.id !== timer.id);
  timers.push(timer);
  savePendingTimers(timers);
}
