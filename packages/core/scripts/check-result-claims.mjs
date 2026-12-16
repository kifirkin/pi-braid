/**
 * check-result-claims.mjs: claim-contract reads for the result gate: the
 * instrument-capability registry, instrument disclosure and their report legs.
 */
// ── Instrument-capability registry (the claim contract's pairing read) ──────
// A claim asserts a property; its `verified_by` names an instrument. This
// registry maps the verifier's shape to the observation classes the instrument
// can make, and the claim's wording to the property class it asserts, then
// warns when the pair cannot observe what the claim asserts: a coverage or
// elimination claim ("gone", "no remaining", "every reader") grounded on a
// search/count verb with no census named; a content claim grounded only on an
// artifact citation (a description is not the artifact's content); a
// classification claim ("only", "private", "leak") grounded on a bare count
// with no decomposition. The tables are data, generic English shapes only — no
// project, file, path or worker vocabulary enters them. A verifier matching no
// class observes nothing this registry knows; that residue is the seat's
// re-derivation job, and the tier is warn-only: it never refuses a block.
const VERIFIER_CLASSES = {
  search_count: /\b(grep|rg|search(?:ed|es)?|sweep|find|scanned?|scan|wc\b|count(?:ed|s)?|hits?)\b/,
  artifact_citation: /\b(report|readme|changelog|description|docs?|documentation)\b/,
  execution: /\b(boot(?:ed)?|install(?:ed)?|start(?:ed|s)?|ran|runs?|running|exit(?:ed|s)?|exit code|healthcheck|gates?|suite)\b/,
  content: /\b(measured|enumerat(?:ed|es|ion)?|re-?read|read|fetch(?:ed|es)?|git show|bytes|entries|lines|content|inspected|opened|cat\b|sha256|diff|re-?derived|replay(?:ed)?|probe[d]?)\b/,
  enumeration: /\b(git ls-files|ls-files|census|ast\b|type-aware|tsc\b|test suite|suite run|full suite|row count|enumerate|walk(?:ed)?|full list|every file|all files|all \d+ files)\b/,
};

// Claim wording -> the property class the claim asserts.
const CLAIM_CLASSES = {
  coverage: /\b(gone|no remaining|none remain|no other|no longer|removed|deleted|fixed everywhere|every reader|nothing left|nothing else|free of|clean sweep|eliminated)\b/,
  classification: /\b(leak|private|secret|only|all\b|classified|categories|classes)\b/,
  content: /\b(contains|content|bytes|fields|values|entries|rows|lines|number of \w+|the file|file says)\b/,
  description: /\b(stub|empty|placeholder|description|described|labelled|labeled)\b/,
};

// A count is "bare" when no decomposition of it is named in the claim or the verifier.
const COUNT_VERBS = /\b(count(?:ed|s)?|wc -l|grep -c|hits)\b/;
const DECOMPOSITION_WORDS = /\b(decompos(?:ed|ition)?|broken down|breakdown|of which|split|per-|by source|by type|each of|separate|sub-?population)\b/;

// The census shapes D4's elimination clause asks for, printed in the warn.
const CENSUS_SUGGESTION = "git ls-files, an AST or type-aware census, a suite run, or an explicit row count";

function classesMatching(text, table) {
  if (typeof text !== "string" || text === "") return [];
  return Object.entries(table).filter(([, re]) => re.test(text)).map(([name]) => name);
}

/**
 * The pairing read over a result block's claim entries. Pure (no I/O): the
 * registry dry-run driver imports it so the shipped rule and the corpus
 * measurement are one code path. One finding per warned claim; `entries` is
 * the claim-entry population, `read` those carrying both claim text and a
 * verifier, `decidable` those whose verifier matched a registry class.
 */
