/**
 * Watchdog quota and terminal-stop conditions: state, classification, and
 * escalation.
 *
 * Owns the quota-loop episode (consecutive quota-class LLM failures, flap
 * latch, re-arm streak, milestone ladder), the terminal-provider-stop episode
 * (auth/balance failures, one non-waking emission), and the bounded ring of
 * unclassified-failure records. Fed by recordLlmFailure and recordLlmSuccess,
 * evaluated once per detect pass.
 */

import { classifyLlmError, extractHttpCodeFromText } from "../../../lib/errors/llm-error.js";
import { formatLocalTime } from "../../../lib/utils/local-time.js";
import {
  QUOTA_REARM_SUCCESS_STREAK,
  UNKNOWN_FAILURE_RING_CAP,
  type ConditionSink,
  type UnknownLlmFailure,
  type WatchdogConfig,
  type WatchdogEngineDeps,
} from "./engine-types.js";

/**
 * Key-ring rotation-exhaustion idioms. The ring reports ALL LLM failures
 * (rotation needs them), and its own exhaustion messages carry no provider
 * status code — they classify as `unknown` yet are quota-class by definition
 * (all keys dead = the owner must act).
 */
const RING_EXHAUSTION_PATTERN = /key.{0,20}exhaust|keys? exhausted|rotat\w* (exhaust|fail)/i;

/** Bounded detail rendering for log lines (never unbounded error text). */
function truncateDetail(detail: string | undefined): string {
  if (!detail) return "";
  return detail.length > 200 ? `: ${detail.slice(0, 197)}...` : `: ${detail}`;
}

export interface QuotaTrackerHooks {
  isEnabled: () => boolean;
  fireEscalation: (text: string, tg: string) => void;
  budgetAllows: (sink: ConditionSink, milestone: number) => boolean;
  crossedRewarnMilestone: (n: number, lastMilestone: number) => number | undefined;
  cooldownMs: number;
}

export interface QuotaTracker {
  quota: ConditionSink;
  terminalStop: { open: boolean };
  unknownFailures: UnknownLlmFailure[];
  evaluateQuota(): void;
  recordLlmFailure(detail?: string, meta?: { provider?: string; model?: string }): void;
  recordLlmSuccess(): void;
  getQuotaConsecutive(): number;
  getTerminalConsecutive(): number;
}

