#!/usr/bin/env node
/**
 * test-wake-retry-nonretryable-mirror.mjs
 *
 * Pins the wake-retry queue's non-retryable veto (WAKE_NON_RETRYABLE_ERROR_PATTERN
 * behind isRetryableWakeError, extensions/scheduling/timer/wake-retry.ts)
 * against the INSTALLED pi-ai classifier it mirrors.
 *
 * The failure mode: isRetryableWakeError answers "will pi-core auto-retry this
 * failed run inside the same run?". A wrong yes holds the wake's outcome window
 * for a retry that never comes; a wrong no lets drainDue arm a redelivery in
 * the middle of pi-core's retry cycle: the flood the hold exists to prevent.
 * The mirror is hand-written, so the tokens it vetoes are derived here from the
 * module it mirrors instead of being copied beside it.
 *
 * Pinned exhaustively: every literal in pi-ai's
 * NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN array, read out of the installed
 * dist file, must be vetoed by the mirror even when the same text also carries
 * a retryable marker: pi-ai's veto outranks its retryable match, so the wake
 * must not be held. An upstream addition fails this file.
 *
 * NOT pinned: the retryable side of the mirror (WAKE_RETRYABLE_ERROR_PATTERN) is
 * a hand-written subset of pi-ai's retryable classes. The witnesses below check
 * that side only on the texts listed, so this file claims no equivalence for
 * texts outside them.
 *
 * Run: node test/runtime/lib/test-wake-retry-nonretryable-mirror.mjs
 * (the compiled dist/ tree is required: `npm test` builds it first).
 */

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { isRetryableWakeError } =
  await import("../../../dist/extensions/scheduling/timer/wake-retry.js");

// Both derivations come from the SAME installed module: the classifier is the
// oracle for every probe, and the pattern source is where the token list lives
// (pi-ai does not export the pattern itself).
const retryModulePath = fileURLToPath(import.meta.resolve("@earendil-works/pi-ai/utils/retry"));
const { isRetryableAssistantError } = await import(retryModulePath);
const retryModuleSource = readFileSync(retryModulePath, "utf8");

/** The message shape isRetryableAssistantError inspects. */
const failedMessage = (errorMessage) => ({
  role: "assistant",
  stopReason: "error",
  errorMessage,
});

/**
 * Texts each declared entry accepts. pi-ai declares most entries as plain
 * fragments and two as patterns (Zhipu/Z.ai's plan-limit code, which arrives
 * inside a JSON body, and Google's monthly-limit sentence, written with a
 * non-capturing group and alternation), so the sample is the entry itself for
 * a fragment and is derived from the pattern for the rest: zero-or-more
 * whitespace becomes nothing, a whitespace class becomes one space, an
 * optional quote becomes nothing, a lookahead constrains nothing, and a
 * non-capturing group keeps its body so its alternation is sampled branch by
 * branch (a probe per branch, not one string matching no branch). A sample
 * that still carries regex syntax fails here rather than being probed as a
 * literal.
 */
