import type { MinedProposal } from "./owner-feedback-miner.js";

export const FEEDBACK_CANDIDATE_KIND = "feedback-candidate";
export const FEEDBACK_CANDIDATE_SCHEMA = 1;
export const MAX_CANDIDATES_PER_SESSION = 100;

export interface FeedbackCandidateRecord extends MinedProposal {
  kind: typeof FEEDBACK_CANDIDATE_KIND;
  schema: number;
  minedAt: string;
}

export interface WatermarkEntry {
  offset: number;
  size: number;
  mtimeMs: number;
}

export interface IncrementalPlan {
  startOffset: number;
  endOffset: number;
  unchanged: boolean;
  reset: boolean;
}

export function toCandidateRecord(
  proposal: MinedProposal,
  minedAt: string,
): FeedbackCandidateRecord {
  return {
    kind: FEEDBACK_CANDIDATE_KIND,
    schema: FEEDBACK_CANDIDATE_SCHEMA,
    minedAt,
    ...proposal,
  };
}

export function dedupeCandidateRecords(
  records: FeedbackCandidateRecord[],
): FeedbackCandidateRecord[] {
  const bySignature = new Map<string, FeedbackCandidateRecord>();
  for (const record of records) {
    if (
      !record ||
      typeof record !== "object" ||
      typeof record.signature !== "string" ||
      !record.signature
    )
      continue;
    const prev = bySignature.get(record.signature);
    if (!prev) {
      bySignature.set(record.signature, record);
      continue;
    }
    const better =
      Number(record.sessions ?? 0) > Number(prev.sessions ?? 0) ||
      (Number(record.sessions ?? 0) === Number(prev.sessions ?? 0) &&
        Number(record.confidence ?? 0) >= Number(prev.confidence ?? 0) &&
        String(record.minedAt ?? "") >= String(prev.minedAt ?? ""));
    if (better) bySignature.set(record.signature, record);
  }
  return [...bySignature.values()];
}

export function isMinerDue(
  lastRunAt: string | number | null | undefined,
  nowMs: number,
  intervalMs: number,
): boolean {
  if (!lastRunAt) return true;
  const parsed = typeof lastRunAt === "number" ? lastRunAt : Date.parse(lastRunAt);
  if (!Number.isFinite(parsed)) return true;
  return nowMs - parsed >= Math.max(0, intervalMs);
}

export function planIncrementalRead(
  prev: WatermarkEntry | undefined,
  current: { size: number; mtimeMs: number },
  maxBytes: number,
): IncrementalPlan {
  const size = Math.max(0, Math.floor(Number(current?.size) || 0));
  const max = Math.max(1, Math.floor(Number(maxBytes) || 1));
  if (
    prev &&
    Number.isFinite(prev.offset) &&
    prev.offset >= 0 &&
    prev.offset <= size &&
    prev.size === size &&
    prev.mtimeMs === current.mtimeMs
  ) {
    return { startOffset: prev.offset, endOffset: prev.offset, unchanged: true, reset: false };
  }
  if (prev && Number.isFinite(prev.offset) && prev.offset >= 0 && prev.offset <= size) {
    let start = Math.floor(prev.offset);
    if (size - start > max) start = size - max;
    return { startOffset: start, endOffset: size, unchanged: start === size, reset: false };
  }
  const start = Math.max(0, size - max);
  return { startOffset: start, endOffset: size, unchanged: size === start, reset: true };
}

export function mergeSessionCandidates<
  T extends { normalized?: string; text?: string; quote?: string },
>(previous: T[], added: T[], limit = MAX_CANDIDATES_PER_SESSION): T[] {
  const merged: T[] = [];
  const seen = new Set<string>();
  for (const candidate of [...previous, ...added]) {
    if (!candidate || typeof candidate !== "object") continue;
    const key = String(candidate.normalized || candidate.text || candidate.quote || "")
      .toLowerCase()
      .trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(candidate);
  }
  if (merged.length <= limit) return merged;
  return merged.slice(merged.length - limit);
}
