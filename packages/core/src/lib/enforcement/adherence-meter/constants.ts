/**
 * Adherence meter thresholds, bounds and report paths: the repeat threshold K,
 * the escalation milestone ladder and per-session budget, the rolling-window
 * size and byte budget, the report schema id, and the report directory/path
 * helpers resolved through `braidDir()`.
 */

import * as path from "node:path";
import { braidDir } from "../../config/braid-paths.js";

// ── Thresholds and bounds ───────────────────────────────────────────────────

/**
 * K — the repeat count past which a rule escalates. A rule that re-fires past
 * K repeats in one session has out-run the existing per-turn budgets
 * (`WHISPER_CAPS`) and the measured cross-call reprime window. 3 anchors on
 * `PER_SOURCE_CAP_OVERRIDES["enforcement/whisper"] = 3` in
 * `lib/enforcement/turn-dedup.ts`: the system's own allowance for how many
 * times that source may speak in a turn window. Lower values (1-2) fire on
 * by-design multi-fire signals (context thresholds); higher values (5+) let a
 * stuck rule ride most of a session unseen.
 */
export const ADHERENCE_REPEAT_THRESHOLD_K = 3;

/**
 * Re-escalation milestones, in repeats. The first crossing of K fires; the
 * next owner ping needs the next rung; after the last rung the rule is
 * terminal for the session. This is the watchdog's `REWARN_MILESTONES`
 * mechanism (extensions/self/watchdog/engine.ts) with the ladder scaled to
 * repeat counts instead of raw failure counts.
 */
export const ADHERENCE_ESCALATION_MILESTONES: readonly number[] = [3, 6, 15];

/**
 * Per-session escalation budget, copying the value and pattern of
 * `WATCHDOG_ESCALATION_BUDGET_PER_SESSION` (lib/detection/context-thresholds.ts).
 * Past it the meter is terminal for the session: the 13th owner ping would
 * carry no new information. The meter owns its own constant because the
 * semantics differ — these bound owner TG pings, not agent-context injections.
 */
export const ADHERENCE_ESCALATION_BUDGET_PER_SESSION = 12;

/** Rolling-window size: sessions in the "did rule R hold" view (current included). */
export const ADHERENCE_ROLLING_K = 10;

/**
 * Total byte budget for the session-end rolling scan. The scan runs
 * synchronously inside session shutdown, so it is bounded by bytes as well as
 * by k: a project with several very large session files must not stall
 * shutdown. Sessions beyond the budget are dropped from the view with a note.
 */
export const ADHERENCE_SCAN_MAX_TOTAL_BYTES = 64 * 1024 * 1024;

export const ADHERENCE_REPORT_SCHEMA = "braid-adherence-report/1";

const ADHERENCE_DIR_NAME = "adherence";
const ADHERENCE_REPORT_FILE_NAME = "report.jsonl";

/** Default report directory. Resolved through braidDir() on every call, so a
 *  BRAID_HOME-pinned run writes into the pinned tree, not the live one. */
export function adherenceDir(): string {
  return path.join(braidDir(), ADHERENCE_DIR_NAME);
}

/** Stable report path; injectable base dir for fixtures. */
export function adherenceReportPath(baseDir: string = adherenceDir()): string {
  return path.join(baseDir, ADHERENCE_REPORT_FILE_NAME);
}
