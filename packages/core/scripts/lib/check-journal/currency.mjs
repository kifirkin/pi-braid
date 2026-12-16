/**
 * check-journal currency: the newest-outcome reading, successor journal
 * resolution, the project-journal census and the currency comparison.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/** Newest timestamp in the outcomes log. A line that does not parse is the
 *  other file's finding, not this one's: skip it and let the log's own gates
 *  speak, rather than failing currency on a shape this program does not own. */
export function newestOutcomeAt(outcomesFile) {
  if (!existsSync(outcomesFile)) return null;
  let newest = null;
  for (const line of readFileSync(outcomesFile, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const at = JSON.parse(line).at;
      if (typeof at !== "string" || Number.isNaN(Date.parse(at))) continue;
      if (newest === null || Date.parse(at) > Date.parse(newest)) newest = at;
    } catch {
      /* the outcomes log has its own gate */
    }
  }
  return newest;
}

/** Newest entry in one journal file, read the way the live file is: an
 *  unparseable line is skipped rather than adjudicated, because a successor's
 *  shape is its own run's finding. */
export function newestIn(file) {
  let newest = null;
  try {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        const when = Date.parse(entry?.at);
        if (Number.isNaN(when)) continue;
        if (newest === null || when > Date.parse(newest.at)) newest = entry;
      } catch {
        /* see above */
      }
    }
  } catch {
    return null;
  }
  return newest;
}

// A journal that stopped because the record continues elsewhere. The schema
// carries no successor field, so the pointer is an evidence reference whose
// last component is a journal file name: the one place an entry can already
// record a path. It is read, opened and measured, never interpreted - the
// checker needs a file it can count entries in, not a sentence to believe.
// The live name and the rotated one are the two names a journal has, and the
// rotated half is the helper's constant rather than a second spelling of it.
const LIVE_JOURNAL_NAME = /^journal\.jsonl$/;

export function namesAJournal(value, rotatedName) {
  const name = basename(value);
  return LIVE_JOURNAL_NAME.test(name) || rotatedName.test(name);
}

export function successorOf(entry, journalFile, rotatedName) {
  if (!entry || !Array.isArray(entry.evidence)) return null;
  for (const reference of entry.evidence) {
    if (typeof reference !== "string") continue;
    const value = reference.trim();
    if (!value || /\s/.test(value)) continue;
    if (!namesAJournal(value, rotatedName)) continue;
    const full = value.startsWith("~")
      ? join(homedir(), value.slice(1))
      : value.startsWith("/")
        ? value
        : resolve(dirname(journalFile), value);
    // A pointer at the live file names no move.
    return resolve(full) === resolve(journalFile) ? null : full;
  }
  return null;
}

/** Every project journal under the journal root: one child directory per
 *  project, each holding a live journal file. The directory is the registry
 *  the writer already uses, so no project name is spelled here. */
