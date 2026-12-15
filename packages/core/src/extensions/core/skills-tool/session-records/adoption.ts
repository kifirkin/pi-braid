/**
 * Durable per-session adoption records: the earlier `hadSkillLoad` shape and
 * its monthly rollup over profile buckets.
 */

import { readFileSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSkillsSessionsFilePath } from "../../../../lib/config/braid-paths.js";
import {
  NEUTRAL_SESSION_PROFILE,
  normalizeProfileName,
} from "../../../../lib/config/session-profiles.js";
import {
  appendLine,
  getSessionProfile,
  getSessionRecordState,
  monthOf,
  reportRecordFailure,
  resolveSession,
} from "./store.js";

/** One durable per-session adoption record (a single JSONL line on disk). */
export interface SkillSessionRecord {
  /** pi session id (from ctx.sessionManager.getSessionId()). */
  sessionId: string;
  /**
   * Session profile name resolved from the braid config, or the neutral
   * default; the monthly rollup excludes the neutral bucket.
   */
  role: string;
  /** Local-time calendar month of this write, "YYYY-MM". */
  month: string;
  /** True only after a DETECTED SKILL.md read in this session. */
  hadSkillLoad: boolean;
  /** ISO timestamp of this write. */
  updatedAt: string;
}

/** Normalize one raw JSONL entry; undefined when the entry is not usable. */
function normalizeRecord(raw: unknown): SkillSessionRecord | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  // One file, several record kinds: the adoption reader accepts its own kind
  // (no `kind`, or an explicit "adoption") and refuses anything else.
  if (r.kind !== undefined && r.kind !== "adoption") return undefined;
  if (typeof r.sessionId !== "string" || !r.sessionId) return undefined;
  if (typeof r.month !== "string" || !/^\d{4}-\d{2}$/.test(r.month)) return undefined;
  const role = normalizeProfileName(r.role) ?? NEUTRAL_SESSION_PROFILE;
  return {
    sessionId: r.sessionId,
    role,
    month: r.month,
    hadSkillLoad: r.hadSkillLoad === true,
    updatedAt: typeof r.updatedAt === "string" ? r.updatedAt : "",
  };
}

/**
 * Fold raw records into one logical record per sessionId (the upsert
 * semantics): the latest role and month win, `hadSkillLoad` ORs across
 * all occurrences, `updatedAt` keeps the newest timestamp. Pure.
 */
export function foldSessionRecords(records: SkillSessionRecord[]): SkillSessionRecord[] {
  const byId = new Map<string, SkillSessionRecord>();
  for (const rec of records) {
    const prev = byId.get(rec.sessionId);
    byId.set(
      rec.sessionId,
      prev
        ? {
            sessionId: rec.sessionId,
            role: rec.role,
            month: rec.month,
            hadSkillLoad: prev.hadSkillLoad || rec.hadSkillLoad,
            updatedAt: prev.updatedAt > rec.updatedAt ? prev.updatedAt : rec.updatedAt,
          }
        : rec,
    );
  }
  return [...byId.values()];
}

/**
 * Read + fold the store. Missing or unreadable file → empty (never
 * throws); corrupt lines are skipped.
 */
export function readSessionRecords(storePath: string): SkillSessionRecord[] {
  let text: string;
  try {
    text = readFileSync(storePath, "utf-8");
  } catch {
    return []; // missing or unreadable → no records
  }
  const out: SkillSessionRecord[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = normalizeRecord(JSON.parse(trimmed));
      if (rec) out.push(rec);
    } catch {
      // torn or corrupt line — skip
    }
  }
  return out;
}

/** Append one adoption record (see appendLine for the failure contract). */
export function appendSessionRecord(record: SkillSessionRecord, storePath: string): boolean {
  return appendLine(record, storePath);
}

/**
 * Write the session's start record (hadSkillLoad=false) exactly once per
 * session — the denominator of the adoption rate. Later writes for the
 * same session only ever flip the flag upward (see fold semantics).
 */
