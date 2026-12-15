/**
 * Durable per-session skill records + the monthly adoption rollup.
 *
 * The store is one append-only JSONL file with three record kinds, told apart
 * by `kind`:
 *
 *   (absent)         an ADOPTION record, the older shape:
 *                    { sessionId, role, month, hadSkillLoad, updatedAt }
 *   "applicability"  an APPLICABILITY record: the session's skill verdicts
 *                    (see ApplicabilityRecord)
 *   "obligation"     an OBLIGATION record: one skill's legs in one session
 *                    (see ObligationLegRecord)
 *
 * An adoption record exists for every session that reaches an agent turn, so
 * every such session gets ONE logical record (the rollup denominator);
 * `role` carries the session's profile name from the braid config (see
 * lib/config/session-profiles.ts), or the neutral default when no profile
 * matches; `month` is the local-time "YYYY-MM" of the write, and
 * `hadSkillLoad` is true only after a DETECTED SKILL.md read — a verbal
 * load claim does not count, matching the `actual` counter and
 * sessionHasSkillLoad semantics in auto-inject.
 *
 * Store: append-only JSONL (getSkillsSessionsFilePath()). Writers only
 * append whole lines — there is no read-modify-write — so sessions running
 * concurrently in separate processes cannot lose each other's records.
 * The upsert (one logical record per sessionId) happens at read time:
 * records fold in file order, and for the same sessionId the latest role
 * and month win while `hadSkillLoad` ORs across all occurrences (a
 * session that starts in one month and loads a skill in the next is
 * counted once, in the month of the load). Residual race: simultaneous
 * appends from two processes can theoretically tear a line on some
 * filesystems; the tolerant reader skips unparseable lines, the window is
 * a single small write, and this is accepted as best-effort telemetry.
 *
 * Each reader reads its own kind and ignores the others. The adoption reader
 * is fail-closed on an unknown `kind`, so a record type added later cannot
 * enter the adoption numbers by looking enough like one; and a build that
 * predates the applicability kind reads those lines as adoption records of
 * the same session, which folds to the same numbers because it carries no
 * new sessions and never sets `hadSkillLoad`.
 *
 * Back-compat: records written before profiles existed carry a role from
 * the retired fixed set; those values pass the profile-name gate
 * unchanged, so older buckets keep folding under their original names.
 * Records whose role does not pass the gate (missing, non-string, empty,
 * malformed) fold to the neutral default.
 */

// The implementation is split across ./session-records/; this module re-exports its surface.

export { getSessionProfile, monthOf } from "./session-records/store.js";
export type {
  MonthlyAdoptionRollup,
  ProfileAdoption,
  SkillSessionRecord,
} from "./session-records/adoption.js";
export {
  appendSessionRecord,
  computeMonthlyRollup,
  foldSessionRecords,
  getMonthlyAdoptionRollup,
  readSessionRecords,
  recordSessionSkillLoad,
  recordSessionStart,
} from "./session-records/adoption.js";
export type {
  ApplicabilityCensusInput,
  ApplicabilityCensusRecord,
  ApplicabilityEvidence,
  ApplicabilityRecord,
  ApplicabilityVerdictRecord,
  SessionApplicability,
  SkillApplicabilityVerdict,
} from "./session-records/applicability.js";
export {
  MAX_APPLICABILITY_EVIDENCE,
  foldApplicabilityRecords,
  getSessionApplicability,
  readApplicabilityRecords,
  recordApplicabilityCensus,
  recordApplicabilityVerdict,
} from "./session-records/applicability.js";
export type {
  JudgedSkill,
  ObligationLegRecord,
  ObligationLegs,
  SessionJudgement,
  SessionObligation,
} from "./session-records/obligation.js";
export {
  foldObligationRecords,
  getSessionObligation,
  judgeSessionObligations,
  normalizeObligationRecord,
  obligationSatisfied,
  readObligationRecords,
  recordObligationLegs,
} from "./session-records/obligation.js";
export type { ObligationRate } from "./session-records/obligation-rate.js";
export {
  FALSIFIER_GAP_POINTS,
  computeObligationRate,
  getObligationRate,
} from "./session-records/obligation-rate.js";
export type {
  ChannelBaselineSource,
  InformRate,
  InformSkillRow,
  WilsonInterval,
} from "./session-records/inform-rate.js";
export {
  CHANNEL_PUBLISHED_CONVERSION,
  CHANNEL_PUBLISHED_INTERVAL,
  INFORM_DECISION_MIN_PAIRS,
  computeInformRate,
  getInformRate,
  wilsonInterval,
} from "./session-records/inform-rate.js";
