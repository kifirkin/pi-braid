/**
 * Injection Tracker state - the single owner of every piece of module-level
 * state behind the injection tracker: the durable-write seam, per-session
 * injection buckets, the active session pointer, the re-entry depth guard,
 * the cross-call reprime cooldown, and the unresolved-advisory registry.
 *
 * Sibling modules (`injection-tracker-send.ts`, `injection-tracker-track.ts`,
 * and the `injection-tracker.ts` entry) read and mutate this state only
 * through the functions exported here.
 */

export interface Injection {
  id: string;
  type: "enforcement" | "memory" | "retry" | "heartbeat" | "context" | "sop-suggestion" | "other";
  source: string;
  content: string;
  timestamp: number;
  display: boolean;
  steer: boolean;
  turn: number;
}

interface InjectionBucket {
  injections: Injection[];
  maxInjections: number;
}

/**
 * Custom entry type for durable injection records. Stable: reconstruction
 * scans branch entries by this key, so renaming it orphans older sessions.
 */
export const INJECTION_ENTRY_TYPE = "braid_injection";

/** Per-bucket cap; also applied when rebuilding a bucket from branch entries. */
export const MAX_INJECTIONS = 200;

/**
 * Display cap for a tracked body. The log is a bounded render, not a store of
 * record: callers whose entry IS the record (the context-manager owner-input
 * seat) pass `fullContent` to keep the body verbatim.
 */
export const MAX_INJECTION_CONTENT = 500;

/**
 * Structural appendEntry seam: the documented durable write path
 * (pi.appendEntry -> sessionManager.appendCustomEntry). Same shape as
 * compaction-trace's EntryAppender, so tests can double it without a full
 * extension API.
 */
export interface InjectionEntryAppender {
  appendEntry<T = unknown>(customType: string, data?: T): void;
}

// The appender is captured from the extension API at registration time
// because trackInjection runs on deep send paths with no `pi` in scope.
// Best-effort: an unset or throwing seam degrades to the in-memory bucket,
// which is exactly the pre-durable behavior. Module-level let, documented
// exception (seam slot) in lib/state/AGENTS.md.
let _entryAppender: InjectionEntryAppender | undefined;

export function setInjectionEntryAppender(appender: InjectionEntryAppender | undefined): void {
  _entryAppender = appender;
}

export function getInjectionEntryAppender(): InjectionEntryAppender | undefined {
  return _entryAppender;
}

// _buckets: keyed by sessionId, so it IS effectively session-scoped despite
//   living at module level. Cleared on SESSION_SHUTDOWN (see registerInjectionTracker).
// _activeSessionId: pointer to the most recent sessionId; fallback for callers
//   that lose ctx (e.g. after compaction).
// _sendDepth: process-global re-entry counter for sendTrackedMessage.
const _buckets = new Map<string, InjectionBucket>();

let _activeSessionId: string | undefined;

// Same-body cross-call de-bloat. turn-dedup.ts only caps whispers WITHIN a
// single turn (per-turn window closes on each `input`), so a body that
// legitimately re-fires after its per-turn window — turn after turn, each a
// fresh token load — was never deduped. The benchmark measured 41% of
// 7,690 whisper deliveries (3,129) as exact-repeat bodies re-injected within
// the same session. This layer suppresses a normalised-exact-repeat body
// re-delivered inside REPRIME_COOLDOWN_MS, scoped per-session like _buckets
// and cleared on SESSION_SHUTDOWN.
//
// REPRIME_COOLDOWN_MS: a signal that still matters 20+ minutes later
// re-fires after the window elapses; the rapid turn-after-turn re-prime spam
// (the measured waste) is cut.
export const REPRIME_COOLDOWN_MS = 20 * 60 * 1000; // 20 minutes

interface ReprimeBucket {
  /** normalized body key -> lastEmittedAt (ms epoch), per session. */
  lastEmitted: Map<string, number>;
}

// _reprime: keyed by sessionId (same convention as _buckets). Cleared via
// the SESSION_SHUTDOWN handler in registerInjectionTracker so a body can fire
// fresh in the next session (no cross-session cooldown bleed).
// The per-session lastEmitted map grows one entry per DISTINCT whisper body
// for the whole session; only entries inside the cooldown window can ever
// matter, so expired entries are pruned on every emit and a hard cap bounds
// pathological body diversity. See REPRIME_MAX_ENTRIES below.
const _reprime = new Map<string, ReprimeBucket>();

