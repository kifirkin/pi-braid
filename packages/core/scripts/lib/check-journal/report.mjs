/**
 * check-journal report: the subject table, the declared-legacy split and the
 * instrument line, with the digest and default summary exit branches.
 */

import { DECLARED_LEGACY, OPEN_STATUSES, isStamp } from "./schema.mjs";

export function emitReport({
  entries,
  problems,
  warnings,
  digest,
  journalFile,
  newestOutcome,
  searched,
}) {
  // ── Report ────────────────────────────────────────────────────────────────

  const bySubject = new Map();
  for (const { entry } of entries) {
    if (typeof entry.subject !== "string") continue;
    const list = bySubject.get(entry.subject) ?? [];
    list.push(entry);
    bySubject.set(entry.subject, list);
  }

  // Derived status: a subject reads as its newest status-bearing entry, and an
  // entry named by any later `supersedes` reads as superseded whatever its own
  // field says. That derivation is what lets a replacement line change a
  // subject's meaning without a byte of the earlier line being rewritten. A
  // decision or an outcome carries no status by schema, so it explains a subject
  // without closing it; closure is a new status line on the same subject.
  const supersededSeqs = new Set();
  for (const { entry } of entries) {
    if (Number.isInteger(entry.supersedes)) supersededSeqs.add(entry.supersedes);
  }

  function derivedStatus(list) {
    let carrier = null;
    for (const candidate of list) if (typeof candidate.status === "string") carrier = candidate;
    if (!carrier) return null;
    return supersededSeqs.has(carrier.seq) ? "superseded" : carrier.status;
  }

  // ── Report ────────────────────────────────────────────────────────────────

  /** Class of one finding line: the token that names its shape. */
  function classOf(line) {
    return line.split(/[:\s]/, 1)[0];
  }

  const CENSUS = ["ABSENT", "UNRESOLVED", "ROTATED", "DANGLING", "ELSEWHERE"];

  /** The seq a problem is about, or null when it is about no single entry.
   *
   * Two shapes reach here. A field problem names the line it was found on, which
   * this run can map back through the entries it parsed; every other class names
   * the seq it is about. A line that does not parse and an archive boundary name
   * neither, so neither can be declared: there is no row to name. A problem about
   * two entries is attributed to the first seq it names, which is the entry the
   * finding is reported under. */
  function attributedSeq(line) {
    const byLine = /^FIELDS line (\d+):/.exec(line);
    if (byLine) {
      const found = entries.find((item) => item.line === Number(byLine[1]));
      return found === undefined ? null : Number(found.entry.seq);
    }
    const named = /(?:^|[ :])seq (\d+)/.exec(line);
    return named === null ? null : Number(named[1]);
  }

  /** The problems split into the ones a declared row excuses and the ones that
   *  fail the run. The class has to match as well as the seq: a declared entry that
   *  acquires a different problem is a line somebody edited, and editing a journal
   *  is not how its record changes. */
  const excused = [];
  const failing = [];
  for (const line of problems) {
    const seq = attributedSeq(line);
    const row =
      seq === null
        ? undefined
        : DECLARED_LEGACY.find((candidate) => candidate.seq === seq && candidate.shape === classOf(line));
    if (row === undefined) failing.push(line);
    else excused.push({ line, row });
  }

  /** The instrument line every run ends with. The four classes this reading is
   *  about are counted by name; everything else is counted together, so no
   *  finding goes uncounted by being unlisted and two runs compare directly. The
   *  declared count is part of it for the same reason: a declaration that stops
   *  matching shows up as a falling number rather than as a quiet run. */
  function instrumentLine() {
    const counts = new Map();
    for (const line of [...problems, ...warnings]) {
      const name = classOf(line);
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const named = CENSUS.map((name) => `${name} ${counts.get(name) ?? 0}`).join(", ");
    const other = (lines) => lines.filter((line) => !CENSUS.includes(classOf(line))).length;
    const declared =
      DECLARED_LEGACY.length === 0 ? "" : `; declared ${excused.length} of ${DECLARED_LEGACY.length}`;
    return `findings: ${named}; other problems ${other(problems)}, other warnings ${other(warnings)}${declared}`;
  }

  function emit(lines) {
    for (const line of lines) process.stdout.write(`${line}\n`);
  }

  /** A declared row is reported, not hidden: it names the seq, the problem and the
   *  reason the row was written that way. */
  function emitDeclared() {
    for (const { line, row } of excused) {
      process.stdout.write(`DECLARED seq ${row.seq} ${line} (${row.why})\n`);
    }
  }

  if (digest) {
    if (failing.length > 0) {
      emitDeclared();
      emit(failing);
      emit(warnings);
      emit([instrumentLine()]);
      process.exit(2);
    }
    emitDeclared();
    emit(warnings);
    process.stdout.write(
      `journal ${journalFile}: ${entries.length} entr${entries.length === 1 ? "y" : "ies"}, ` +
        `${bySubject.size} subject${bySubject.size === 1 ? "" : "s"}\n`,
    );
    for (const [subject, list] of bySubject) {
      const status = derivedStatus(list);
      if (!status || !OPEN_STATUSES.has(status)) continue;
      const carrier = list.filter((candidate) => typeof candidate.status === "string").at(-1);
      // An intention whose window closed before this reading is not open work: the
      // checker already reads a past stamp as a line that aged where it sits, and a
      // digest that still called it open would be a second opinion about the same
      // file. A live window is printed with the intention, because when it closes is
      // part of what a successor has to act on.
      if (isStamp(carrier.expires_at) && Date.parse(carrier.expires_at) <= Date.now()) continue;
      const window = isStamp(carrier.expires_at) ? ` (expires ${carrier.expires_at})` : "";
      process.stdout.write(
        `#${carrier.seq} ${carrier.kind}/${status} ${subject}: ${carrier.text}${window}\n`,
      );
      const decision = list.filter((candidate) => candidate.kind === "decision").at(-1);
      if (decision) {
        process.stdout.write(`  decision #${decision.seq}: ${decision.text} (because: ${decision.reason})\n`);
      }
    }
    emit([instrumentLine()]);
    process.exit(0);
  }

  if (failing.length > 0) {
    emitDeclared();
    emit(failing);
    emit(warnings);
    emit([instrumentLine()]);
    process.exit(2);
  }

  emitDeclared();
  emit(warnings);
  const maxSeq = entries.reduce((max, item) => Math.max(max, item.entry.seq ?? 0), 0);
  process.stdout.write(
    `journal ${journalFile}: ${entries.length} entr${entries.length === 1 ? "y" : "ies"}, ` +
      `seq to ${maxSeq}, ${bySubject.size} subject${bySubject.size === 1 ? "" : "s"}; ` +
      `outcomes ${newestOutcome === null ? "absent" : `current as of ${newestOutcome} (${searched} journals read)`}\n`,
  );
  emit([instrumentLine()]);
  process.exit(0);
}
