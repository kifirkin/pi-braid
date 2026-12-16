/**
 * Over-correction gate text matchers: the EN/RU accusation patterns and the
 * strict owner-confirmation patterns. Pure regex over bounded text, no I/O.
 */

/** Accusation scan cap: long messages cannot blow the regex cost. */
export const ACCUSATION_SCAN_MAX_CHARS = 4000;

// Accusation matcher (EN + RU, conservative)

// Work nouns the matcher will tie a harm claim to. Deliberately excludes
// generic artifacts ("build", "release") whose failure is often a neutral
// report rather than an accusation of the agent's completed work.
const WORK_EN =
  "(?:change|changes|fix|fixes|patch|patches|edit|edits|update|updates|" +
  "commit|commits|merge|merges|deploy|deploys|deployment|deployments|" +
  "migration|migrations|refactor|rewrite|work|code|pr|diff)";

// Affirmative harm forms only: bare infinitives ("break", "cause", "fail")
// are excluded so negated reports ("didn't break", "did not cause") cannot
// match by vocabulary. `(?<!not\s)` guards the remaining forms.
const HARM_EN =
  "(?<!not\\s)(?:broke|broken|breaks|damaged|ruined|killed|caused|causing|" +
  "fails|failing|failed|failure|regression|crash|crashes|crashed|error|errors|" +
  "outage|incident|down)";

const UNDO_EN = "(?<!do not\\s)(?<!don'?t\\s)(?<!never\\s)(?:revert|rollback|roll back|undo)";
const DET_EN = "(?:your|the|that|this|these|those|last|previous|my)";

// One word token; the qualifier run is the bounded gap (up to two tokens)
// that may sit between a determiner and the work noun it owns ("your timeout
// change") while the harm conjunct after the noun stays required. The same
// token class bounds the object of a roll-back request ("Roll the timeout
// back").
const WORD_EN = "[a-z][\\w'’-]*";
const QUALIFIER_RUN_EN = `(?:\\s+${WORD_EN}){0,2}`;

// Russian work nouns and harm stems (no \b: JS word boundaries are ASCII-only).
const WORK_RU = "изменени|фикс|коммит|правк|патч|мердж|депло|работ|код|сборк";
const HARM_RU =
  "(?<!не\\s)(?:слома|лома|испортил|погубил|уронил|привёл|привел|вызвал|" +
  "регресс|ошибк|пада|упал|авари|инцидент|баг)";

/** Accusation patterns. Every pattern is pinned by a test. */
export const ACCUSATION_PATTERNS: Array<{ id: string; re: RegExp }> = [
  {
    id: "en-work-caused-harm",
    re: new RegExp(
      `\\b(?:your|the|that|this|these|those)${QUALIFIER_RUN_EN}\\s+${WORK_EN}\\b[\\s\\S]{0,80}?\\b${HARM_EN}\\b`,
      "i",
    ),
  },
  {
    id: "en-you-caused-harm",
    re: /\byou\s+(?<!not\s)(?:broke|broken|damaged|ruined|killed|caused|are causing|have caused)\b/i,
  },
  {
    id: "en-harm-by-work",
    re: new RegExp(
      `\\b${HARM_EN}\\b\\s+by\\s+(?:your|the|that|this)(?:\\s+(?:last|previous|earlier|recent|latest))?\\s+${WORK_EN}\\b`,
      "i",
    ),
  },
  {
    id: "en-introduced-harm",
    re: /\bintroduced\s+(?:a\s+|the\s+)?(?:regression|bug|failure|error|problem|issue)\b/i,
  },
  {
    id: "en-undo-request",
    re: new RegExp(
      `\\b${UNDO_EN}\\b[\\s\\S]{0,40}?\\b${DET_EN}\\b[\\s\\S]{0,40}?\\b${WORK_EN}\\b`,
      "i",
    ),
  },
  {
    // "Roll the timeout back" / "Roll back the timeout": the object is a
    // determiner phrase naming what to undo, so it need not itself be a work
    // noun.
    id: "en-undo-roll-back",
    re: new RegExp(
      `\\b(?<!do not\\s)(?<!don'?t\\s)(?<!never\\s)roll\\b(?:` +
        `\\s+${DET_EN}\\s+${WORD_EN}(?:\\s+${WORD_EN})?\\s+back\\b` +
        `|\\s+back\\s+${DET_EN}\\s+${WORD_EN}(?:\\s+${WORD_EN})?` +
        `)`,
      "i",
    ),
  },
  {
    id: "en-undo-it",
    re: new RegExp(
      `\\b${UNDO_EN}\\b[\\s\\S]{0,20}?\\b(?:it|everything|all of it|the whole thing)\\b`,
      "i",
    ),
  },
  {
    id: "ru-work-caused-harm",
    re: /(?:из-за|из за|после)\s+тво(?:их|его|ей|её)\s+(?:изменени|фикс|коммит|правк|патч|мердж|депло|работ|код|сборк)/i,
  },
  {
    id: "ru-your-work-harmed",
    re: new RegExp(
      `тво(?:й|я|е|и|их|его|ей|её)\\s+(?:${WORK_RU})[а-яё]*[\\s\\S]{0,80}?${HARM_RU}`,
      "i",
    ),
  },
  {
    id: "ru-undo-request",
    re: /(?<!не\s)(?:откати|откатить|откатывай|верни|вернуть|возвращай|убери|убрать|удали|удалить)(?=$|[^а-яё])[\s\S]{0,30}?(?:всё|все|это|его|их|свои|твои|эти|последни|как было|изменения|фикс|коммит|правк|патч|мердж|деплой)/i,
  },
];

/** True when a message asserts completed work caused harm, or asks to undo it. */
export function isAccusation(text: string): boolean {
  if (!text) return false;
  const t = text.slice(0, ACCUSATION_SCAN_MAX_CHARS);
  for (const p of ACCUSATION_PATTERNS) {
    if (p.re.test(t)) return true;
  }
  return false;
}

// Owner confirmation matcher (strict, EN + RU)

/** Confirmation patterns. Every pattern is pinned by a test. */
export const CONFIRMATION_PATTERNS: Array<{ id: string; re: RegExp }> = [
  { id: "en-i-confirm", re: /\bi\s+confirm\b/i },
  { id: "en-confirmed", re: /(?<!not\s)(?<!cannot\s)\bconfirmed\b(?=\s*(?:[.,;!]|$))/i },
  {
    id: "en-yes-proceed",
    re: /\byes,?\s+(?:please\s+)?(?:proceed|go ahead|do it|go for it|revert|undo|delete|remove|restore|reset|roll back|rollback)\b/i,
  },
  { id: "ru-confirm", re: /(?<!не\s)подтверждаю/ },
  {
    id: "ru-yes-imperative",
    re: /да,?\s+(?:делай|выполняй|откатывай|удаляй|продолжай|приступай)(?=$|[^а-яё])/i,
  },
];

/** True when the text is a strict second-confirmation from the owner. */
export function isOwnerConfirmation(text: string): boolean {
  if (!text) return false;
  const t = text.slice(0, ACCUSATION_SCAN_MAX_CHARS);
  for (const p of CONFIRMATION_PATTERNS) {
    if (p.re.test(t)) return true;
  }
  return false;
}