export function createQuotaTracker(
  config: WatchdogConfig,
  deps: WatchdogEngineDeps,
  hooks: QuotaTrackerHooks,
): QuotaTracker {
  const { now, quietWhisper, terminalStopWhisper, log = () => {} } = deps;
  const { isEnabled, fireEscalation, budgetAllows, crossedRewarnMilestone, cooldownMs } = hooks;

  // Condition state.
  // Both conditions' `lastEscalatedAt` start at -Infinity ("never escalated")
  // so the first occurrence of an issue always passes the cooldown check — a 0
  // epoch would look like a just-now escalation under a fake clock at t=0.
  const quota: ConditionSink = {
    open: false,
    lastEscalatedAt: Number.NEGATIVE_INFINITY,
    lastMilestone: 0,
    escalations: 0,
  };
  let quotaConsecutive = 0;
  // Flap latch: first-bark availability + consecutive healthy evals or
  // successes since the last escalation. Factory-closure state (never
  // module-level — state contract).
  let quotaLatchArmed = true;
  let quotaHealthyStreak = 0;
  // Transient/unknown LLM failures: tracked separately, log-only — never
  // escalate from this streak (a slept Mac must not look like a quota loop).
  let transientConsecutive = 0;

  /**
   * Terminal-provider-stop episode: a distinct counter of auth/balance
   * failures (the quota loop counts rate_limit+balance+auth together — a 429
   * burst is not a terminal stop). ONE non-waking emission per episode: the
   * open flag latches the first threshold crossing; later failures of the
   * same episode are absorbed. Closed on a success, so a genuinely recovered
   * route's next stop barks once more. No milestone re-warn ladder and no
   * escalation-budget accounting: one per episode by construction.
   */
  const terminalStop = { open: false };
  let terminalStopConsecutive = 0;
  let terminalStopFirstAt: number | undefined;
  let terminalStopLastCategory: string | undefined;
  let terminalStopLastStatus: number | undefined;

  /** Unclassified-failure ring: bounded to the last N records.
   *  Factory-closure state (never module-level — src/lib/state/AGENTS.md). */
  const unknownFailures: UnknownLlmFailure[] = [];

  function escalateQuotaLoop(): void {
    const n = quotaConsecutive;
    fireEscalation(
      `Watchdog: LLM rate-limit/quota loop — ${n} consecutive rate-limit/quota/auth failures with no success. ` +
        `Suggest switching model, backing off, or pausing; report the provider state so the owner can act.`,
      `[watchdog] LLM rate-limit/quota loop (${n}x) — backoff/pause?`,
    );
  }

  /** ONE non-waking emission for the terminal-stop episode. Content per the
   *  design: count, local first-error time, last category + numeric status if
   *  present, and the fix line. No key material, hashes, key counts or dollar
   *  figures — `llm-error`'s raw text is deliberately not echoed. */
  function escalateTerminalStop(): void {
    const n = terminalStopConsecutive;
    const since = terminalStopFirstAt ? formatLocalTime(new Date(terminalStopFirstAt)) : "unknown";
    const last = terminalStopLastCategory ?? "auth/balance";
    const status = terminalStopLastStatus != null ? ` ${terminalStopLastStatus}` : "";
    const text =
      `Watchdog: terminal provider stop — ${n} auth/balance errors since ${since} ` +
      `(last: ${last}${status}). Timer wakes are paused for this session; no retry will be attempted. ` +
      `Fix the cause, then restart the session or switch the model.`;
    try {
      (terminalStopWhisper ?? quietWhisper)(text);
    } catch (err) {
      log("warn", `watchdog: terminal-stop whisper delivery failed: ${(err as Error).message}`);
    }
  }

  function evaluateQuota(): void {
    const problem = quotaConsecutive >= config.quotaErrors;
    if (problem) {
      quotaHealthyStreak = 0; // any quota failure breaks the success streak
      if (!quota.open) {
        quota.open = true;
        if (quotaLatchArmed && budgetAllows(quota, 0)) {
          // Threshold crossing + latch armed: the FIRST escalation of the
          // open episode always fires (owner-endorsed wake-up feature), and
          // the episode starts with a fresh milestone ladder.
          quotaLatchArmed = false;
          quota.lastMilestone = 0;
          escalateQuotaLoop();
          quota.escalations++;
          quota.lastEscalatedAt = now();
          return;
        }
        // Same episode re-opened after a transient close (flap): NO new
        // wake bark and the ladder keeps its high-water — fall through to
        // the milestone gate. This is the D6 storm fix. (A budget-exhausted
        // session also lands here: only the 500 rung escalates.)
      }
      // Continuously open: sparse milestone re-warn, with the normal
      // cooldown kept as a second gate (strictly-fewer barks, never more).
      if (now() - quota.lastEscalatedAt < cooldownMs) return;
      const m = crossedRewarnMilestone(quotaConsecutive, quota.lastMilestone);
      if (m === undefined) return;
      if (!budgetAllows(quota, m)) return;
      escalateQuotaLoop();
      quota.escalations++;
      quota.lastEscalatedAt = now();
      quota.lastMilestone = m;
    } else if (quota.open) {
      // Silent recovery (already rotating / success). latch: a transient
      // close does NOT reset the milestone ladder nor re-arm the wake bark —
      // re-arm requires the success streak (noteQuotaHealthy).
      quota.open = false;
    } else {
      noteQuotaHealthy();
    }
  }

  /** Latch re-arm: a consecutive success streak (healthy evaluations or
   *  LLM successes — both funnel here) re-arms the first bark and starts a
   *  fresh milestone ladder for the next genuine outage. */
  function noteQuotaHealthy(): void {
    if (quotaLatchArmed) return;
    quotaHealthyStreak++;
    if (quotaHealthyStreak >= QUOTA_REARM_SUCCESS_STREAK) {
      quotaLatchArmed = true;
      quota.lastMilestone = 0;
      quotaHealthyStreak = 0;
    }
  }

  function recordLlmFailure(detail?: string, meta?: { provider?: string; model?: string }): void {
    // The key ring reports ALL LLM failures (rotation needs them), but only
    // quota-class outcomes feed the quota loop: rate-limit/balance/auth, or
    // ring-exhaustion text (which carries no provider status code).
    // Transient/abort/unknown (sleep timeouts, dropped sockets) must never
    // bark quota — they get a separate log-only streak instead.
    const category = classifyLlmError(detail ?? "").category;
    const ringExhausted = detail !== undefined && RING_EXHAUSTION_PATTERN.test(detail);
    if (
      category === "rate_limit" ||
      category === "balance" ||
      category === "auth" ||
      ringExhausted
    ) {
      quotaConsecutive++;
      quotaHealthyStreak = 0; // failures break the success streak
      // A terminal stop is auth/balance only (NOT rate_limit, NOT ring
      // exhaustion without a status): a throttled ring keeps waking.
      if (category === "auth" || category === "balance") {
        if (terminalStopConsecutive === 0) terminalStopFirstAt = now();
        terminalStopConsecutive++;
        terminalStopLastCategory = category;
        terminalStopLastStatus = detail ? extractHttpCodeFromText(detail) : undefined;
        if (!terminalStop.open && terminalStopConsecutive >= config.quotaErrors && isEnabled()) {
          terminalStop.open = true;
          escalateTerminalStop();
        }
      }
      log(
        "warn",
        `watchdog: LLM rate-limit/quota/auth failure (${quotaConsecutive} consecutive)${truncateDetail(detail)}`,
      );
    } else {
      transientConsecutive++;
      if (category === "unknown") {
        // An unclassified failure is exactly the case the classifier
        // failed on — retain the raw evidence (bounded text, provider
        // identity, extracted HTTP code) in the snapshot ring so
        // root-causing needs no separate forensic pass. Ring-exhaustion
        // text is quota-class by definition and never lands here.
        unknownFailures.push({
          at: now(),
          text: truncateDetail(detail).replace(/^: /, ""),
          provider: meta?.provider,
          model: meta?.model,
          statusCode: detail ? extractHttpCodeFromText(detail) : undefined,
        });
        if (unknownFailures.length > UNKNOWN_FAILURE_RING_CAP) unknownFailures.shift();
        log(
          "warn",
          `watchdog: LLM unknown failure (transient streak ${transientConsecutive}, ` +
            `provider ${meta?.provider ?? "?"}, HTTP ${
              detail ? (extractHttpCodeFromText(detail) ?? "?") : "?"
            })${truncateDetail(detail)}`,
        );
      } else {
        log(
          "debug",
          `watchdog: LLM ${category} failure (transient streak ${transientConsecutive}, not quota)${truncateDetail(detail)}`,
        );
      }
    }
  }

  function recordLlmSuccess(): void {
    if (quotaConsecutive > 0) {
      log("info", `watchdog: LLM quota streak cleared after ${quotaConsecutive} failure(s)`);
      quotaConsecutive = 0;
    }
    if (terminalStopConsecutive > 0) {
      terminalStopConsecutive = 0;
      terminalStopFirstAt = undefined;
      terminalStopLastCategory = undefined;
      terminalStopLastStatus = undefined;
    }
    // End the episode: a recovered route that later stops terminally barks
    // once more. (No success-streak re-arm latch — see escalateTerminalStop.)
    terminalStop.open = false;
    if (transientConsecutive > 0) {
      log(
        "debug",
        `watchdog: LLM transient streak cleared after ${transientConsecutive} failure(s)`,
      );
      transientConsecutive = 0;
    }
    if (quota.open) {
      quota.open = false;
      // Flap latch: do NOT reset the milestone ladder here — a single
      // success after a long outage is not a new episode. Re-arm requires
      // the success streak (below).
    }
    // An explicit success feeds the re-arm streak (≥3 consecutive
    // successes re-arm the first bark + fresh ladder, killing the
    // close→open flap storm while preserving per-episode wake-ups).
    noteQuotaHealthy();
  }

  return {
    quota,
    terminalStop,
    unknownFailures,
    evaluateQuota,
    recordLlmFailure,
    recordLlmSuccess,
    getQuotaConsecutive: () => quotaConsecutive,
    getTerminalConsecutive: () => terminalStopConsecutive,
  };
}
