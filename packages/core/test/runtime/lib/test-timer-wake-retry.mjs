/**
 * fix 2 + fix 3 + fix 4 (part B): failed-wake retry, recovered-fire
 * deferral, and retry-drain liveness.
 *
 * Fix 2 (failed-wake retry): a wake fire whose turn FAILS (provider 401/413/
 * 5xx -> assistant stopReason "error") used to be lost — the injected
 * CustomMessage sat in history until an unrelated turn processed it. Post-fix
 * the fire is tracked as outstanding; a failed run (agent_end) + settle
 * (agent_settled) schedules a bounded backoff retry (5s/15s/45s/2m/5m,
 * capped — default 3 redeliveries, braid.timers.maxWakeAttempts); the retry
 * is drained on the next poll tick or TOOL_EXECUTION_END/TURN_END. A wake
 * that never gets an outcome (pre-flight abort emits NO event) times out
 * after 240s (was 60s) and retries anyway — never silently lost.
 *
 * Fix 3 (recovery deferral): recoverPersistedTimers used to deliver expired
 * persisted fires INLINE in before_agent_start (competing-turn bug — a turn
 * is already starting). Post-fix the delivery is deferred to post-settle
 * (agent_settled path) where a wake:true fire safely starts its own turn and
 * feeds the failed-wake retry queue.
 *
 * Fix 4 part B (drain liveness): the retry queue is drained by the SAME
 * ticks that fire expired timers (poll tick / fireExpired) — no user turn
 * needed.
 *
 * (success-clear): a redelivered wake fire whose turn SUCCEEDS must
 * clear the pending retry chain. Pre-, the outcome-timeout path armed a
 * retry while a merely-LONG (>60s) wake turn was still running; the later
 * successful settle resolved an empty outstanding map and the armed retry
 * kept firing — burning the 5-cap on duplicates (observed live
 * 19:08-19:54, 5/5 retries on a turn collision). Post-fix the first
 * successful wake turn cancels armed retries for its timer id; genuinely
 * failed fires still retry to the cap.
 *
 * (retryable-failure hold + cap): pi-core auto-retries retryable
 * provider failures (transport/timeout/5xx) inside the SAME run, and those
 * auto_retry events are NOT surfaceable to extensions. A retryable
 * agent_end therefore starts a bounded hold window (pi-core's retry budget:
 * baseDelayMs*2^maxRetries, settings-derived) during which the outcome
 * timeout must NOT arm — only the settle (post-retry by definition) is the
 * arming authority. Also: timeout 240s, cap default 3, and the cap is
 * settings-tunable with test overrides.
 *
 * Run: node test/runtime/lib/test-timer-wake-retry.mjs
 */

import { afterEach } from "node:test";
import { rmSync } from "node:fs";

import { originalCwd, tmp } from "./test-timer-wake-retry/harness.mjs";
import { registerQueueRetryCases } from "./test-timer-wake-retry/queue-retry.mjs";
import { registerOutcomeHoldCases } from "./test-timer-wake-retry/outcome-hold.mjs";
import { registerAttributionBusyCases } from "./test-timer-wake-retry/attribution-busy.mjs";
import { registerCancelRecoveryCases } from "./test-timer-wake-retry/cancel-recovery.mjs";
import { registerE2eCases } from "./test-timer-wake-retry/e2e.mjs";

const { wakeRetryQueue } =
  await import("../../../dist/extensions/scheduling/timer/wake-retry.js");
const { resetWakeGateForTests } = await import("../../../dist/lib/utils/wake-gate.js");

afterEach(() => {
  wakeRetryQueue.resetForTests();
  wakeRetryQueue._setClockForTests(null);
  resetWakeGateForTests();
});

process.on("exit", () => {
  process.chdir(originalCwd);
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
});

// The cases live in sibling part modules under test-timer-wake-retry/ so each
// file stays under the line cap; every part registers at load, in the order
// the suites always ran.
registerQueueRetryCases();
registerOutcomeHoldCases();
registerAttributionBusyCases();
registerCancelRecoveryCases();
registerE2eCases();
