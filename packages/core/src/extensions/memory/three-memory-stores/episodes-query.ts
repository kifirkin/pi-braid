/**
 * Episode recall query: what a turn asks of the episode store.
 *
 * Owns the solution provenance label (`solutionLabel`), the subject-term
 * extractor and its filler list (`subjectTermsFromPrompt`), and the one query
 * shape episodic and semantic recall share (`buildRecallQuery`).
 */

import { subjectWordExclusions } from "../../../lib/memory/subject-word-sets.js";

/**
 * What the episode's solution field actually is, as a label.
 *
 * `repairFromToolSequence` fills a dead solution field with the tools that ran
 * (write-quality.ts), so a stored "solution" is sometimes a record of the run
 * rather than an answer. Labelling it `Solution:` asserts the entry answered
 * something it did not; the reader is handed a step log and told it is a
 * finding. One home for the label, because two renderers print it.
 */
export function solutionLabel(solution: string | undefined): "Solution" | "Steps" {
  return /^Ran: /.test(String(solution ?? "").trim()) ? "Steps" : "Solution";
}

/** How many subject terms a recall query may carry. */
export const RECALL_SUBJECT_TERM_LIMIT = 6;

/**
 * Words that appear in nearly every prompt braid receives, so they name the
 * furniture of a brief (its gates, its paths, its own headings) rather than the
 * subject the turn is about. A subject term drawn from this list matches every
 * episode and decides nothing.
 *
 * Vocabularies owned by another domain are not repeated here: an owner
 * contributes its words to the shared registry
 * (`lib/memory/subject-word-sets.ts`) when it starts, and this module asks the
 * registry for the union at the point of use. One list, no copy to drift from
 * it, and no import of the owning extension. Registration is optional, so a
 * process whose contributors never started has none of their words and treats
 * them as eligible terms.
 */
export const SUBJECT_TERM_FILLER: ReadonlySet<string> = new Set([
  "brief",
  "briefs",
  "report",
  "reports",
  "read",
  "write",
  "writes",
  "only",
  "readonly",
  "file",
  "files",
  "test",
  "tests",
  "run",
  "runs",
  "node",
  "npm",
  "main",
  "repo",
  "repository",
  "branch",
  "worktree",
  "commit",
  "push",
  "path",
  "paths",
  "task",
  "tasks",
  "session",
  "sessions",
  "spec",
  "impl",
  "verify",
  "audit",
  "gate",
  "gates",
  "package",
  "packages",
  "core",
  "src",
  "lib",
  "docs",
  "scripts",
  "index",
  "type",
  "types",
  "version",
  "final",
  "message",
  "result",
  "block",
  "json",
  "list",
  "call",
  "before",
  "after",
  "first",
  "must",
  "never",
  "then",
  "with",
  "that",
  "this",
  "from",
  "your",
  "you",
  "into",
  "when",
  "what",
  "which",
]);

/**
 * The prompt with every path reduced to its last segment.
 *
 * A directory name is the filesystem's word, and every prompt carries the same
 * ones; the basename often is the subject (a brief's name, a module, a
 * fixture). Keeping the basename and dropping the directory keeps the subject
 * and loses the furniture.
 */
function withoutPathDirectoryNames(prompt: string): string {
  return String(prompt ?? "")
    .split(/\s+/)
    .map((word) => {
      const cleaned = word.replace(/[),.;:'"`\]]+$/g, "");
      if (!cleaned.includes("/")) return word;
      const base = cleaned.split("/").filter(Boolean).pop() ?? "";
      return base ? word.replace(cleaned, base) : word;
    })
    .join(" ");
}

/**
 * The subject of a turn, as query terms.
 *
 * A recall answers a turn, so the terms it may be justified by are the ones
 * the turn names: hyphenated names (a subsystem, a document, a defect with a
 * compound name) and long words first, since those are the tokens a past
 * session's episode is likely to have written down as well. Filler (see
 * SUBJECT_TERM_FILLER) is dropped because it matches everything.
 *
 * Returned in prompt order so the query reads as the turn does; the caller
 * only ever concatenates it.
 */
export function subjectTermsFromPrompt(
  prompt: string,
  limit: number = RECALL_SUBJECT_TERM_LIMIT,
): string[] {
  const seen = new Set<string>();
  const excluded = subjectWordExclusions();
  const candidates: Array<{ term: string; order: number }> = [];
  const words = withoutPathDirectoryNames(prompt)
    .toLowerCase()
    .split(/[^\p{L}\p{N}-]+/u)
    .filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const word = words[i].replace(/^-+|-+$/g, "");
    if (word.length < 4) continue;
    if (SUBJECT_TERM_FILLER.has(word) || excluded.has(word)) continue;
    if (word.includes("-") && word.length < 5) continue;
    if (seen.has(word)) continue;
    seen.add(word);
    candidates.push({ term: word, order: i });
  }
  const ranked = [...candidates]
    .sort((a, b) => {
      const score = (c: { term: string }) => c.term.length + (c.term.includes("-") ? 8 : 0);
      const diff = score(b) - score(a);
      return diff !== 0 ? diff : a.order - b.order;
    })
    .slice(0, limit);
  const terms: string[] = [];
  for (const candidate of ranked.sort((a, b) => a.order - b.order)) {
    terms.push(candidate.term);
    // A long compound names both the subject and when it was filed (a brief's
    // file name): its head is what a past session wrote down, its tail dates
    // the filing. The head goes in as a term of its own so the recall can match
    // the thing rather than only the filing.
    const parts = candidate.term.split("-").filter(Boolean);
    if (parts.length >= 3) {
      const head = `${parts[0]}-${parts[1]}`;
      if (head.length >= 5 && !terms.includes(head)) terms.push(head);
    }
  }
  return terms.slice(0, limit + 2);
}

/**
 * The query one recall runs: the turn's subject, then the task class the tool
 * history grouped the work into.
 *
 * One home for the shape, because both episodic and semantic recall are asked
 * the same question - "what do we know about what this turn is doing" - and two
 * formatters produced two different questions for the same turn: a string of
 * tool-class words ("command_execution task pattern") that names no subject at
 * all. The class stays in the query because a turn's tools do date the work it
 * belongs to; it is just no longer the whole question.
 */
export function buildRecallQuery(taskClass: string, subjectTerms: readonly string[] = []): string {
  const subject = subjectTerms.slice(0, RECALL_SUBJECT_TERM_LIMIT).join(" ");
  return `${subject} ${taskClass}`.trim().replace(/\s+/g, " ");
}
