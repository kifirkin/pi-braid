/**
 * check-journal structure: the per-entry field check, the seq ordering scan
 * and the supersedes linkage scan.
 */

import { EXPIRY_KINDS, KINDS, SLUG, STATUSES, isStamp } from "./schema.mjs";

export function checkFields({ line, entry }, finding) {
  const where = `line ${line}`;
  if (!KINDS.has(entry.kind)) {
    finding("FIELDS", `${where}: unknown kind ${JSON.stringify(entry.kind)}`);
    return;
  }
  if (typeof entry.subject !== "string" || !SLUG.test(entry.subject)) {
    finding("FIELDS", `${where}: subject is not a stable slug`);
  }
  if (typeof entry.text !== "string" || !entry.text.trim() || /[\r\n]/.test(entry.text)) {
    finding("FIELDS", `${where}: text must be one non-empty line`);
  }
  if (!isStamp(entry.at)) {
    finding("TIME", `seq ${entry.seq}: at ${JSON.stringify(entry.at)} is not an ISO-8601 UTC timestamp`);
  }
  if (!entry.seat || typeof entry.seat !== "object" || Array.isArray(entry.seat)) {
    finding("FIELDS", `${where}: seat provenance is missing`);
  } else {
    for (const key of ["label", "session", "revision"]) {
      if (typeof entry.seat[key] !== "string" || !entry.seat[key]) {
        finding("FIELDS", `${where}: seat.${key} is missing`);
      }
    }
  }
  if (!Array.isArray(entry.evidence)) {
    finding("FIELDS", `${where}: evidence must be an array`);
  } else if (entry.evidence.length === 0 && entry.unverified !== true) {
    finding("EVIDENCE:", `seq ${entry.seq} evidence [] without unverified`);
  }
  if ("unverified" in entry && typeof entry.unverified !== "boolean") {
    finding("FIELDS", `${where}: unverified must be a boolean`);
  }
  if ("status" in entry && entry.status !== null) {
    if (entry.kind !== "intent" && entry.kind !== "constraint") {
      finding("FIELDS", `${where}: status is not a field of ${entry.kind}`);
    } else if (typeof entry.status !== "string" || !STATUSES.has(entry.status)) {
      finding("FIELDS", `${where}: unknown status ${JSON.stringify(entry.status)}`);
    }
  } else if (entry.kind === "intent" || entry.kind === "constraint") {
    finding("FIELDS", `${where}: ${entry.kind} without status`);
  }
  if (entry.kind === "decision") {
    if (typeof entry.reason !== "string" || !entry.reason.trim()) {
      finding("FIELDS", `${where}: decision without reason`);
    }
  } else if (entry.reason !== null && entry.reason !== undefined) {
    finding("FIELDS", `${where}: reason is not a field of ${entry.kind}`);
  }
  if (entry.kind === "constraint") {
    if (entry.expires_at === null || entry.expires_at === undefined) {
      finding("FIELDS", `${where}: constraint without expires_at`);
    } else if (!isStamp(entry.expires_at)) {
      finding("TIME", `seq ${entry.seq}: expires_at ${JSON.stringify(entry.expires_at)} does not parse`);
    }
  } else if (EXPIRY_KINDS.has(entry.kind)) {
    // Optional on an intent: the deadline is the moment the work stops being
    // worth doing, and every handoff written before the field was admissible
    // carries none, so its absence is a shape rather than a fault.
    if (entry.expires_at !== null && entry.expires_at !== undefined && !isStamp(entry.expires_at)) {
      finding("TIME", `seq ${entry.seq}: expires_at ${JSON.stringify(entry.expires_at)} does not parse`);
    }
  } else if (entry.expires_at !== null && entry.expires_at !== undefined) {
    finding("FIELDS", `${where}: expires_at is not a field of ${entry.kind}`);
  }
}

// seq: strictly increasing, unique. Both rules in one pass, because a linear
// scan is what makes a regression visible at all.
export function checkSeqOrder(entries, finding) {
  const seqs = new Set();
  let previous = 0;
  for (const { line, entry } of entries) {
    if (!Number.isInteger(entry.seq) || entry.seq < 1) {
      finding("FIELDS", `line ${line}: seq is not a positive integer`);
      continue;
    }
    if (seqs.has(entry.seq)) finding("DUP", `seq ${entry.seq}`);
    else if (entry.seq <= previous) finding("ORDER", `seq ${entry.seq} follows ${previous}`);
    seqs.add(entry.seq);
    previous = Math.max(previous, entry.seq);
  }
  return seqs;
}

// supersedes: backward, present in the journal, single successor.
export function checkSupersedes(entries, seqs, rotatedHolders, finding, warning) {
  const supersededBy = new Map();
  for (const { entry } of entries) {
    const target = entry.supersedes;
    if (target === null || target === undefined) continue;
    if (!Number.isInteger(target)) {
      finding("DANGLING", `seq ${entry.seq}: supersedes ${JSON.stringify(target)} is not a seq`);
      continue;
    }
    if (target === entry.seq) {
      finding("DANGLING", `supersedes: seq ${entry.seq} names itself`);
      continue;
    }
    // Present means present in the journal: the live file or a rotated sibling.
    // Those are the only two populations, and a target in neither is the one
    // shape that leaves a successor pointing at nothing.
    const inLive = seqs.has(target);
    const holder = inLive ? undefined : rotatedHolders.get(target);
    if (!inLive && holder === undefined) {
      finding("DANGLING", `supersedes: seq ${entry.seq} names ${target}, absent`);
      continue;
    }
    if (target > entry.seq) {
      finding("DANGLING", `supersedes: seq ${entry.seq} names ${target}, forward`);
      continue;
    }
    const first = supersededBy.get(target);
    if (first !== undefined) {
      finding("FORK:", `seq ${first} and ${entry.seq} both supersede ${target}`);
    } else {
      supersededBy.set(target, entry.seq);
    }
    // A rotated target is not a fault: rotation moved the prefix and the
    // supersession stands. It is reported so a reader knows which file to open,
    // and it changes no exit code.
    if (holder !== undefined) {
      warning("ROTATED", `supersedes: seq ${entry.seq} names ${target}, in ${holder}`);
    }
  }
}