/**
 * Unresolved-advisory registry: one entry per advisory message that has been
 * handed to pi but whose append event has not been observed yet.
 *
 * WHY: an advisory emitted while an earlier one of the same kind is still
 * in flight stacks behind it (pi's follow-up lane drains one message per
 * run stop), so the newer notice arrives after the work it asks for. The
 * emitter checks `hasUnresolvedAdvisory()` before emitting and skips the
 * emission while one is in flight; the entry retires when the delivered
 * message is appended, which pi reports as `message_start` + `message_end`
 * carrying the message's `details` (the same object this module tagged with
 * `BRAID_ID`).
 *
 * Process-global, not per-session: ids are unique per process and the
 * shutdown handler clears the map at the session boundary, so a new session
 * never inherits an in-flight flag from the previous one. The TTL is the
 * safety valve for a lost event (a suppressed send, a crash between
 * emission and append): a stale entry must not wedge the emitter forever.
 */
export interface UnresolvedAdvisory {
  id: string;
  advisory: string;
  emittedAt: number;
}

/**
 * TTL for an unresolved advisory. Sized above any observed emission->append
 * window (park flushes at the same turn_end; the follow-up tail ran to
 * hours) so a live delivery is never cut off, and short enough that a lost
 * event cannot wedge the emitter for the session.
 */
export const UNRESOLVED_ADVISORY_TTL_MS = 30 * 60 * 1000; // 30 minutes

const _unresolvedAdvisories = new Map<string, UnresolvedAdvisory>();

// Test-only clock override so fixtures can prove the TTL opens the gate
// without waiting REAL minutes. null restores Date.now(). Same pattern as
// the reprime clock above.
let _advisoryNowOverride: number | null = null;

export function advisoryNow(): number {
  return _advisoryNowOverride ?? Date.now();
}

/** Drop entries whose TTL expired; a lost event must not wedge the emitter. */
function pruneUnresolvedAdvisories(now: number = advisoryNow()): void {
  for (const [id, entry] of _unresolvedAdvisories) {
    if (now - entry.emittedAt >= UNRESOLVED_ADVISORY_TTL_MS) _unresolvedAdvisories.delete(id);
  }
}

/**
 * Record an advisory as in flight. Called by the send funnel only after every
 * suppression path has passed, so a suppressed message never registers.
 */
export function registerUnresolvedAdvisory(entry: UnresolvedAdvisory): void {
  pruneUnresolvedAdvisories();
  _unresolvedAdvisories.set(entry.id, entry);
}

/**
 * Retire an in-flight advisory by id. Called from the `message_start` /
 * `message_end` handlers with the id the delivered message carries in its
 * details; unknown ids (regular messages, other producers) are a no-op.
 */
export function resolveUnresolvedAdvisory(id: string): void {
  _unresolvedAdvisories.delete(id);
}

/**
 * True while an advisory of this kind is in flight (and its TTL has not
 * expired). Emitters use this to refuse stacking a second notice behind one
 * that has not landed yet.
 */
export function hasUnresolvedAdvisory(advisory: string): boolean {
  pruneUnresolvedAdvisories();
  for (const entry of _unresolvedAdvisories.values()) {
    if (entry.advisory === advisory) return true;
  }
  return false;
}

/**
 * Drop every in-flight advisory. Session boundary + test reset: the next
 * session must not inherit the previous one's unresolved flags.
 */
export function clearUnresolvedAdvisories(): void {
  _unresolvedAdvisories.clear();
}

/**
 * Test hook: pin the clock used by advisory TTL pruning so fixtures can
 * prove the window opens without waiting real minutes. Pass null to restore
 * Date.now().
 */
export function _setAdvisoryClockForTests(nowMs: number | null): void {
  _advisoryNowOverride = nowMs;
}

/** Hard cap on distinct tracked bodies per session (oldest evicted). */
const REPRIME_MAX_ENTRIES = 300;

// Test-only clock override so fixtures can prove the cooldown window closes
// without waiting REAL minutes. null restores Date.now().
let _nowOverride: number | null = null;