const REGEX_SYNTAX = /[\\()[\]{}?*+^$|]/;
function sampleForEntry(entry) {
  if (!REGEX_SYNTAX.test(entry)) return [entry];
  const stripped = entry
    .replace(/\\s\*/g, " ")
    .replace(/\\s/g, " ")
    .replace(/"\?/g, "")
    .replace(/\(\?![^)]*\)/g, "")
    .replace(/\(\?:/g, "(");
  // A probe per way the pattern can match. Each group expands in place: its
  // branch choices substitute into the text while the rest of the text stays
  // verbatim, and multiple groups expand as a cartesian product (the entry's
  // groups chain, so a branch of the second group is only a match when
  // prefixed by a branch of the first). A construct the reduction cannot
  // strip fails the assert instead of returning a text the pattern would not
  // match.
  let pending = [stripped];
  for (let pass = 0; pass < 4; pass++) {
    const reducible = pending.some((text) => REGEX_SYNTAX.test(text));
    if (!reducible) break;
    const next = [];
    for (const text of pending) {
      if (!REGEX_SYNTAX.test(text)) {
        next.push(text);
        continue;
      }
      // The reduction strips the shapes a sample may carry; a group is NOT
      // stripped here, because splitFirstGroup below is what expands it in
      // place. A text whose only syntax is a group goes straight to the split.
      const simplified = text
        .replace(/\\s\*/g, " ")
        .replace(/\\s/g, " ")
        .replace(/"\?/g, "")
        .replace(/\(\?![^)]*\)/g, "")
        .replace(/\.\*\?/g, " ")
        .replace(/\(\?:/g, "");
      assert.ok(
        simplified !== text || splitFirstGroup(simplified).length > 1,
        `cannot sample a probe from the non-literal entry ${JSON.stringify(entry)}: ` +
          `${JSON.stringify(text)} is not a shape the sampler reduces`,
      );
      // One expansion pass per group: the FIRST group in the text splits the
      // string at its own pipes and the rest of the text stays verbatim on
      // each branch. The next pass expands the following group on every
      // branch, which is the cartesian product without a product routine.
      for (const branch of splitFirstGroup(simplified)) {
        next.push(branch);
      }
    }
    pending = next;
  }
  pending.forEach((text) => {
    assert.ok(
      !REGEX_SYNTAX.test(text),
      `cannot sample a probe from the non-literal entry ${JSON.stringify(entry)}: ` +
        `${JSON.stringify(text)} still carries regex syntax`,
    );
  });
  assert.ok(pending.length > 0);
  return pending;
}

/** Split a text at the pipes of its first parenthesised group, keeping every
 *  other character verbatim, so each branch stays a text the pattern accepts
 *  once the remaining groups expand the same way. A text with no group returns
 *  as a single branch. */
function splitFirstGroup(text) {
  const start = text.indexOf("(");
  if (start < 0) return [text];
  const end = text.indexOf(")", start);
  if (end < 0) return [text];
  const prefix = text.slice(0, start);
  const inner = text.slice(start + 1, end);
  const suffix = text.slice(end + 1);
  return inner.split("|").map((branch) => prefix + branch + suffix);
}

/**
 * pi-ai's declared non-retryable entries, each as a text the pattern accepts.
 * The constant is not exported, so the array literal is read out of the shipped
 * source; a shape change (rename, computed array) fails loudly here instead of
 * silently shrinking the set. The array ends at a line that opens with `]);`,
 * because an entry's own text can carry a `])` (a lookahead over a character
 * class does), which a lazy match to the nearest `])` would cut in half.
 * Entries are written with either quote style - the plain fragments in double
 * quotes, the pattern in single quotes because it contains double quotes - so
 * both are read and the escapes are resolved to the pattern text pi-ai
 * compiles.
 */
function upstreamFatalTokens() {
  const declaration =
    /const NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN\s*=\s*buildProviderErrorPattern\(\[([\s\S]*?)\n\s*\]\)/.exec(
      retryModuleSource,
    );
  assert.ok(
    declaration,
    `${retryModulePath}: NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN is no longer built from a literal array`,
  );
  const body = declaration[1].replace(/\/\/[^\n]*/g, "");
  const parsed = [...body.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g)].map((match) =>
    (match[1] ?? match[2]).replace(/\\(.)/g, "$1"),
  );
  assert.ok(
    parsed.length >= 8,
    `${retryModulePath}: parsed ${parsed.length} fatal tokens: the pattern source shape changed`,
  );
  return parsed.flatMap(sampleForEntry);
}

/**
 * Texts whose expected verdict comes from the real classifier at run time, not
 * from a table written here: each one is a case where the two mirrors could
 * drift apart, including "429 usage limit reached", a text pi-ai DOES retry:
 * so a veto on the bare phrase "usage limit" would settle a wake mid-retry.
 */
const WITNESSES = [
  "429 too many requests",
  "429 usage limit reached",
  "Monthly usage limit reached",
  "GoUsageLimitError",
  "subscription_sharing_usage_limit_exceeded",
  "HTTP 503 Service Unavailable",
  "insufficient_quota: monthly limit",
  "context length limit exceeded",
  "",
];

let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed++;
    console.error(`not ok - ${name}\n    ${error.message}`);
  }
}

test("every fatal token the installed pi-ai declares is vetoed by the wake mirror", () => {
  const tokens = upstreamFatalTokens();
  for (const token of tokens) {
    // The carrier makes the probe a real divergence witness: the text is
    // retryable on its own, so only pi-ai's veto (and the mirror's) keeps the
    // wake from being held.
    const probe = `${token} 429`;
    assert.equal(
      isRetryableAssistantError(failedMessage(probe)),
      false,
      `precondition: the installed pi-ai must veto "${token}"`,
    );
    assert.equal(isRetryableWakeError(probe), false, `the wake mirror must veto "${token}"`);
  }
});

test("the wake mirror agrees with the installed pi-ai on the witness texts", () => {
  for (const text of WITNESSES) {
    assert.equal(
      isRetryableWakeError(text),
      isRetryableAssistantError(failedMessage(text)),
      `disagrees with pi-ai on "${text}"`,
    );
  }
});

test("non-strings never hold a wake", () => {
  assert.equal(isRetryableWakeError(undefined), false);
  assert.equal(isRetryableWakeError("   "), false);
});

console.log(`\n${failed === 0 ? "all tests passed" : `${failed} failed`}`);
process.exit(failed > 0 ? 1 : 0);
