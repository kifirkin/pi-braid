/**
 * Skills auto-inject — tunable constants: the delivery budget, the scoring gates
 * and the stop-word list shared by the matcher and the whisper.
 */

// Constants

/**
 * Max skill suggestions holding a slot at any time.
 *
 * The cap is the channel's throttle, and measurement says it must stay 2: a
 * third slot's fills convert far below the incumbent rate, and every
 * eviction/recycling variant that frees slots admits fills no better — the
 * loads a bigger cap would "recover" were outranked by other live matches,
 * not starved of slots.
 */
export const MAX_INJECTED = 2;

/**
 * Max additional skills named as "also suggested to read" pointers beside the
 * slotted rows.
 *
 * The slot cap above stays as measured; this is the cheaper lever: a skill
 * beyond the slot budget gets a one-line name + why + read path (no excerpt,
 * no body, no slot), so one whisper can name several skills to read at ~one
 * line each instead of a 300-char row or a 12,000-char body. The pointer is
 * advisory: the model reads it only when the task needs it, and a listed
 * name does not consume a slot or start a cooldown.
 */
export const MAX_ALSO_READ = 3;

/**
 * Global cooldown floor: minimum turns before ANY skill can be re-injected.
 * Every injected skill cools down at least this long, whatever its own history.
 */
export const COOLDOWN_TURNS = 10;

/**
 * Per-skill cooldown extension: a suggested skill that was actually loaded
 * sits in the agent's context, so after its load it cools down for
 * LOADED_COOLDOWN_TURNS (3× the floor) and releases its suggestion slot for
 * the next match — re-suggesting an in-context skill is noise.
 */
export const LOADED_COOLDOWN_TURNS = 30;

/** Minimum keyword length to consider significant. */
export const MIN_KEYWORD_LENGTH = 4;

/**
 * A keyword names something, so it carries a letter. A run of digits is a
 * number, and a number is evidence of nothing; the test is over `\p{L}` and not
 * `[a-z]` because that letter may be Cyrillic, Greek or Hebrew.
 */
export const NAMES_SOMETHING = /\p{L}/u;

/**
 * Max characters of SKILL.md body content carried in a POINTER row, per
 * skill: the excerpt every match below the top rank gets, and the fallback
 * for a top match whose file cannot be read (~2 rows × 300 chars +
 * boilerplate). Unchanged by the body tier below; the row always points at
 * the full file for the rest.
 */
export const MAX_EXCERPT_CHARS = 300;

/**
 * Max characters of a SKILL.md body delivered first-class: the whole text of
 * the whisper's best match, frontmatter stripped.
 *
 * The number is measured against the shipped pack, not picked. The 34 skill
 * bodies run 385 to 29,997 characters, median 6,614, and 23 of them fit
 * inside 12,000 whole; the ones past it are reference documents whose
 * remainder is one read away and now named at the cut. Under the divisor the
 * rest of the surface prices a read with (CHARS_PER_TOKEN = 4, also pi-core's
 * estimateTokens), a body at the cap is 3,000 estTokens.
 *
 * That is the payload of one delivery: a body, plus at most MAX_EXCERPT_CHARS
 * per other row, at most MAX_INJECTED rows. The read it stands in for costs
 * the same body characters plus a tool call and a round trip, so a body
 * delivered whole is never dearer than the conversion it removes; a body past
 * the cap costs the cap and says where the rest is.
 */
export const FULL_BODY_MAX_CHARS = 12_000;

/**
 * Minimum number of distinct matched signals for a skill whose match never
 * touches the identity part of its NAME (a differentia token, the start of
 * one, a one-word name, or a trigger phrase). Identity and trigger matches
 * qualify at any count.
 *
 * The unit is signals, not points: one word in both the description and the
 * catalog path scores twice but is one piece of evidence, and a class-noun hit
 * scores three without being evidence at all. Two distinct words are the
 * weakest match that says anything about a skill's subject.
 */
