/**
 * Applicability records: one verdict row per applicable skill, plus one
 * census row per session carrying the session's share of the count.
 */

import { readFileSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSkillsSessionsFilePath } from "../../../../lib/config/braid-paths.js";
import {
  NEUTRAL_SESSION_PROFILE,
  normalizeProfileName,
} from "../../../../lib/config/session-profiles.js";
import { appendLine, applicabilityBase, reportRecordFailure, resolveSession } from "./store.js";

// Applicability records (the verdict kind)

/**
 * One phrase a verdict stood on, with the section of the skill's file that
 * declared it. Historical rows keep this shape; the field is named after what
 * the writers put here, and a later writer may record any quoted clause.
 */
export interface ApplicabilityEvidence {
  phrase: string;
  source?: "frontmatter" | "heading" | "description";
}

/** One skill's verdict after folding its rows. */
export interface SkillApplicabilityVerdict {
  name: string;
  verdict: "read" | "ignored";
  evidence: ApplicabilityEvidence[];
}

/** Evidence rows kept per skill: enough to review, bounded like every other surface. */
export const MAX_APPLICABILITY_EVIDENCE = 4;

/**
 * One skill's applicability verdict for one session.
 *
 * The three classes, as this instrument names them:
 *
 *   not-applicable  the skill's own declared condition did not meet the
 *                   session's task text. Derived, never a row: the census's
 *                   `evaluated` minus the verdict rows. A row per non-match
 *                   would multiply every session's record by the installed
 *                   catalog to say "nothing here".
 *   ignored         the condition held and no detected read followed. This is
 *                   the class the adoption counters cannot express.
 *   read            the condition held and a detected SKILL.md read followed.
 *
 * `undeclared` sits outside all three: those skill files state no condition, so
 * no verdict about them is honest (see applicability.ts).
 */

/** One verdict row: the skill, its class, and the phrases that decided it. */
export interface ApplicabilityVerdictRecord {
  kind: "applicability";
  sessionId: string;
  role: string;
  month: string;
  updatedAt: string;
  /** The skill this row answers for. */
  skill: string;
  /** read | ignored — a row exists only where a condition held. */
  applicability: "read" | "ignored";
  evidence: ApplicabilityEvidence[];
}

/**
 * One session's census row: how much task text was read, how many skills
 * declared a condition, and which ones declared none. Written once per
 * session, so `not-applicable` is derivable without a row per non-match.
 */
export interface ApplicabilityCensusRecord {
  kind: "applicability";
  sessionId: string;
  role: string;
  month: string;
  updatedAt: string;
  /** Characters of task text the first evaluation read. */
  taskChars: number;
  /** Installed skills declaring at least one condition phrase. */
  evaluated: number;
  /** Installed skills whose files declare no condition phrase. */
  undeclared: string[];
}

/**
 * An applicability record. The two shapes share the kind and the session
 * identity, and a reader tells them apart by `skill`: a row with one answers
 * for that skill, a row without one is the session's census. The split is what
 * lets a per-skill record join the sibling compliance record on
 * (sessionId, skill) without either store learning the other's fields.
 */
export type ApplicabilityRecord = ApplicabilityVerdictRecord | ApplicabilityCensusRecord;

/** A session's applicability after folding every record written for it. */
export interface SessionApplicability {
  sessionId: string;
  role: string;
  month: string;
  updatedAt: string;
  /** Characters of task text the census read. */
  taskChars: number;
  /** Skills that declared a condition. */
  evaluated: number;
  /** Skills that declared none — the blind spot, named. */
  undeclared: string[];
  /** One entry per applicable skill, `read` beating `ignored`. */
  verdicts: SkillApplicabilityVerdict[];
  /** The three classes as counts: read + ignored = applicable. */
  classes: { read: number; ignored: number; notApplicable: number };
}

