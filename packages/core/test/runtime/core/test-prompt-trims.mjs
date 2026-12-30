/**
 * Prompt prefix trims: the two size levers over row-shaped sections.
 *
 * Contract:
 *   1. On by default. With the flag absent or a non-boolean value, both
 *      readers return true; an explicit false restores the full rendering.
 *   2. On separates from off in the expected direction. The skills catalog
 *      renders each row's first sentence; the Available tools inventory
 *      renders each row at most half its resolved length, one row per tool,
 *      and the tool name is never part of the cut.
 *   3. Only row text is cut. The catalog rule, the pointer rule, the
 *      mechanical trigger and the tool names are not rows and never change.
 *   4. A cut is a removal: the compact line is a prefix of the full line.
 *   5. The real reader enables a lever only on the literal boolean true.
 *
 * The tests import the modules from dist/ (production compile output), not by
 * grepping source.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");
const DIST = join(ROOT, "dist");

// One fake HOME for the whole process: the settings reader resolves pi's
// agent directory from it. Set before the first import so no module can pin
// the real one.
const FAKE_HOME = mkdtempSync(join(tmpdir(), "prompt-trims-home-"));
process.env.HOME = FAKE_HOME;
mkdirSync(join(FAKE_HOME, ".pi", "agent"), { recursive: true });
process.on("exit", () => rmSync(FAKE_HOME, { recursive: true, force: true }));

const { skillsLoadingText, firstSentence } = await import(
  join(DIST, "extensions", "core", "skills-tool", "loading-guidance.js")
);
const { TOOL_GUIDELINES, resolveOwnedToolLine, compactGuidelineLine } = await import(
  join(DIST, "extensions", "core", "prompt-builder", "tool-guidelines.js")
);
const { getCatalogFirstSentence, getToolsGuidanceCompact } = await import(
  join(DIST, "lib", "config", "braid-settings.js")
);

const { identitySection } = await import(
  join(DIST, "extensions", "core", "prompt-builder", "index.js")
);

const SETTINGS_PATH = join(FAKE_HOME, ".pi", "agent", "settings.json");
const writeSettings = (settings) => writeFileSync(SETTINGS_PATH, JSON.stringify(settings));

const SKILLS = [
  {
    name: "alpha",
    description: "Use when the work enters alpha's domain. Not for beta.",
    filePath: "/packs/one/alpha/SKILL.md",
  },
  {
    name: "beta",
    description: "Review beta requests against the checklist.",
    filePath: "/packs/one/beta/SKILL.md",
  },
];
const TOOLS = ["read", "widget_open"];
const rowLines = (text) => text.split("\n").filter((line) => line.startsWith("- "));
const otherLines = (text) => text.split("\n").filter((line) => !line.startsWith("- "));

test("catalog: off is the two-argument render, byte for byte", () => {
  assert.equal(skillsLoadingText(TOOLS, SKILLS), skillsLoadingText(TOOLS, SKILLS, false));
});

test("catalog: on cuts each row to its first sentence and nothing else", () => {
  const off = skillsLoadingText(TOOLS, SKILLS);
  const on = skillsLoadingText(TOOLS, SKILLS, true);
  assert.notEqual(on, off);
  assert.deepEqual(rowLines(on), [
    `- alpha: ${firstSentence(SKILLS[0].description)}`,
    `- beta: ${firstSentence(SKILLS[1].description)}`,
  ]);
  // One row per skill, same names, same order.
  assert.deepEqual(
    rowLines(on).map((line) => line.split(":")[0]),
    rowLines(off).map((line) => line.split(":")[0]),
  );
  // The rule, the pointer rule and the mechanical trigger are not row text.
  assert.deepEqual(otherLines(on), otherLines(off));
});

test("catalog: a one-sentence row is unchanged, a multi-sentence row shrinks", () => {
  const off = rowLines(skillsLoadingText(TOOLS, SKILLS));
  const on = rowLines(skillsLoadingText(TOOLS, SKILLS, true));
  assert.equal(firstSentence(SKILLS[1].description), SKILLS[1].description);
  assert.equal(on[1], off[1]);
  assert.ok(on[0].length < off[0].length);
});

test("catalog: an empty catalog renders no section either way", () => {
  assert.equal(skillsLoadingText(TOOLS, [], true), "");
});

test("tools: off is the resolved line, byte for byte", () => {
  assert.equal(resolveOwnedToolLine("read"), TOOL_GUIDELINES.read);
  assert.equal(resolveOwnedToolLine("read", undefined, false), TOOL_GUIDELINES.read);
});

test("tools: on keeps one row per tool at most half the resolved length", () => {
  for (const name of Object.keys(TOOL_GUIDELINES)) {
    const off = resolveOwnedToolLine(name);
    const on = resolveOwnedToolLine(name, undefined, true);
    assert.ok(on, `${name}: a row that exists off must exist on`);
    assert.ok(
      on.length <= Math.floor(off.length / 2),
      `${name}: ${on.length} chars is over half of ${off.length}`,
    );
    // A cut is a removal: the compact line is a prefix of the full line.
    const stem = on.endsWith("\u2026") ? on.slice(0, -1) : on;
    assert.ok(off.startsWith(stem), `${name}: the compact row is not a prefix of the full row`);
  }
});

test("tools: a row whose line comes from the owning package is a row too", () => {
  const owned = ["Use when sending the owner a note with the full context of the request"];
  const on = resolveOwnedToolLine("telegram_send", owned, true);
  assert.ok(on);
  assert.ok(on.length <= Math.floor(owned[0].length / 2));
  assert.ok(owned[0].startsWith(on.replace(/\u2026$/, "")));
});

test("tools: no row stays no row", () => {
  assert.equal(resolveOwnedToolLine("unknown_tool", undefined, true), undefined);
});

test("compact: a whole sentence inside the budget is kept whole", () => {
  assert.equal(compactGuidelineLine("Use when X. Not for Y. Args: Z"), "Use when X.");
});

test("compact: an abbreviation does not pass for a sentence end", () => {
  const line = "when: ground truth for anything on disk, incl. images as attachments, instead of cat or sed";
  assert.ok(!compactGuidelineLine(line).endsWith("incl."));
});

test("compact: a line too short to cut is returned whole", () => {
  assert.equal(compactGuidelineLine("a b"), "a b");
  assert.equal(compactGuidelineLine("abc"), "abc");
});

test("the reader: defaults are on and only a literal boolean false disables a lever", () => {
  writeSettings({ braid: { prompt: { catalogFirstSentence: true, toolsGuidanceCompact: true } } });
  assert.equal(getCatalogFirstSentence(), true);
  assert.equal(getToolsGuidanceCompact(), true);

  writeSettings({ braid: { prompt: { catalogFirstSentence: false, toolsGuidanceCompact: true } } });
  assert.equal(getCatalogFirstSentence(), false);
  assert.equal(getToolsGuidanceCompact(), true);

  writeSettings({ braid: { prompt: { catalogFirstSentence: true, toolsGuidanceCompact: false } } });
  assert.equal(getCatalogFirstSentence(), true);
  assert.equal(getToolsGuidanceCompact(), false);

  writeSettings({ braid: { prompt: { catalogFirstSentence: "true", toolsGuidanceCompact: 1 } } });
  assert.equal(getCatalogFirstSentence(), true, "a non-boolean falls back to the default");
  assert.equal(getToolsGuidanceCompact(), true, "a non-boolean falls back to the default");

  writeSettings({ braid: { prompt: {} } });
  assert.equal(getCatalogFirstSentence(), true);
  assert.equal(getToolsGuidanceCompact(), true);

  writeSettings({});
  assert.equal(getCatalogFirstSentence(), true);
  assert.equal(getToolsGuidanceCompact(), true);
});

test("prompt sections: DELEGATION carries the numeric tripwire and long tool rows stay compact", () => {
  const identity = identitySection().render();
  assert.ok(
    identity.includes("more than 5 tool calls or touch more than 2 files"),
    "DELEGATION numeric tripwire renders in the identity section",
  );
  assert.ok(identity.includes("born-visible"), "DELEGATION names subagent as born-visible");
  for (const name of ["bash", "run", "filter", "sink", "feed"]) {
    const row = TOOL_GUIDELINES[name];
    assert.ok(row.length <= 140, `${name} row is ${row.length} chars, over the 140 cap`);
    assert.ok(row.includes("when:"), `${name} row keeps when`);
    assert.ok(row.includes("when-not:"), `${name} row keeps when-not`);
  }
});
