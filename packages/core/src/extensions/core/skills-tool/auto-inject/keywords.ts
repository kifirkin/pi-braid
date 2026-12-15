/**
 * Skills auto-inject — keyword extraction: the significant words of the work a
 * prompt describes.
 */

import { isStopWord, tokenize } from "../../../../lib/utils/tokenize.js";
import { PROCESS_VOCABULARY } from "../process-vocabulary.js";
import { KEYWORD_STOP_WORDS, MIN_KEYWORD_LENGTH, NAMES_SOMETHING } from "./constants.js";

// Keyword Extraction

/**
 * One-rule stemmer: strip a trailing plural s/es so "skills" matches the
 * "skill" name token. Kept deliberately crude — one suffix rule, no
 * dictionary — because the matcher needs recall on plurals, not linguistics:
 *   "sses"/"xes"/"zes"/"ches"/"shes" → strip es (classes→class, boxes→box)
 *   other trailing s (not ss)         → strip s  (skills→skill, memes→meme)
 * Everything else passes through unchanged.
 */
export function stemKeyword(word: string): string {
  if (/sses$/.test(word) || /(?:x|z|ch|sh)es$/.test(word)) return word.slice(0, -2);
  if (word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/**
 * Absolute paths in a dispatch, removed before any word is taken from the text:
 * `~<home>/<braid home>/briefs/<name>.md`, `/work/wt-<slug>`, the
 * report path. Every one belongs to the machine the agent happens to run on,
 * and none of them describes the work; kept, they hand the matcher the
 * directory names of the operator's tree, which is the same reason
 * skillCorpusDocument refuses the absolute path on the skill side. Relative
 * paths stay: `site/src/lib/biorhythm.js` names an artifact of the work.
 */
const ABSOLUTE_PATH = /(?:^|[\s`'"([])(?:~?\/)[^\s`'"()[\],;:]*/g;

/**
 * Extract the significant keywords of the WORK a text describes.
 *
 * Filters out stop words, short words, letterless tokens and PROCESS_VOCABULARY
 * (the dispatch's own words, which every dispatch carries and which therefore
 * cannot tell one piece of work from another), drops absolute paths, then stems
 * trailing plurals; the stem result must still pass the length and stop-word
 * bar (stemming "tasks" lands on the noise word "task", which stays out).
 *
 * The split is the shared tokenizer's, so the words of a Cyrillic, Greek or
 * Hebrew prompt are words here instead of nothing: the old class `[a-z]`
 * dropped every token the owner types in his own language, and the empty
 * keyword list was then read as a prompt that names no work.
 *
 * This is the one place that decides what the catalog read scores, so the
 * ordering and the evidence beside it cannot disagree about the text.
 */
export function extractKeywords(text: string): string[] {
  const words = tokenize(text.replace(ABSOLUTE_PATH, " "))
    .filter(
      (w) =>
        w.length >= MIN_KEYWORD_LENGTH &&
        !isStopWord(w, KEYWORD_STOP_WORDS) &&
        NAMES_SOMETHING.test(w),
    )
    .map(stemKeyword)
    .filter(
      (w) =>
        w.length >= MIN_KEYWORD_LENGTH &&
        !isStopWord(w, KEYWORD_STOP_WORDS) &&
        !PROCESS_VOCABULARY.has(w),
    );

  return [...new Set(words)];
}
