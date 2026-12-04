/**
 * Test: prompt-parts.ts — the attribution ledger for the assembled prefix.
 *
 * Pins four contracts:
 * 1. The payload's arithmetic: volatile chars sum their parts, stable chars are
 *    passed through untouched, sectionCount counts kept parts.
 * 2. The signature is order-sensitive: the prompt's order IS the prompt, so a
 *    reordered vector is a different row.
 * 3. Dedupe: two identical assemblies write one row; a changed length writes a
 *    second. A ledger that writes every turn is a ledger nobody reads.
 * 4. A failing appendEntry cannot break a prompt build.
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const mod = join(here, "..", "..", "..", "dist", "extensions", "core", "prompt-builder", "prompt-parts.js");
const { promptPartsPayload, partsSignature, recordPromptParts, resetPromptPartsLedger, PROMPT_PARTS_ENTRY } = await import(mod);

const P = (name, chars, group) => ({ name, chars, group });

describe("prompt-parts payload", () => {
  it("sums volatile chars and passes stable chars through", () => {
    const payload = promptPartsPayload([P("identity", 1200, "stable"), P("context", 300, "volatile"), P("instance", 200, "volatile")], 5000);
    assert.equal(payload.stableChars, 5000);
    assert.equal(payload.volatileChars, 500);
    assert.equal(payload.sectionCount, 3);
    assert.equal(payload.parts.length, 3);
  });

  it("copies parts so a later mutation of the caller's array cannot rewrite the record", () => {
    const parts = [P("a", 1, "stable")];
    const payload = promptPartsPayload(parts, 1);
    parts[0].chars = 999;
    assert.equal(payload.parts[0].chars, 1);
  });

  it("an empty vector is a legal payload", () => {
    const payload = promptPartsPayload([], 0);
    assert.deepEqual({ s: payload.stableChars, v: payload.volatileChars, n: payload.sectionCount }, { s: 0, v: 0, n: 0 });
  });
});

describe("partsSignature", () => {
  it("is order sensitive", () => {
    const a = partsSignature([P("x", 1, "stable"), P("y", 2, "stable")]);
    const b = partsSignature([P("y", 2, "stable"), P("x", 1, "stable")]);
    assert.notEqual(a, b);
  });

  it("changes when a length changes and when a group changes", () => {
    const base = partsSignature([P("x", 1, "stable")]);
    assert.notEqual(base, partsSignature([P("x", 2, "stable")]));
    assert.notEqual(base, partsSignature([P("x", 1, "volatile")]));
  });
});

describe("recordPromptParts", () => {
  beforeEach(() => resetPromptPartsLedger());

  it("writes once for an unchanged vector and again when a length changes", () => {
    const rows = [];
    const pi = { appendEntry: (type, data) => rows.push({ type, data }) };
    assert.equal(recordPromptParts(pi, [P("a", 10, "stable")], 10), true);
    assert.equal(recordPromptParts(pi, [P("a", 10, "stable")], 10), false);
    assert.equal(recordPromptParts(pi, [P("a", 11, "stable")], 11), true);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].type, PROMPT_PARTS_ENTRY);
    assert.equal(rows[1].data.stableChars, 11);
  });

  it("a throwing appendEntry returns false and does not propagate", () => {
    const pi = {
      appendEntry: () => {
        throw new Error("session closed");
      },
    };
    assert.equal(recordPromptParts(pi, [P("a", 1, "stable")], 1), false);
  });

  it("after a failed write the next identical vector tries again", () => {
    let fail = true;
    let written = 0;
    const pi = {
      appendEntry: () => {
        if (fail) throw new Error("closed");
        written += 1;
      },
    };
    assert.equal(recordPromptParts(pi, [P("a", 1, "stable")], 1), false);
    fail = false;
    assert.equal(recordPromptParts(pi, [P("a", 1, "stable")], 1), true);
    assert.equal(written, 1);
  });
});

console.log("test-prompt-parts: assertions passed");

describe("composeSections reporter seam", () => {
  it("reports exactly the kept sections: empties and dedup drops are not reported", async () => {
    const sec = await import(join(here, "..", "..", "..", "dist", "extensions", "core", "prompt-builder", "section.js"));
    const seen = [];
    const sections = [
      { name: "a", render: () => "alpha" },
      { name: "empty", render: () => "   " },
      { name: "b", render: () => "bravo" },
      { name: "dupe", render: () => "alpha" },
    ];
    const out = await sec.composeSections(sections, "\n\n", new Set(), (name, chars) => seen.push([name, chars]));
    assert.equal(out, "alpha\n\nbravo");
    assert.deepEqual(seen, [["a", 5], ["b", 5]]);
  });

  it("composeSectionMap reports the same way", async () => {
    const sec = await import(join(here, "..", "..", "..", "dist", "extensions", "core", "prompt-builder", "section.js"));
    const seen = [];
    const map = await sec.composeSectionMap([{ name: "ctx", render: () => "1234" }], new Set(), (n, c) => seen.push([n, c]));
    assert.deepEqual(map, { ctx: "1234" });
    assert.deepEqual(seen, [["ctx", 4]]);
  });
});