/** One evidence row, normalizing an unknown source to "no source recorded". */
function normalizeEvidence(raw: unknown): ApplicabilityEvidence | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const e = raw as Record<string, unknown>;
  if (typeof e.phrase !== "string" || !e.phrase) return undefined;
  return e.source === "frontmatter" || e.source === "heading" || e.source === "description"
    ? { phrase: e.phrase, source: e.source }
    : { phrase: e.phrase };
}

/**
 * Normalize one raw applicability line; undefined when the line is not one.
 * Field junk is coerced to a safe default rather than trusted, matching the
 * adoption reader's posture.
 */
function normalizeApplicabilityRecord(raw: unknown): ApplicabilityRecord | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (r.kind !== "applicability") return undefined;
  if (typeof r.sessionId !== "string" || !r.sessionId) return undefined;
  if (typeof r.month !== "string" || !/^\d{4}-\d{2}$/.test(r.month)) return undefined;
  const base = {
    kind: "applicability" as const,
    sessionId: r.sessionId,
    role: normalizeProfileName(r.role) ?? NEUTRAL_SESSION_PROFILE,
    month: r.month,
    updatedAt: typeof r.updatedAt === "string" ? r.updatedAt : "",
  };
  if (typeof r.skill === "string" && r.skill) {
    if (r.applicability !== "read" && r.applicability !== "ignored") return undefined;
    const evidence: ApplicabilityEvidence[] = [];
    for (const item of Array.isArray(r.evidence) ? r.evidence : []) {
      const normalized = normalizeEvidence(item);
      if (normalized) evidence.push(normalized);
    }
    return { ...base, skill: r.skill, applicability: r.applicability, evidence };
  }
  const count = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
  return {
    ...base,
    taskChars: count(r.taskChars),
    evaluated: count(r.evaluated),
    undeclared: (Array.isArray(r.undeclared) ? r.undeclared : []).filter(
      (name): name is string => typeof name === "string" && name !== "",
    ),
  };
}

/**
 * Read the applicability records from the store. Missing or unreadable file →
 * empty (never throws); non-applicability and corrupt lines are skipped.
 */
export function readApplicabilityRecords(storePath: string): ApplicabilityRecord[] {
  let text: string;
  try {
    text = readFileSync(storePath, "utf-8");
  } catch {
    return []; // missing or unreadable → no records
  }
  const out: ApplicabilityRecord[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = normalizeApplicabilityRecord(JSON.parse(trimmed));
      if (rec) out.push(rec);
    } catch {
      // torn or corrupt line — skip
    }
  }
  return out;
}

/**
 * Merge two verdicts for the same skill: `read` beats `ignored` (a read is
 * evidence the skill's content reached the session, whatever the turn order
 * was), and the evidence unions by (phrase, source), bounded like every other
 * evidence surface. Pure.
 */
function mergeVerdict(
  current: SkillApplicabilityVerdict | undefined,
  next: SkillApplicabilityVerdict,
): SkillApplicabilityVerdict {
  if (!current) return next;
  const byPhrase = new Map<string, ApplicabilityEvidence>();
  for (const evidence of [...current.evidence, ...next.evidence]) {
    const key = `${evidence.phrase}\u0000${evidence.source ?? ""}`;
    if (!byPhrase.has(key) && byPhrase.size < MAX_APPLICABILITY_EVIDENCE) {
      byPhrase.set(key, evidence);
    }
  }
  return {
    name: next.name,
    verdict: current.verdict === "read" || next.verdict === "read" ? "read" : "ignored",
    evidence: [...byPhrase.values()],
  };
}

/**
 * Fold the store into one logical record per sessionId: the newest census wins
 * the session facts, verdict rows union across writes with `read` beating
 * `ignored`. Pure. The fold is what makes a torn, duplicated or out-of-order
 * append harmless: the record set, not the line order, decides a verdict.
 */
