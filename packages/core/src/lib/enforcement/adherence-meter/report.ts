/**
 * Adherence meter owner report: the report types, the current-session plus
 * rolling last-k-sessions build (`buildAdherenceReport`), and the append-only
 * JSONL write (`writeAdherenceReport`).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createLogger } from "../../core/logger.js";
import {
  ADHERENCE_ESCALATION_BUDGET_PER_SESSION,
  ADHERENCE_REPORT_SCHEMA,
  ADHERENCE_ROLLING_K,
  ADHERENCE_SCAN_MAX_TOTAL_BYTES,
  adherenceReportPath,
} from "./constants.js";
import {
  activeBranchEntries,
  aggregateRuleAdherence,
  fileMtimeMs,
  fileSizeBytes,
  listSiblingSessionFiles,
  readSessionEntriesFromFile,
  sessionIdOf,
  type RuleAdherence,
} from "./reading.js";
import { createEscalationState, ruleHolds, type AdherenceEscalationState } from "./escalation.js";

const log = createLogger("adherence-meter");

// ── Report ──────────────────────────────────────────────────────────────────

export interface AdherenceHistoryEntry {
  sessionId: string;
  endedAt: number;
  deliveries: number;
  repeats: number;
  held: boolean;
}

export interface AdherenceRuleReport {
  rule: string;
  source: string;
  signal: string;
  /** Current-session counts. */
  deliveries: number;
  repeats: number;
  suppressions: number;
  held: boolean;
  /** Rungs fired for this rule this session. */
  escalations: number;
  /** Oldest → newest; the last entry is the current session. */
  history: AdherenceHistoryEntry[];
}

export interface AdherenceReport {
  schema: string;
  generatedAt: string;
  k: number;
  session: { id: string; file: string; cwd: string };
  rules: AdherenceRuleReport[];
  violations: Array<{ rule: string; count: number }>;
  escalation: { fired: number; budget: number; terminal: boolean };
  notes: string[];
}

export interface AdherenceSessionInput {
  /** Current-session entries; branch-walked internally. */
  entries: readonly unknown[];
  sessionId: string;
  sessionFile: string;
  cwd?: string;
  escalation?: AdherenceEscalationState;
}

export interface AdherenceReportDeps {
  now?: () => number;
  /** Report directory override (fixtures); defaults to `adherenceDir()`. */
  reportDir?: string;
  /** Rolling-window size (current session included). */
  k?: number;
  readFile?: (file: string) => string;
  writeFile?: (file: string, data: string) => void;
  mkdirp?: (dir: string) => void;
  readDir?: (dir: string) => string[];
}

/**
 * Build the owner-facing report: current-session per-rule counts plus the
 * `did rule R hold in each of the last k sessions` view. The prior sessions
 * are read from the current session's directory (same project), newest first,
 * each branch-walked — the JSONL stays the single source of truth, no ledger.
 */