export const MIN_NON_NAME_SIGNALS = 2;

/**
 * A keyword present in this many skill documents or more is corpus-common: it
 * appears in a large share of the catalog, so it cannot distinguish one skill
 * from another and contributes NOTHING to the weak legs
 * (description, catalog path) — or to the name leg's token-prefix rule, the one
 * name hit that can rest on a shared word.
 *
 * The number is measured, not guessed. Two measurements, one threshold:
 *
 *   Corpus mass. Over 400 recorded prompts against the 22-skill catalog, the
 *   weak-leg points awarded to words by document frequency are df1 17.0%,
 *   df2 22.4%, df3 20.9%, df4 13.3%, df5 7.8%, df6 4.1%, df7 9.1%, df9 0.4%,
 *   df22 5.1%. Words at df ≥ 5 carry 26.4% of every weak-leg point the matcher
 *   awards; df ≥ 4 carries 39.7%, df ≥ 6 carries 18.6%. The catalog's generic
 *   vocabulary starts here (skill, read, prompt, text, build, change, agent,
 *   line); below it the words still describe work types (review, check, test,
 *   edit, documentation).
 *
 *   Labelled set. 26 recorded prompts, recall@2 by threshold, re-measured at the
 *   23-skill catalog over 24 labelled pairs: df ≥ 4 → 11/24, df ≥ 5 → 13/24,
 *   df ≥ 6 → 13/24, df ≥ 7 → 14/24, no gate at all → 14/24. Recall alone cannot
 *   choose the number: every step that weakens the gate admits more skills, and
 *   admitting more can only raise a top-2 recall figure. The rows above 5 are a
 *   plateau rather than a preference: every cut from 7 to 23 returns 14/24, and
 *   no gate returns it too, so that number reads "at least 7" and prices
 *   nothing about the precision a weaker gate spends. 5 is where the gate
 *   removes a quarter of the corpus-common mass without also deleting the
 *   work-type words that are sometimes a skill's only reachable evidence.
 *
 *   The 400-prompt mass above was measured against the 22-skill catalog and has
 *   not been re-run since the catalog reached 23, so its shares are a record of
 *   that revision rather than a current reading.
 */
export const COMMON_KEYWORD_DF = 5;

/**
 * Common English words to exclude from keyword matching.
 * Kept small — only the most frequent noise words that would
 * produce false positives across many skills.
 *
 * NOT the same set as lib/ai/critic-helpers.ts STOP_WORDS:
 * that list is a grammatical/text-normalization stop list for similarity
 * scoring; this one additionally filters domain noise words (work, tool,
 * code, file, task) for skill keyword extraction and deliberately omits
 * most function words (keyword matching needs them rare-but-meaningful).
 * Different sets with different jobs — deliberately not merged.
 */
export const KEYWORD_STOP_WORDS = new Set([
  "this",
  "that",
  "with",
  "from",
  "have",
  "been",
  "were",
  "they",
  "what",
  "when",
  "where",
  "which",
  "about",
  "into",
  "than",
  "then",
  "also",
  "just",
  "some",
  "more",
  "make",
  "like",
  "know",
  "will",
  "would",
  "could",
  "should",
  "their",
  "them",
  "very",
  "your",
  "over",
  "such",
  "each",
  "only",
  "other",
  "after",
  "before",
  "work",
  "tool",
  "code",
  "file",
  "task",
  "need",
  "look",
]);

/**
 * The dispatch protocol's vocabulary, defined in process-vocabulary.ts and
 * re-exported here because this module is where it is consumed: the scored text
 * is this module's, and every surface that reads a keyword reads it through
 * `extractKeywords` below.
 *
 * The rule for a *phrase* lives with it there too (isProcessPhrase): a trigger
 * phrase made only of dispatch words names the dispatch, not the task, so it is
 * recorded as evidence and never qualifies a skill.
 */

export { PROCESS_VOCABULARY, isProcessPhrase } from "../process-vocabulary.js";
