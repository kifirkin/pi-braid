/**
 * check-journal schema: the constants that decide whether a journal line is
 * admissible, the rows the checker is told to excuse, and the stamp test
 * shared by the field check and the digest.
 */
// ── The schema this checker enforces ──────────────────────────────────────
//
// Spelled out again rather than imported from the writer: an instrument that
// shares the producer's parser can only find the mistakes the parser already
// knows about. Where the two disagree, this file is the one that decides
// whether a line is admissible, and the disagreement is a bug worth seeing.

export const KINDS = new Set(["intent", "decision", "outcome", "constraint", "seat"]);
export const STATUSES = new Set(["open", "waiting", "blocked", "done", "dropped", "superseded"]);
export const OPEN_STATUSES = new Set(["open", "waiting", "blocked"]);
/** The kinds that may name when they stop applying: the two that describe a
 *  window rather than a fact that already happened. */
export const EXPIRY_KINDS = new Set(["intent", "constraint"]);
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
export const SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const PATH_LIKE = /^[\w.@/-]+\.(?:ts|mts|cts|tsx|js|mjs|cjs|jsx|json|jsonl|md|sh|ya?ml|toml|txt|py)$/;

/** One test for both stamps the schema carries: the shape the writer emits and
 *  a value `Date` can read. */
export const isStamp = (value) =>
  typeof value === "string" && ISO_UTC.test(value) && !Number.isNaN(Date.parse(value));

// ── The rows already in the journal that break this schema ────────────────
//
// The journal is appended to, never rewritten: a line written under an older
// schema stays exactly as it was written, and a correction is a later entry that
// says so. Five such rows are in the live project journal. Each names one seq and
// the class it is about, and a run reports those as DECLARED rather than as
// findings; every other problem still fails it.
//
// The list is data, not a switch: a row excuses one class on one seq, so a second
// problem on the same entry, or the same class on another entry, is reported and
// counted. A declaration that stops matching anything is visible as a falling
// count in the instrument line, not as silence.
export const DECLARED_LEGACY = [
  {
    seq: 252,
    shape: "FIELDS",
    why: "an outcome whose subject runs past the 64-character slug the schema now caps",
  },
  {
    seq: 253,
    shape: "EVIDENCE",
    why: "an outcome closed with no evidence and without the unverified flag that would say so",
  },
  {
    seq: 281,
    shape: "FIELDS",
    why: 'an outcome carrying a reason, a field the schema admits on a decision only',
  },
  {
    seq: 282,
    shape: "FIELDS",
    why: 'an entry of kind "finding", which the writer no longer emits',
  },
  {
    seq: 285,
    shape: "FIELDS",
    why: "a decision written before the writer required a reason",
  },
  {
    seq: 300,
    shape: "FIELDS",
    why: "an entry of a kind the writer no longer emits",
  },
  {
    seq: 301,
    shape: "FIELDS",
    why: "an entry of a kind the writer no longer emits",
  },
  {
    seq: 302,
    shape: "FIELDS",
    why: 'an entry of kind "release", which the writer no longer emits',
  },
  {
    seq: 333,
    shape: "ABSENT",
    why: "a closure recorded in the wrong tree, citing a path that only the orchestrator checkout carries; the closure was re-recorded where that path resolves, and this journal is append-only",
  },
];