export function buildAdherenceReport(
  input: AdherenceSessionInput,
  deps: AdherenceReportDeps = {},
): AdherenceReport {
  const now = deps.now ?? Date.now;
  const k = Math.max(1, deps.k ?? ADHERENCE_ROLLING_K);
  const notes: string[] = [];

  const currentRules = aggregateRuleAdherence(activeBranchEntries(input.entries));

  interface PriorSession {
    sessionId: string;
    endedAt: number;
    file: string;
    rules: Map<string, RuleAdherence>;
  }
  const priorSessions: PriorSession[] = [];
  if (input.sessionFile) {
    const siblings = listSiblingSessionFiles(input.sessionFile, deps.readDir);
    let scannedBytes = 0;
    for (const file of siblings.slice(0, k - 1)) {
      const size = fileSizeBytes(file);
      if (scannedBytes + size > ADHERENCE_SCAN_MAX_TOTAL_BYTES) {
        notes.push(
          `rolling view bounded: ${scannedBytes} bytes scanned of a ${ADHERENCE_SCAN_MAX_TOTAL_BYTES}-byte budget`,
        );
        break;
      }
      scannedBytes += size;
      const entries = readSessionEntriesFromFile(file, deps.readFile);
      const rules = aggregateRuleAdherence(activeBranchEntries(entries));
      priorSessions.push({
        sessionId: sessionIdOf(file, entries),
        endedAt: fileMtimeMs(file),
        file,
        rules: new Map(rules.map((r) => [r.rule, r])),
      });
    }
    if (priorSessions.length < k - 1) {
      notes.push(
        `rolling view: ${priorSessions.length} prior session(s) available (k=${k}, current included)`,
      );
    }
  } else {
    notes.push("rolling view unavailable: no session file");
  }
  // End-time order, filename as a deterministic tiebreak.
  priorSessions.sort((a, b) => a.endedAt - b.endedAt || a.file.localeCompare(b.file));

  // Union of rules seen in the window; current-session rows keep their counts.
  const rows = new Map<string, AdherenceRuleReport>();
  const ensureRow = (rule: string, r?: RuleAdherence): AdherenceRuleReport => {
    let row = rows.get(rule);
    if (!row) {
      row = {
        rule,
        source: r?.source ?? rule.split("::")[0] ?? "",
        signal: r?.signal ?? "",
        deliveries: 0,
        repeats: 0,
        suppressions: 0,
        held: true,
        escalations: input.escalation?.rules[rule]?.rung ?? 0,
        history: [],
      };
      rows.set(rule, row);
    }
    return row;
  };
  for (const r of currentRules) {
    const row = ensureRow(r.rule, r);
    row.deliveries = r.deliveries;
    row.repeats = r.repeats;
    row.suppressions = r.suppressions;
    row.held = ruleHolds(r.repeats);
  }
  for (const s of priorSessions) {
    for (const r of s.rules.values()) ensureRow(r.rule, r);
  }
  for (const row of rows.values()) {
    for (const s of priorSessions) {
      const r = s.rules.get(row.rule);
      row.history.push({
        sessionId: s.sessionId,
        endedAt: s.endedAt,
        deliveries: r?.deliveries ?? 0,
        repeats: r?.repeats ?? 0,
        held: ruleHolds(r?.repeats ?? 0),
      });
    }
    row.history.push({
      sessionId: input.sessionId,
      endedAt: now(),
      deliveries: row.deliveries,
      repeats: row.repeats,
      held: row.held,
    });
  }

  const state = input.escalation ?? createEscalationState();
  const rules = [...rows.values()].sort(
    (a, b) =>
      b.deliveries + b.suppressions - (a.deliveries + a.suppressions) ||
      a.rule.localeCompare(b.rule),
  );
  const violations = Object.entries(state.violations)
    .map(([rule, count]) => ({ rule, count }))
    .sort((a, b) => b.count - a.count || a.rule.localeCompare(b.rule));
  notes.push("violations: current session only, in-process; not joined to rule keys");

  return {
    schema: ADHERENCE_REPORT_SCHEMA,
    generatedAt: new Date(now()).toISOString(),
    k,
    session: { id: input.sessionId, file: input.sessionFile, cwd: input.cwd ?? "" },
    rules,
    violations,
    escalation: {
      fired: state.total,
      budget: ADHERENCE_ESCALATION_BUDGET_PER_SESSION,
      terminal: state.total >= ADHERENCE_ESCALATION_BUDGET_PER_SESSION,
    },
    notes,
  };
}

export type AdherenceWriteResult =
  | { ok: true; path: string; report: AdherenceReport }
  | { ok: false; error: string };

/**
 * Build + append the report as one JSONL line. Best-effort by contract: a
 * report failure must never break session shutdown, so every error comes back
 * as `{ok:false}`.
 *
 * Append-only on purpose: concurrent sessions (multiple pi panes are the
 * norm) each end and write their own line; a rewritten single JSON would let
 * the last writer clobber the others. The latest line is the latest report.
 */
export function writeAdherenceReport(
  input: AdherenceSessionInput,
  deps: AdherenceReportDeps = {},
): AdherenceWriteResult {
  try {
    const report = buildAdherenceReport(input, deps);
    const file = adherenceReportPath(deps.reportDir);
    const mkdirp = deps.mkdirp ?? ((dir: string) => fs.mkdirSync(dir, { recursive: true }));
    const writeFile = deps.writeFile ?? ((f: string, d: string) => fs.appendFileSync(f, d));
    mkdirp(path.dirname(file));
    writeFile(file, JSON.stringify(report) + "\n");
    return { ok: true, path: file, report };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log.debug(`[adherence] report write failed: ${msg}`);
    return { ok: false, error: msg };
  }
}
