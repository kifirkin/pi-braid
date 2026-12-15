/**
 * Key-ring factory: per-ring closure state (entries, persistence cursor,
 * served-key pin, exhaustion throttlers) and the selection, exhaustion and
 * success operations over it.
 */

import { providerLog, createThrottledLogger } from "../log";
import type { KeyRing, KeyRingConfig, RingState } from "./types";
import { countUsable, hashKey, initEntries, loadPersistedState } from "./state";
import {
  flushCooldownExpiry,
  mergeFromDiskIfNewer,
  withLockedMutation,
} from "./sync";
import type { RingSync } from "./sync";
import {
  canServeNow,
  getStatus,
  health,
  healthSuffix,
  isFullyExhausted,
} from "./status";

export function createKeyRing(config: KeyRingConfig): KeyRing {
  const maxKeys = config.maxKeys ?? 10;
  const initialBackoffMs = config.initialBackoffMs ?? 10_000;
  const maxBackoffMs = config.maxBackoffMs ?? 300_000;
  const prefix = config.prefix;

  const state: RingState = initEntries(prefix, maxKeys);

  if (
    typeof config.warnBelowKeyCount === "number" &&
    state.entries.length < config.warnBelowKeyCount
  ) {
    providerLog(
      "warn",
      "providers/key-ring",
      `[key-ring:${prefix}] Only ${state.entries.length} key(s) configured — add ` +
        `${prefix}_P0..P${Math.max(0, config.warnBelowKeyCount - 1)} ` +
        `(${config.warnBelowKeyCount}+ keys) so the ring survives a daily-quota window.`,
    );
  }

  // One throttler per warn source so a 403 flood surfaces the FIRST line loud
  // and then goes quiet, and the human-readable all-exhausted warn
  // is never drowned out by the per-key line it was just preceded by.
  const exhaustWarnWindowMs = config.exhaustWarnWindowMs ?? 5 * 60 * 1000;
  const now = config.now ?? Date.now;
  const perKeyExhaustLog = createThrottledLogger(exhaustWarnWindowMs, now);
  const allExhaustLog = createThrottledLogger(exhaustWarnWindowMs, now);

  // Persistence
  // Load known-dead keys from disk so restarts skip them. Key identity is a
  // hash, never the raw value.
  // `sync.lastSyncedAt` (the youngest on-disk snapshot this process has seen:
  // `savedAt`, wall clock) drives the cross-process merge decision;
  // `sync.lastSyncedRev` (monotonic, per-write CAS counter) is the
  // compare-and-swap version that turns a lost update into a bounded retry.
  // Between them a stale worker cannot clobber another worker's
  // exhaustion/recovery (the key-ring race).
  const loaded = config.stateFile
    ? loadPersistedState(state, prefix, config.stateFile)
    : null;
  const sync: RingSync = {
    stateFile: loaded?.stateFile ?? null,
    state,
    prefix,
    lastSyncedAt: loaded?.lastSyncedAt ?? 0,
    lastSyncedRev: loaded?.lastSyncedRev ?? 0,
  };
  // The key THIS process's last getActiveKey() served, when (`now()`), and the
  // state revision that serve was based on, used to pin exhaust/success onto
  // the exact served entry and to refuse clearing a key a peer exhausted after
  // we started serving it.
  let lastServed: { idx: number; at: number; rev: number } | null = null;

  /** Compute exponential backoff for a given retry count. */
  function backoffMs(retryCount: number): number {
    const delay = initialBackoffMs * Math.pow(2, retryCount);
    return Math.min(delay, maxBackoffMs);
  }

  function getActiveKey(): string | null {
    const { entries } = state;
    if (entries.length === 0) return null;

    // Capture the rotation baseline BEFORE folding in newer on-disk state so
    // the rotation INFO still shows the real "was index" for a selection that
    // moved across a peer's persisted rotation.
    const prevActiveIndex = state.activeIndex;
    // Fold in any NEWER on-disk per-key cooldown another process persisted, so
    // this process never serves a key a peer just exhausted (cross-process
    // convergence, point 3 in the module doc). Read roll only — atomic reads
    // never race the lock-held writers, so this hot path takes no lock.
    mergeFromDiskIfNewer(sync);

    const n = entries.length;
    const unExhaustedHashes = new Set<string>();
    for (let i = 0; i < n; i++) {
      const idx = (state.activeIndex + i) % n;
      const entry = entries[idx];

      if (!entry.exhausted) {
        state.activeIndex = idx;
        lastServed = { idx, at: now(), rev: sync.lastSyncedRev };
        // Surface rotation (key switched) at info — only when the active key
        // actually changed, so a steady single-key ring stays quiet.
        if (idx !== prevActiveIndex) {
          providerLog(
            "info",
            "providers/key-ring",
            `[key-ring:${prefix}] Rotating to key index ${idx} (was ${prevActiveIndex}).` +
              (config.healthInRotationInfo ? healthSuffix(state) : ""),
          );
        }
        flushCooldownExpiry(sync, unExhaustedHashes);
        return entry.key;
      }

      const elapsed = now() - entry.exhaustedAt;
      if (elapsed >= backoffMs(entry.retryCount)) {
        // Un-exhaust and reuse (capture the backoff BEFORE resetting the
        // retry count so the info line reports the real elapsed window).
        const reenabledBackoffMs = backoffMs(entry.retryCount);
        entry.exhausted = false;
        entry.exhaustedAt = 0;
        entry.retryCount = 0;
        entry.exhaustedByPid = undefined;
        state.activeIndex = idx;
        lastServed = { idx, at: now(), rev: sync.lastSyncedRev };
        unExhaustedHashes.add(hashKey(entry.key));
        providerLog(
          "info",
          "providers/key-ring",
          `[key-ring:${prefix}] Key index ${idx} retry backoff elapsed (${reenabledBackoffMs}ms) — re-enabling` +
            (idx !== prevActiveIndex
              ? `, rotating from index ${prevActiveIndex}`
              : "") +
            "." +
            (config.healthInRotationInfo ? healthSuffix(state) : ""),
        );
        flushCooldownExpiry(sync, unExhaustedHashes);
        return entry.key;
      }
    }

    flushCooldownExpiry(sync, unExhaustedHashes);
    return null; // all entries exhausted and none past backoff
  }

  function exhaustActiveKey(): boolean {
    const { entries } = state;
    if (entries.length === 0) return false;

    // Pin the key THIS process is acting on — the one getActiveKey() just
    // served — BEFORE the lock + merge, so the merge's activeIndex advance can
    // never re-target this exhaustion onto a different key (point 4).
    const targetIdx = state.activeIndex;
    const targetEntry = entries[targetIdx];
    if (!targetEntry) return true;
    const targetHash = hashKey(targetEntry.key);

    let usable = 0;
    let retryCount = 0;
    withLockedMutation(
      sync,
      () => {
        const entry = entries[targetIdx];
        entry.exhausted = true;
        entry.exhaustedAt = now();
        entry.exhaustedByPid = process.pid;
        entry.retryCount += 1;
        retryCount = entry.retryCount;
        usable = countUsable(entries);
        return true;
      },
      // Exclude the served key from the merge: our exhaustion of it is the
      // newest fact; the merge must not re-apply an older cooldown onto it.
      new Set([targetHash]),
    );

    // Throttled: a 403 flood exhausts the same key once per turn — the
    // first line is loud, repeats are silent, re-loud once per window.
    // Logged OUTSIDE the lock (notify-sink calls are sync) to keep the
    // state-lock critical section sub-millisecond.
    perKeyExhaustLog.occurrence(
      "warn",
      "providers/key-ring",
      `[key-ring:${prefix}] Key index ${targetIdx} exhausted ` +
        `(retry ${retryCount}, backoff ${backoffMs(retryCount)}ms, ` +
        `${usable}/${entries.length} usable)`,
    );

    if (usable === 0) {
      // Loud, human-readable, throttled once per window. The
      // exhaustionNotice (per-provider) makes it actionable for the owner.
      allExhaustLog.occurrence(
        "warn",
        "providers/key-ring",
        `[key-ring:${prefix}] ALL KEYS EXHAUSTED (0/${entries.length} usable). ` +
          `Next retry in ${backoffMs(Math.max(...entries.map((e) => e.retryCount)))}ms. ` +
          `Add keys via ${prefix}_P0..P${entries.length - 1} env vars or top up existing keys.` +
          (config.exhaustionNotice ? ` ${config.exhaustionNotice}` : ""),
      );
      return false;
    }
    return true;
  }

  function markSuccess(): void {
    const { entries } = state;
    if (entries.length === 0) return;

    // Same pin-before-merge pattern as exhaustActiveKey: clear the key THIS
    // process actually served, not whatever index the on-disk merge happens
    // to land on.
    const targetIdx = state.activeIndex;
    const targetEntry = entries[targetIdx];
    if (!targetEntry) return;
    const served =
      lastServed && lastServed.idx === targetIdx ? lastServed : null;

    let cleared = false;
    let wasExhausted = false;
    withLockedMutation(sync, () => {
      const entry = entries[targetIdx];
      // Concurrent-exhaustion guard: if a DIFFERENT process marked this key
      // exhausted in a snapshot NEWER than the one this process's serve was
      // based on, or stamped that exhaustion after we started serving
      // (exhaustedAt > servedAt), that 403 is the newer signal for this key —
      // a stale success must not resurrect it (the reported "entry 0 usable
      // again" clobber). The revision comparison is the causal one:
      // exhaustedAt is stamped when the exhaustion is DECIDED, while the
      // snapshot carrying it lands LATER inside withLockedMutation, so a
      // peer's snapshot can be strictly newer than ours while carrying an
      // OLDER exhaustedAt and the wall clock alone misses. The wall-clock term
      // stays for snapshots written without a rev counter. A same-process
      // self-exhaust followed by a later success (e.g. direct-call feed-back
      // healing its own ring) still heals. Only applies when this process
      // actually served the target (served !== null); direct test-driven
      // markSuccess keeps pre-fix semantics.
      if (
        entry.exhausted &&
        entry.exhaustedByPid !== undefined &&
        entry.exhaustedByPid !== process.pid &&
        served !== null &&
        (sync.lastSyncedRev > served.rev || entry.exhaustedAt > served.at)
      ) {
        cleared = false;
        wasExhausted = false;
        return false; // unchanged -> no write
      }
      wasExhausted = entry.exhausted || entry.retryCount > 0;
      cleared = wasExhausted;
      if (wasExhausted) {
        entry.exhausted = false;
        entry.exhaustedAt = 0;
        entry.retryCount = 0;
        entry.exhaustedByPid = undefined;
      }
      // Write only when a key was actually un-exhausted: a healthy successful
      // turn does not bump the state-file rev.
      return wasExhausted;
    });

    if (cleared && wasExhausted) {
      // Surface recovery at info and reset the exhaustion throttlers so the
      // NEXT burst starts loud again (mirrors the telegram 16d reset).
      providerLog(
        "info",
        "providers/key-ring",
        `[key-ring:${prefix}] Key index ${targetIdx} succeeded — backoff cleared.`,
      );
      perKeyExhaustLog.reset();
      allExhaustLog.reset();
    }
  }

  return {
    getActiveKey,
    exhaustActiveKey,
    markSuccess,
    isFullyExhausted: () => isFullyExhausted(state),
    canServeNow: () => canServeNow(state, now, backoffMs),
    getStatus: () => getStatus(state, now, backoffMs),
    health: () => health(state),
    get size() {
      return state.entries.length;
    },
  };
}