export function projectJournals(journalRoot, liveName) {
  let children;
  try {
    children = readdirSync(journalRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const child of children) {
    if (!child.isDirectory()) continue;
    const file = join(journalRoot, child.name, liveName);
    if (existsSync(file)) files.push(file);
  }
  return files;
}

/** The newest entry of one project journal, across its live file and every
 *  rotated sibling: rotation moves a prefix, so the live file can be empty
 *  while the chain still holds the newest entry. */
export function newestOfJournal(file, rotatedFiles) {
  let newest = newestIn(file);
  for (const sibling of rotatedFiles(file)) {
    const candidate = newestIn(sibling);
    if (candidate === null) continue;
    if (newest === null || Date.parse(candidate.at) > Date.parse(newest.at)) newest = candidate;
  }
  return newest;
}

/** Compare the newest outcome against every journal that can cover it. */
export function readCurrency({
  entries,
  journalFile,
  outcomesFile,
  journalRoot,
  liveName,
  rotatedName,
  rotatedFiles,
  finding,
  warning,
}) {
  const newestEntry = entries.reduce((best, item) => {
    const when = Date.parse(item.entry.at);
    if (Number.isNaN(when)) return best;
    return best === null || when > Date.parse(best.at) ? item.entry : best;
  }, null);
  const successor = newestEntry === null ? null : successorOf(newestEntry, journalFile, rotatedName);
  const successorNewest = successor === null ? null : newestIn(successor);
  if (successor !== null) {
    warning(
      "MOVED",
      `${newestEntry.seq} records the move to ${successor}, whose newest entry is ` +
        (successorNewest === null
          ? "absent or unreadable"
          : `seq ${successorNewest.seq} at ${successorNewest.at}`),
    );
  }

  // The outcome log is machine-wide, so the journal that can answer for one is
  // any project's, not only this run's. This run's own journal is read first, so
  // an exact tie between two equally new journals is reported here rather than
  // in another project: silence on a tie would lose the finding in both.
  const census = [];
  const censusFiles = new Set();
  function addCensus(file, newest) {
    const full = resolve(file);
    if (censusFiles.has(full)) return;
    censusFiles.add(full);
    census.push({ file: full, newest });
  }
  addCensus(journalFile, newestEntry);
  for (const file of projectJournals(journalRoot, liveName)) {
    if (censusFiles.has(resolve(file))) continue;
    addCensus(file, newestOfJournal(file, rotatedFiles));
  }
  if (successor !== null) addCensus(successor, successorNewest);
  const newestJournal = census.reduce(
    (best, item) =>
      item.newest !== null &&
      (best === null || Date.parse(item.newest.at) > Date.parse(best.newest.at))
        ? item
        : best,
    null,
  );
  const ownJournal = resolve(journalFile);
  const searched = census.filter((item) => existsSync(item.file)).length;
  const censusNote =
    `; searched ${searched} journal${searched === 1 ? "" : "s"}, newest ` +
    (newestJournal === null
      ? "none"
      : `ends seq ${newestJournal.newest.seq} at ${newestJournal.newest.at}`);

  /** The journal that covers an outcome: one holding an entry at or after it.
   *  The closest such entry wins, because it is the one most likely written for
   *  the outcome rather than for later work. */
  function coveringJournal(outcome) {
    let covering = null;
    for (const item of census) {
      if (item.newest === null) continue;
      if (Date.parse(item.newest.at) < Date.parse(outcome)) continue;
      if (covering === null || Date.parse(item.newest.at) < Date.parse(covering.newest.at)) {
        covering = item;
      }
    }
    return covering;
  }

  const newestOutcome = newestOutcomeAt(outcomesFile);
  if (newestOutcome !== null) {
    const covering = coveringJournal(newestOutcome);
    if (covering !== null) {
      // An outcome this run's own journal covers needs no line: the summary
      // already reports it current. One covered elsewhere is named, because a
      // seat reading a green run should know which journal answered for it.
      if (covering.file !== ownJournal) {
        warning(
          "COVERED",
          `outcome appended ${newestOutcome} is covered by ${covering.file}, whose newest entry is seq ${covering.newest.seq} at ${covering.newest.at}`,
        );
      }
    } else if (newestJournal !== null && newestJournal.file !== ownJournal) {
      // No journal covers it: attribute it to the newest one, so one run reports
      // the finding and every other names where it was attributed.
      warning(
        "ATTRIBUTED",
        `outcome appended ${newestOutcome} is attributed to ${newestJournal.file}, whose newest entry is seq ${newestJournal.newest.seq} at ${newestJournal.newest.at}`,
      );
    } else if (newestEntry === null) {
      finding(
        "STALE:",
        `outcome appended ${newestOutcome} with no journal entry (journal empty)${censusNote}`,
      );
    } else {
      finding(
        "STALE:",
        successorNewest === null
          ? `outcome appended ${newestOutcome} with no journal entry since seq ${newestEntry.seq} at ${newestEntry.at}${censusNote}`
          : `outcome appended ${newestOutcome} with no journal entry since seq ${newestEntry.seq} at ${newestEntry.at} or in ${successor}, whose newest is seq ${successorNewest.seq} at ${successorNewest.at}${censusNote}`,
      );
    }
  }
  return { newestOutcome, searched };
}
