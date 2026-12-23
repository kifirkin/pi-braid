// Metric formulas over a harness run's turns, and a run-to-run diff. Every
// formula is pure over the turn list so a caller can recompute any number from
// saved JSON; wall time rides on a non-enumerable wallMs field per turn and so
// never enters the JSON output.
import { hasAddressCue } from "../addressee.mjs";

const round = (value, digits = 4) => {
  if (typeof value !== "number" || !Number.isFinite(value)) return value;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

export function commitsBySpeaker(turns) {
  const counts = {};
  for (const turn of turns) {
    if (!Object.hasOwn(counts, turn.speaker)) counts[turn.speaker] = 0;
    if (turn.decision === "commit") counts[turn.speaker] += 1;
  }
  return counts;
}

export function clearsByReason(turns) {
  const counts = {};
  for (const turn of turns) {
    if (turn.decision !== "clear") continue;
    const reason = turn.reason ?? "unknown";
    counts[reason] = (counts[reason] ?? 0) + 1;
  }
  return counts;
}

export function unknownCandidateCount(turns) {
  const ids = new Set();
  for (const turn of turns) {
    for (const candidate of turn.candidates ?? []) {
      if (candidate?.candidateId) ids.add(candidate.candidateId);
    }
  }
  return ids.size;
}

function addresseeTurns(turns) {
  return turns.filter(
    (turn) => turn.addressee && typeof turn.text === "string",
  );
}

function isSuppressed(turn) {
  return turn.addressee.decision === "suppress" && turn.ask == null;
}

export function falseSuppressRate(turns) {
  const evaluated = addresseeTurns(turns).filter((turn) =>
    hasAddressCue(turn.text),
  );
  if (evaluated.length === 0) return null;
  const suppressed = evaluated.filter(isSuppressed).length;
  return round(suppressed / evaluated.length);
}

export function unaddressedCatchRate(turns) {
  const evaluated = addresseeTurns(turns).filter(
    (turn) => !hasAddressCue(turn.text),
  );
  if (evaluated.length === 0) return null;
  const suppressed = evaluated.filter(isSuppressed).length;
  return round(suppressed / evaluated.length);
}

function ownerCommitMargins(turns) {
  const margins = [];
  for (const turn of turns) {
    if (turn.decision !== "commit") continue;
    if (turn.speaker !== "owner" && turn.personId !== "owner") continue;
    if (typeof turn.margin === "number" && Number.isFinite(turn.margin)) {
      margins.push(turn.margin);
    }
  }
  return margins;
}

export function ownerMarginMean(turns) {
  const margins = ownerCommitMargins(turns);
  if (margins.length === 0) return null;
  return round(margins.reduce((sum, value) => sum + value, 0) / margins.length);
}

export function ownerMarginMin(turns) {
  const margins = ownerCommitMargins(turns);
  if (margins.length === 0) return null;
  return round(Math.min(...margins));
}

export function meanBestScoreBySpeaker(turns) {
  const sums = {};
  const counts = {};
  for (const turn of turns) {
    if (!Object.hasOwn(sums, turn.speaker)) {
      sums[turn.speaker] = 0;
      counts[turn.speaker] = 0;
    }
    if (typeof turn.bestScore === "number" && Number.isFinite(turn.bestScore)) {
      sums[turn.speaker] += turn.bestScore;
      counts[turn.speaker] += 1;
    }
  }
  const means = {};
  for (const speaker of Object.keys(sums)) {
    means[speaker] = counts[speaker]
      ? round(sums[speaker] / counts[speaker])
      : null;
  }
  return means;
}

export function wallMsPerTurn(turns) {
  const values = turns
    .map((turn) => turn.wallMs)
    .filter((value) => typeof value === "number" && Number.isFinite(value));
  if (values.length === 0) return null;
  return round(
    values.reduce((sum, value) => sum + value, 0) / values.length,
    3,
  );
}

export function computeMetrics(turns) {
  return {
    commitsBySpeaker: commitsBySpeaker(turns),
    clearsByReason: clearsByReason(turns),
    unknownCandidates: unknownCandidateCount(turns),
    falseSuppressRate: falseSuppressRate(turns),
    unaddressedCatchRate: unaddressedCatchRate(turns),
    ownerMarginMean: ownerMarginMean(turns),
    ownerMarginMin: ownerMarginMin(turns),
    meanBestScoreBySpeaker: meanBestScoreBySpeaker(turns),
    wallMsPerTurn: wallMsPerTurn(turns),
  };
}

function scalarDelta(a, b) {
  const delta =
    typeof a === "number" && typeof b === "number" ? round(b - a) : null;
  return { a: a ?? null, b: b ?? null, delta };
}

function mapDelta(a = {}, b = {}) {
  const out = {};
  const keys = [...Object.keys(a), ...Object.keys(b).filter((k) => !(k in a))];
  for (const key of keys) {
    out[key] = scalarDelta(a[key] ?? null, b[key] ?? null);
  }
  return out;
}

function decisionSnapshot(turn) {
  if (!turn) return null;
  return {
    decision: turn.decision ?? null,
    reason: turn.reason ?? null,
    personId: turn.personId ?? null,
    addressee: turn.addressee
      ? {
          decision: turn.addressee.decision ?? null,
          addressed: turn.addressee.addressed ?? null,
          reason: turn.addressee.reason ?? null,
        }
      : null,
    ask: turn.ask ? { path: turn.ask.path, chars: turn.ask.chars } : null,
  };
}

export function compareRuns(a, b) {
  const ma = a.metrics ?? computeMetrics(a.turns ?? []);
  const mb = b.metrics ?? computeMetrics(b.turns ?? []);
  const deltas = {
    commitsBySpeaker: mapDelta(ma.commitsBySpeaker, mb.commitsBySpeaker),
    clearsByReason: mapDelta(ma.clearsByReason, mb.clearsByReason),
    unknownCandidates: scalarDelta(ma.unknownCandidates, mb.unknownCandidates),
    falseSuppressRate: scalarDelta(ma.falseSuppressRate, mb.falseSuppressRate),
    unaddressedCatchRate: scalarDelta(
      ma.unaddressedCatchRate,
      mb.unaddressedCatchRate,
    ),
    ownerMarginMean: scalarDelta(ma.ownerMarginMean, mb.ownerMarginMean),
    ownerMarginMin: scalarDelta(ma.ownerMarginMin, mb.ownerMarginMin),
    meanBestScoreBySpeaker: mapDelta(
      ma.meanBestScoreBySpeaker,
      mb.meanBestScoreBySpeaker,
    ),
    wallMsPerTurn: scalarDelta(ma.wallMsPerTurn, mb.wallMsPerTurn),
  };
  const left = new Map((a.turns ?? []).map((turn) => [turn.index, turn]));
  const right = new Map((b.turns ?? []).map((turn) => [turn.index, turn]));
  const indices = [...new Set([...left.keys(), ...right.keys()])].sort(
    (x, y) => x - y,
  );
  const changedTurns = [];
  for (const index of indices) {
    const before = left.get(index) ?? null;
    const after = right.get(index) ?? null;
    const from = decisionSnapshot(before);
    const to = decisionSnapshot(after);
    if (JSON.stringify(from) !== JSON.stringify(to)) {
      changedTurns.push({
        index,
        speaker: after?.speaker ?? before?.speaker ?? null,
        text: after?.text ?? before?.text ?? null,
        from,
        to,
      });
    }
  }
  return { deltas, changedTurns };
}