function evaluateClaimCapability(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const findings = [];
  const counts = { "coverage-on-search": 0, "content-on-citation": 0, "classification-on-bare-count": 0 };
  let read = 0;
  let decidable = 0;
  for (let index = 0; index < list.length; index++) {
    const entry = list[index];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const claimText = typeof entry.claim === "string" ? entry.claim : "";
    const verifiedBy = typeof entry.verified_by === "string" ? entry.verified_by : "";
    if (claimText.trim() === "" || verifiedBy.trim() === "") continue;
    read++;
    const observing = classesMatching(verifiedBy, VERIFIER_CLASSES);
    if (observing.length === 0) continue;
    decidable++;
    const asserted = classesMatching(claimText, CLAIM_CLASSES);
    const namesEnumeration = observing.includes("enumeration");
    const nonEnumeration = observing.filter((name) => name !== "enumeration");
    const rules = [];
    // D4: an elimination or coverage claim must ground on a census, not a search.
    if (asserted.includes("coverage") && observing.includes("search_count") && !namesEnumeration) {
      rules.push("coverage-on-search");
    }
    // D3: an artifact's description observes the description, not the content.
    if (asserted.includes("content") && nonEnumeration.length > 0 && nonEnumeration.every((name) => name === "artifact_citation")) {
      rules.push("content-on-citation");
    }
    // D3: a bare count with no decomposition cannot ground a classification.
    if (
      asserted.includes("classification") &&
      COUNT_VERBS.test(verifiedBy) &&
      !DECOMPOSITION_WORDS.test(claimText) &&
      !DECOMPOSITION_WORDS.test(verifiedBy)
    ) {
      rules.push("classification-on-bare-count");
    }
    for (const rule of rules) counts[rule]++;
    if (rules.length > 0) findings.push({ index, asserted, observing, rules });
  }
  return {
    entries: list.length,
    read,
    decidable,
    counts,
    findings,
    warnings: findings.map(capabilityWarningLine),
  };
}

function capabilityWarningLine(finding) {
  const tail = finding.rules.includes("coverage-on-search")
    ? `no census named — cite ${CENSUS_SUGGESTION}`
    : finding.rules.includes("content-on-citation")
      ? "the description of an artifact is not its content — read bytes, entries or lines, or cite a re-derivation"
      : "name the decomposition of the count (by source, by type, or per population)";
  return (
    `WARN claim-capability: claim ${finding.index} [${finding.rules.join("+")}] ` +
    `asserted ${finding.asserted.join("/")}, observed through ${finding.observing.join("/")} — ${tail}`
  );
}

// ── Instrument disclosure for measured claims ──────────────────────────
// The most frequent failure class in the self-review store is instrument-misread:
// a measurement taken through something that changed what was measured (a shell
// that re-exported a token, a Stats object whose getter is on the prototype, a
// byte count read as a character count). The class is decidable at this gate
// because every instance names a figure and either names the command that
// produced it or does not. This rule reads that pairing and never executes what
// a report says: a gate that runs commands quoted by its subject has given the
// subject a shell, which is the capability a reviewer must not hand over.
const MEASURED_FIGURE_RE =
  /(\d+[.,]?\d*\s*%|\d+\s*(?:of|из)\s*\d+|\d+\s+(?:files?|rows?|lines?|bytes?|entries|claims?|tests?|cases?|skills?|tokens?|pages?|ms|secs?|seconds?|файл\w*|строк\w*|байт\w*|запис\w*|тест\w*|случа\w*|навык\w*|страниц\w*|мс|сек\w*))/iu;