export function foldApplicabilityRecords(records: ApplicabilityRecord[]): SessionApplicability[] {
  const byId = new Map<string, SessionApplicability>();
  const empty = (rec: ApplicabilityRecord): SessionApplicability => ({
    sessionId: rec.sessionId,
    role: rec.role,
    month: rec.month,
    updatedAt: rec.updatedAt,
    taskChars: 0,
    evaluated: 0,
    undeclared: [],
    verdicts: [],
    classes: { read: 0, ignored: 0, notApplicable: 0 },
  });
  for (const rec of records) {
    const prev = byId.get(rec.sessionId) ?? empty(rec);
    // Session facts come from the newest CENSUS row; verdict rows carry no
    // census of their own and must not erase it.
    const newer = rec.updatedAt >= prev.updatedAt;
    const verdicts = new Map(prev.verdicts.map((v) => [v.name, v]));
    if ("skill" in rec) {
      verdicts.set(
        rec.skill,
        mergeVerdict(verdicts.get(rec.skill), {
          name: rec.skill,
          verdict: rec.applicability,
          evidence: rec.evidence,
        }),
      );
    }
    const census = "evaluated" in rec ? (newer ? rec : undefined) : undefined;
    byId.set(rec.sessionId, {
      sessionId: rec.sessionId,
      role: newer ? rec.role : prev.role,
      month: newer ? rec.month : prev.month,
      updatedAt: newer ? rec.updatedAt : prev.updatedAt,
      taskChars: census ? census.taskChars : prev.taskChars,
      evaluated: census ? census.evaluated : prev.evaluated,
      undeclared: census ? census.undeclared : prev.undeclared,
      verdicts: [...verdicts.values()],
      classes: { read: 0, ignored: 0, notApplicable: 0 },
    });
  }
  for (const rec of byId.values()) {
    const read = rec.verdicts.filter((v) => v.verdict === "read").length;
    const ignored = rec.verdicts.length - read;
    rec.classes = { read, ignored, notApplicable: Math.max(0, rec.evaluated - read - ignored) };
  }
  return [...byId.values()];
}

/** Fields a caller supplies for the session's census row. */
export interface ApplicabilityCensusInput {
  taskChars: number;
  evaluated: number;
  undeclared: string[];
}

/**
 * Append the session's census row. Best-effort like every other writer here: a
 * false return means the line did not land, never a thrown turn.
 */
export function recordApplicabilityCensus(
  ctx: ExtensionContext,
  census: ApplicabilityCensusInput,
  storePath?: string,
): boolean {
  try {
    const base = applicabilityBase(ctx);
    if (!base) return false;
    return appendLine(
      { kind: "applicability", ...base, ...census },
      storePath ?? getSkillsSessionsFilePath(),
    );
  } catch (err) {
    reportRecordFailure(err);
    return false;
  }
}

/**
 * Append one skill's verdict row. The same function writes the `read` upgrade:
 * the fold decides, so no line is ever rewritten.
 */
export function recordApplicabilityVerdict(
  ctx: ExtensionContext,
  verdict: { skill: string; applicability: "read" | "ignored"; evidence: ApplicabilityEvidence[] },
  storePath?: string,
): boolean {
  try {
    const base = applicabilityBase(ctx);
    if (!base) return false;
    return appendLine(
      { kind: "applicability", ...base, ...verdict },
      storePath ?? getSkillsSessionsFilePath(),
    );
  } catch (err) {
    reportRecordFailure(err);
    return false;
  }
}

/**
 * The folded applicability record for the context's own session, or undefined
 * when the session wrote none. Reader: a refused path or a torn store is a
 * miss, not a throw.
 */
export function getSessionApplicability(
  ctx: ExtensionContext,
  options: { storePath?: string } = {},
): SessionApplicability | undefined {
  try {
    const sess = resolveSession(ctx);
    if (!sess) return undefined;
    const storePath = options.storePath ?? getSkillsSessionsFilePath();
    return foldApplicabilityRecords(readApplicabilityRecords(storePath)).find(
      (rec) => rec.sessionId === sess.sessionId,
    );
  } catch (err) {
    reportRecordFailure(err);
    return undefined;
  }
}