export function recordSessionStart(ctx: ExtensionContext, storePath?: string): void {
  try {
    const sess = resolveSession(ctx);
    if (!sess) return;
    const state = getSessionRecordState(ctx);
    if (state.startRecorded) return;
    const ok = appendSessionRecord(
      {
        sessionId: sess.sessionId,
        role: getSessionProfile(ctx).name,
        month: monthOf(new Date()),
        hadSkillLoad: false,
        updatedAt: new Date().toISOString(),
      },
      storePath ?? getSkillsSessionsFilePath(),
    );
    if (ok) state.startRecorded = true;
  } catch (err) {
    reportRecordFailure(err);
  }
}

/**
 * Append a hadSkillLoad=true record after a DETECTED SKILL.md read (the
 * numerator of the adoption rate). Claims must NOT route here.
 */
export function recordSessionSkillLoad(ctx: ExtensionContext, storePath?: string): void {
  try {
    const sess = resolveSession(ctx);
    if (!sess) return;
    appendSessionRecord(
      {
        sessionId: sess.sessionId,
        role: getSessionProfile(ctx).name,
        month: monthOf(new Date()),
        hadSkillLoad: true,
        updatedAt: new Date().toISOString(),
      },
      storePath ?? getSkillsSessionsFilePath(),
    );
  } catch (err) {
    reportRecordFailure(err);
  }
}

/** Adoption numbers for one profile in one month. */
export interface ProfileAdoption {
  /** Sessions active in the month (records with a turn). */
  sessions: number;
  /** Of those, sessions with at least one detected skill load. */
  sessionsWithLoad: number;
  /** sessionsWithLoad / sessions, rounded to 2 decimals; 0 when no sessions. */
  adoptionRate: number;
}

/** current month first, then the two previous — month → profile name → numbers. */
export type MonthlyAdoptionRollup = Record<string, Record<string, ProfileAdoption>>;

/**
 * Compute the monthly adoption rollup for the current + previous 2
 * months, keyed by session profile name. Pure (given records + now).
 * Sessions recorded before the rollup existed simply don't exist in the
 * store — the rollup starts from deployment and deliberately undercounts
 * rather than estimating history. The neutral profile stays out: it is
 * the "no profile configured" bucket, not an adoption target.
 *
 * Profile buckets are staged in a Map and copied out at the end, so a
 * profile named like an Object.prototype member (e.g. "constructor")
 * cannot corrupt the rollup.
 */
export function computeMonthlyRollup(
  records: SkillSessionRecord[],
  now: Date = new Date(),
): MonthlyAdoptionRollup {
  const months = [0, 1, 2].map((i) => monthOf(new Date(now.getFullYear(), now.getMonth() - i, 1)));
  const bucketsByMonth = new Map<string, Map<string, ProfileAdoption>>();
  for (const month of months) bucketsByMonth.set(month, new Map());
  for (const rec of foldSessionRecords(records)) {
    const monthBuckets = bucketsByMonth.get(rec.month);
    if (!monthBuckets) continue; // outside the 3-month window
    if (rec.role === NEUTRAL_SESSION_PROFILE) continue; // neutral excluded from the rollup
    let bucket = monthBuckets.get(rec.role);
    if (!bucket) {
      bucket = { sessions: 0, sessionsWithLoad: 0, adoptionRate: 0 };
      monthBuckets.set(rec.role, bucket);
    }
    bucket.sessions++;
    if (rec.hadSkillLoad) bucket.sessionsWithLoad++;
  }
  const rollup: MonthlyAdoptionRollup = {};
  for (const month of months) {
    const monthRollup: Record<string, ProfileAdoption> = {};
    for (const [name, bucket] of bucketsByMonth.get(month)!) {
      bucket.adoptionRate =
        bucket.sessions > 0
          ? Math.round((bucket.sessionsWithLoad / bucket.sessions) * 100) / 100
          : 0;
      monthRollup[name] = bucket;
    }
    rollup[month] = monthRollup;
  }
  return rollup;
}

/** Read the store and compute the rollup (store path injectable for tests). */
export function getMonthlyAdoptionRollup(
  options: { now?: Date; storePath?: string } = {},
): MonthlyAdoptionRollup {
  let storePath: string;
  try {
    storePath = options.storePath ?? getSkillsSessionsFilePath();
  } catch (err) {
    // Reader: a refused path (no absolute braid root) is a miss, not a throw.
    reportRecordFailure(err);
    return {};
  }
  return computeMonthlyRollup(readSessionRecords(storePath), options.now);
}
