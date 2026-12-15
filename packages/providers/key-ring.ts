/**
 * Generalized API key ring with exponential backoff.
 *
 * Supports multi-key rotation via P0..P9 env vars with fallback to a single
 * key, exponential per-key backoff (10s initial, 5min max), and deduplication
 * by value.
 *
 * Optional stateFile persistence: exhausted-key state (identified by hash,
 * never the raw value) survives restarts in ~/.pi/agent/.key-ring-state-*.json
 * so known-dead keys are skipped on startup.
 *
 * User-facing diagnostics route through providerLog
 * (native notify sink, never console.*): rotation events surface at info,
 * per-key exhaustion throttled at warn, and a loud ALL-KEYS-EXHAUSTED warn
 * (with the account's exhaustionNotice) fires at most once per window so a
 * 403 flood cannot spam the TUI.
 *
 * Cross-process safety (the keyring race):
 * The state file is SHARED by every pi process (orchestrator + parallel
 * workers resolve the same $prefix ring). A naive read-modify-write is
 * last-writer-wins across processes: one worker's exhaust/success can clobber
 * another's, leaving the file with a key marked usable that a peer just proved
 * dead. Four mechanisms close it:
 *
 *   1. State-lock (per state file): an exclusive `<file>.lock` (O_EXCL create,
 *      pid + acquiredAt payload) serializes every read-merge-write mutation
 *      ACROSS processes on the same host. Stale locks (holder crashed) are
 *      stolen after a TTL; acquisition timeouts warn loudly and proceed
 *      WITHOUT the lock, where CAS (2) still guards the write.
 *   2. CAS on a monotonic `rev` field (not just the wall-clock savedAt): each
 *      write increments `rev` and re-reads the on-disk rev immediately before
 *      the atomic temp-file+rename, aborting with a conflict if it advanced.
 *      A lost update becomes a bounded retry instead of a silent clobber.
 *   3. Persisted per-key cooldown applied on selection: getActiveKey merges
 *      any NEWER on-disk snapshot before serving, so a key a peer just
 *      exhausted is never served by this process — parallel processes converge
 *      on the same "dead until cooldown" set instead of each believing its
 *      own stale snapshot.
 *   4. Served-key pinning: exhaustActiveKey/markSuccess pin the exact key
 *      THIS process's getActiveKey served (captured before the lock/merge),
 *      and markSuccess refuses to clear a key whose exhaustion landed in a
 *      snapshot NEWER than the one this process's serve was based on (the
 *      monotonic `rev`), or was stamped after we started serving - a
 *      concurrent 403 signal wins over a concurrent success, so recovery
 *      cannot resurrect a dead key.
 *
 * The implementation lives in the sibling `key-ring/*.ts` modules (`types.ts`
 * the public and persisted types, `state.ts` state-file persistence, the
 * cross-process lock and entry initialization, `status.ts` the read-only
 * views, `ring.ts` the factory); this file is the entry point re-exporting
 * the module's public surface.
 *
 * @module
 */

export type { KeyRingConfig, RingHealth, KeyRing } from "./key-ring/types";
export { createKeyRing } from "./key-ring/ring";