function reprimeNow(): number {
  return _nowOverride ?? Date.now();
}

function getReprimeBucket(): ReprimeBucket {
  const key = _activeSessionId ?? "default";
  let bucket = _reprime.get(key);
  if (!bucket) {
    bucket = { lastEmitted: new Map() };
    _reprime.set(key, bucket);
  }
  return bucket;
}

// Prevents unbounded recursion when pi.sendMessage(steer) triggers synchronous
// event chains (e.g., before_agent_start -> sendCompactNudge -> sendTrackedMessage
// -> pi.sendMessage -> before_agent_start ...).
// Incremented before pi.sendMessage, decremented after. If depth >= MAX_REENTRY_DEPTH,
// the message is dispatched via setTimeout(0) to break the synchronous chain.
//
// IMPORTANT: setTimeout(0) is used instead of queueMicrotask because microtasks
// run in the same event loop turn — the call stack does NOT unwind between
// microtasks. If each deferred microtask triggers another synchronous chain
// (before_agent_start → 25+ hooks → sendTrackedMessage → pi.sendMessage →
// _runAgentPrompt → ...), the stack still overflows. setTimeout(0) creates a
// real macrotask boundary: the stack fully unwinds before the deferred send.
let _sendDepth = 0;
// MAX_REENTRY_DEPTH = 1: The first sendTrackedMessage call goes through
// synchronously (depth 0 → 1). Any re-entrant send (depth >= 1) is deferred
// via setTimeout(0), breaking the synchronous chain at the macrotask boundary.
//
// Failure mode bounded here: the post-compaction stack overflow. After
// compaction the agent wakes up and calls tools (e.g., scratchpad); the
// tool_call/
// tool_execution_end events fire synchronously, and a handler that sends
// a triggerTurn:true whisper creates a recursive _runAgentPrompt call.
// With MAX_REENTRY_DEPTH=1, the first whisper goes through, but any
// re-entrant whisper triggered by the synchronous before_agent_start hooks
// is deferred to a new macrotask — the stack unwinds first.
export const MAX_REENTRY_DEPTH = 1;

export function getSendDepth(): number {
  return _sendDepth;
}

export function enterSend(): void {
  _sendDepth++;
}

export function exitSend(): void {
  _sendDepth--;
}

/**
 * Set the active session ID. Call on session_start to scope injections.
 */
export function setActiveSessionId(id: string | undefined): void {
  _activeSessionId = id;
}

export function getActiveSessionId(): string | undefined {
  return _activeSessionId;
}

function getBucket(): InjectionBucket {
  const key = _activeSessionId ?? "default";
  if (!_buckets.has(key)) {
    _buckets.set(key, { injections: [], maxInjections: MAX_INJECTIONS });
  }
  return _buckets.get(key)!;
}

function trimBucket(bucket: InjectionBucket): void {
  if (bucket.injections.length > bucket.maxInjections) {
    bucket.injections = bucket.injections.slice(-bucket.maxInjections);
  }
}

/**
 * Append one tracked injection to its bucket. An explicit sessionId that
 * differs from the active one switches the bucket temporarily so the caller's
 * active session stays untouched.
 */
export function appendInjectionToBucket(injection: Injection, sessionId?: string): void {
  if (sessionId && sessionId !== _activeSessionId) {
    const prev = _activeSessionId;
    _activeSessionId = sessionId;
    try {
      const altBucket = getBucket();
      altBucket.injections.push(injection);
      trimBucket(altBucket);
    } finally {
      _activeSessionId = prev;
    }
  } else {
    const bucket = getBucket();
    bucket.injections.push(injection);
    trimBucket(bucket);
  }
}

/** Replace the active session's bucket with a branch reconstruction. */
export function replaceActiveBucketInjections(injections: Injection[]): void {
  const key = _activeSessionId ?? "default";
  _buckets.set(key, {
    injections,
    maxInjections: MAX_INJECTIONS,
  });
}

