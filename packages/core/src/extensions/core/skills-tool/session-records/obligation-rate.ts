/**
 * The obligation rate: sessions whose applicable obligations were all
 * satisfied, beside the read rate over the same population.
 */

import { getSkillsSessionsFilePath } from "../../../../lib/config/braid-paths.js";
import {
  foldApplicabilityRecords,
  readApplicabilityRecords,
  type SessionApplicability,
} from "./applicability.js";
import {
  foldObligationRecords,
  judgeSessionObligations,
  readObligationRecords,
  type SessionObligation,
} from "./obligation.js";
import { reportRecordFailure, round4 } from "./store.js";

/**
 * The design's own decision rule: a gap this small makes the rate a duplicate
 * of the read rate, and a duplicate should be deleted rather than shipped.
 */
export const FALSIFIER_GAP_POINTS = 5;

/**
 * The two rates and their shared denominator.
 *
 * `sessions` is the population both rates are divided by: sessions with at
 * least one obligation that applied AND at least one obligation row, i.e. the
 * sessions this build's instrument saw. A session whose applicable verdicts
 * predate the instrument is counted in `uninstrumented` instead of scored as
 * unsatisfied — a zero the instrument did not observe is not a zero it found.
 *
 * `readRate` is the older measurement restricted to this population: a session
 * counts when ANY detected read landed in it, which is the adoption counter's
 * own definition (`actual > 0`), so the difference between the two numbers is
 * the satisfaction criterion and nothing else.
 */
export interface ObligationRate {
  sessions: number;
  allSatisfied: number;
  /** 0-1, rounded to 4 decimals (a percentage point is 2 of these). */
  allSatisfiedRate: number;
  withRead: number;
  readRate: number;
  /** allSatisfiedRate - readRate, in percentage points, 2 decimals. */
  gapPoints: number;
  /** Obligations that applied, across the population. */
  obligations: number;
  unsatisfied: number;
  /** False when the gap is under FALSIFIER_GAP_POINTS: the metric is a copy. */
  discriminating: boolean;
  /** Sessions with an applicable skill but no obligation row: not scored. */
  uninstrumented: number;
}

/** Compute both rates over one store's folds. Pure. */
export function computeObligationRate(
  sessions: SessionApplicability[],
  obligations: SessionObligation[],
): ObligationRate {
  const bySession = new Map(obligations.map((rec) => [rec.sessionId, rec]));
  let population = 0;
  let allSatisfied = 0;
  let withRead = 0;
  let obligationsSeen = 0;
  let unsatisfied = 0;
  let uninstrumented = 0;
  for (const session of sessions) {
    if (!session.verdicts.length) continue;
    const legs = bySession.get(session.sessionId);
    if (!legs || !legs.skills.length) {
      uninstrumented++;
      continue;
    }
    const judgement = judgeSessionObligations(session, legs);
    if (!judgement) continue;
    population++;
    obligationsSeen += judgement.obligations;
    if (judgement.allSatisfied) allSatisfied++;
    if (legs.skills.some((row) => row.read)) withRead++;
    unsatisfied += judgement.skills.filter((row) => row.satisfied === false).length;
  }
  const allSatisfiedRate = population ? round4(allSatisfied / population) : 0;
  const readRate = population ? round4(withRead / population) : 0;
  const gapPoints = Math.round((allSatisfiedRate - readRate) * 10000) / 100;
  return {
    sessions: population,
    allSatisfied,
    allSatisfiedRate,
    withRead,
    readRate,
    gapPoints,
    obligations: obligationsSeen,
    unsatisfied,
    discriminating: Math.abs(gapPoints) >= FALSIFIER_GAP_POINTS,
    uninstrumented,
  };
}

/**
 * The store-wide rate, or undefined when the store carries no obligation row
 * at all. Undefined is the absent record: a reader of a store this build has
 * not written to sees the payload it always saw, byte for byte.
 */
export function getObligationRate(
  options: { storePath?: string } = {},
): ObligationRate | undefined {
  try {
    const storePath = options.storePath ?? getSkillsSessionsFilePath();
    const obligationRecords = readObligationRecords(storePath);
    if (!obligationRecords.length) return undefined;
    return computeObligationRate(
      foldApplicabilityRecords(readApplicabilityRecords(storePath)),
      foldObligationRecords(obligationRecords),
    );
  } catch (err) {
    reportRecordFailure(err);
    return undefined;
  }
}