// A command is a token of a program a reader could run, or a backticked span that
// contains one. Naming a file is not naming a command: `report.md` says where an
// answer lives, not how it was produced.
const COMMAND_TOKEN_RE =
  /(?:^|[\s`'"|(])(node|npm|npx|git|rg|grep|wc|ls|find|cat|jq|python3?|tsc|curl|shasum|sha256sum|openssl|lp|lpstat|ps|df|bash|sh|zsh|make|docker|stat|file)\b/i;

/** Findings for claims that carry a measured figure without naming its command. */
function evaluateInstrumentDisclosure(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const findings = [];
  let read = 0;
  for (let index = 0; index < list.length; index++) {
    const entry = list[index];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const claim = typeof entry.claim === "string" ? entry.claim : "";
    const verifiedBy = typeof entry.verified_by === "string" ? entry.verified_by : "";
    const text = `${claim} ${verifiedBy}`;
    if (!MEASURED_FIGURE_RE.test(text)) continue;
    read++;
    const named = typeof entry.command === "string" && entry.command.trim() !== "";
    if (named || COMMAND_TOKEN_RE.test(text)) continue;
    const figure = String(text.match(MEASURED_FIGURE_RE)[0]).trim();
    findings.push({ index, figure, environment: typeof entry.environment === "string" && entry.environment.trim() !== "" });
  }
  return { entries: list.length, withFigure: read, findings };
}

function instrumentWarningLine(finding) {
  return (
    `WARN instrument-undisclosed: claim ${finding.index} states ${JSON.stringify(finding.figure)} ` +
    `without the command that produced it — name the exact command and the environment it ran in, or drop the figure`
  );
}

export function reportClaimCapability(claimEntries) {
// Instrument-capability pairing read (D3/D4). Warn tier only: the exit code and
// every check above are untouched; the counter line is the measurement surface,
// and the design's refusal tier stays closed until the dry run's numbers and
// the seat's decision open it.
const capability = evaluateClaimCapability(claimEntries);
for (const line of capability.warnings) console.log(line);
if (capability.entries > 0) {
  const capabilityWarns = Object.values(capability.counts).reduce((sum, n) => sum + n, 0);
  const breakdown = Object.entries(capability.counts).map(([rule, n]) => `${rule} ${n}`).join(", ");
  console.log(`claim-capability: ${capability.read}/${capability.entries} checked, ${capabilityWarns} warn(s) (${breakdown})`);
}

}

export function reportInstrumentDisclosure(claimEntries, { schema, INSTRUMENT_ENFORCED }) {
let failed = 0;
// Instrument disclosure (the self-review store's most frequent class). A claim
// that states a figure has to name the instrument behind it, or the figure is
// unverifiable by a reader and was unverifiable for the claimant too.
//
// Two tiers, both keyed on what the block claims about itself. A `completed`
// block attests a finished result, so every figure it states must name its
// command: that is a refusal. Under `partial`, `blocked` or `error` the same
// claim stays a warning, because an incomplete result is allowed to say what it
// does not know — and `--fail-on-instrument` raises that tier too, for a caller
// who wants one rule whatever the status. Completion, not the spec kind, is the
// line: a research close and an impl close both state finished facts, and one
// worker can produce either.
const disclosureEnforced = INSTRUMENT_ENFORCED || schema.status === "completed";
const disclosure = evaluateInstrumentDisclosure(claimEntries);
for (const finding of disclosure.findings) console.log(instrumentWarningLine(finding));
if (disclosure.withFigure > 0) {
  console.log(
    `instrument-disclosure: ${disclosure.withFigure}/${disclosure.entries} claim(s) carry a figure, ` +
      `${disclosure.findings.length} without a command` +
      (disclosureEnforced ? " (enforced)" : " (advisory: status is not completed, and --fail-on-instrument is off)"),
  );
}
if (disclosure.findings.length > 0 && disclosureEnforced) {
  failed++;
  const why =
    schema.status === "completed"
      ? "a completed block attests a finished result, so every figure it states must name the instrument that produced it"
      : "--fail-on-instrument makes every figure name its instrument, whatever the status";
  console.log(
    `FAIL instrument-disclosure: ${disclosure.findings.length} claim(s) state a figure with no command — ${why} ` +
      "(name the command in verified_by, or in the claim's command field)",
  );
}

return failed;
}

export { VERIFIER_CLASSES, CLAIM_CLASSES, COUNT_VERBS, DECOMPOSITION_WORDS, CENSUS_SUGGESTION, evaluateClaimCapability, evaluateInstrumentDisclosure, MEASURED_FIGURE_RE };