/**
 * Stable body key for reprime suppression.
 *
 * Mirrors the MARS advice-normalization lesson: collapse
 * whitespace AND standalone digit runs so a persisting pattern whose counters
 * keep ticking ("bash used 25/30 tool-turns, 83%" → "bash used #/#
 * tool-turns, #%") still compares equal and stays suppressed. A different
 * tool name, source, or wording produces a different key and re-fires.
 *
 * Boundary-aware (not unconditional) digit collapse: only STANDALONE numeric
 * tokens are noise. Digits embedded in an identifier or unit are SIGNAL and
 * must stay distinct so two genuinely-different whispers don't collide —
 * advisory timer bodies "[timer] 30s elapsed" vs "[timer] 60s elapsed" both
 * normalize to "[timer] #s elapsed" under unconditional collapse and the 2nd
 * would be wrongly held for 20 min. (Fixes a correctness gap found later —
 * see the digit-collapse tests.)
 *
 * Exported because it is the single definition of "the same body" for the
 * enforcement layer: the reprime cooldown below and the adherence meter's
 * rule-signal identity (`lib/enforcement/adherence-meter.ts`) must agree on
 * it, or the meter's "repeats" would drift from the suppression events it
 * counts.
 */
export function reprimeBodyKey(body: string): string {
  return (
    body
      .trim()
      .replace(/\s+/g, " ")
      // Collapse STANDALONE numeric tokens (counts, ratios, percentages):
      // a digit run not adjacent to a word char is a drifting counter, so
      // collapse it; one attached to a word/unit/identifier (30s, v1, ref-2)
      // is meaningful and preserved.
      .replace(/(?<![\w-])\d+(?:\.\d+)?(?!\w)/g, "#")
  );
}

/**
 * True when the same normalized body was last emitted within the reprime
 * cooldown window in this session. First occurrence (no entry) always passes.
 */
export function withinReprimeCooldown(key: string): boolean {
  const last = getReprimeBucket().lastEmitted.get(key);
  return last !== undefined && reprimeNow() - last < REPRIME_COOLDOWN_MS;
}

/** Record a delivery so a re-fire inside the cooldown window is suppressed. */
export function markReprimeEmitted(key: string): void {
  const bucket = getReprimeBucket();
  // Opportunistic prune — only entries inside the cooldown window
  // can suppress anything, so expired entries are dead weight. Iterate and
  // drop expired ones while inserting the new key.
  const now = reprimeNow();
  for (const [key, ts] of bucket.lastEmitted) {
    if (now - ts >= REPRIME_COOLDOWN_MS) bucket.lastEmitted.delete(key);
  }
  bucket.lastEmitted.set(key, now);
  // Hard cap for pathological body diversity: evict oldest (insertion order).
  while (bucket.lastEmitted.size > REPRIME_MAX_ENTRIES) {
    const oldest = bucket.lastEmitted.keys().next();
    if (oldest.done) break;
    bucket.lastEmitted.delete(oldest.value);
  }
}

/**
 * Get all injections tracked for the active session.
 */
export function getInjections(sessionId?: string): Injection[] {
  if (sessionId) {
    const bucket = _buckets.get(sessionId);
    return bucket ? [...bucket.injections] : [];
  }
  return [...getBucket().injections];
}

/**
 * Clear injection history (e.g., on session_start fresh).
 */
export function clearInjections(sessionId?: string): void {
  if (sessionId) {
    _buckets.delete(sessionId);
  } else {
    const key = _activeSessionId ?? "default";
    _buckets.delete(key);
  }
}

/** Drop one session's injection bucket (SESSION_SHUTDOWN path). */
export function deleteInjectionBucket(sessionId: string): void {
  _buckets.delete(sessionId);
}

/** Drop one session's reprime cooldown state (SESSION_SHUTDOWN path). */
export function clearReprimeForSession(sessionId: string): void {
  _reprime.delete(sessionId);
}

/**
 * Clear ALL injection buckets, per-session reprime state, and in-flight
 * advisory registrations. Nuclear option for testing.
 */
export function clearAllBuckets(): void {
  _buckets.clear();
  _reprime.clear();
  clearUnresolvedAdvisories();
}

/**
 * Test hook: pin the clock used by reprime cooldown checks so fixtures can
 * prove the cooldown window closes without waiting real minutes.
 * Pass null to restore Date.now().
 */
export function _setReprimeClockForTests(nowMs: number | null): void {
  _nowOverride = nowMs;
}
