/**
 * Comment-tolerance cases for the check-write-scope fixture: capture lines
 * continued by a comment, comments between capture tokens, comments inside a
 * member name, and the `await (p) / 2` division head.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { runCase } from "./harness.mjs";

export function registerCommentTokenCases() {
  test("a capture line continued by a comment still binds", () => {
    const dotted = `import * as fs from "node:fs";
import { join } from "node:path";
const wf = fs.writeFileSync // note
wf(join(process.cwd(), "leak.json"), "{}");`;
    const d = runCase("packages/core/src/comment-dotted.ts", dotted);
    assert.equal(d.status, 1, d.out);
    assert.match(d.out, /packages\/core\/src\/comment-dotted\.ts:4/);
    assert.match(d.out, /process\.cwd\(\)/);

    const bracket = `import * as fs from "node:fs";
import { join } from "node:path";
const wf = fs["writeFileSync"] // note
wf(join(process.cwd(), "leak.json"), "{}");`;
    const b = runCase("packages/core/src/comment-bracket.ts", bracket);
    assert.equal(b.status, 1, b.out);
    assert.match(b.out, /packages\/core\/src\/comment-bracket\.ts:4/);

    const destructured = `import * as fs from "node:fs";
import { join } from "node:path";
const { writeFileSync: wf } = fs /* note */
wf(join(process.cwd(), "leak.json"), "{}");`;
    const s = runCase("packages/core/src/comment-destructured.ts", destructured);
    assert.equal(s.status, 1, s.out);
    assert.match(s.out, /packages\/core\/src\/comment-destructured\.ts:4/);

    // The no-comment control is the same binding, and a receiver that is not an
    // fs namespace binds nothing through the same spelling.
    const control = `import * as fs from "node:fs";
import { join } from "node:path";
const wf = fs.writeFileSync;
wf(join(process.cwd(), "leak.json"), "{}");`;
    const c = runCase("packages/core/src/comment-control.ts", control);
    assert.equal(c.status, 1, c.out);

    const nonFs = `import { join } from "node:path";
const wf = widget.writeFileSync // note
wf(join(process.cwd(), "leak.json"), "{}");`;
    const n = runCase("packages/core/src/comment-nonfs.ts", nonFs);
    assert.equal(n.status, 0, n.out);
    assert.match(n.out, /0 write sites/);
  });

  test("`await (p) / 2` stays a division, not a regex", () => {
    // An `await` before a `(` is not a statement head: the `/` after the `)` is
    // a division, so the write sharing the line is still scanned.
    const content = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
export async function f(p: number): Promise<void> {
  const q = await (p) / 2; writeFileSync(join(process.cwd(), "leak.json"), String(q));
}`;
    const { status, out } = runCase("packages/core/src/await-division.ts", content);
    assert.equal(status, 1, out);
    assert.match(out, /packages\/core\/src\/await-division\.ts:4/);
    assert.match(out, /process\.cwd\(\)/);
  });

  test("a comment between the tokens of a capture does not break the binding", () => {
    // A comment is whitespace inside a statement, so each spelling binds `wf` to
    // `writeFileSync` exactly as its comment-free twin does.
    const capture = (line) => `import * as fs from "node:fs";
import { join } from "node:path";
${line}
wf(join(process.cwd(), "leak.json"), "{}");`;
    for (const line of [
      "const wf /* x */ = fs.writeFileSync",
      "const wf = /* x */ fs.writeFileSync",
      'const wf = fs[/* x */ "writeFileSync"]',
      'const wf = fs /* x */ ["writeFileSync"]',
      "const wf /* x */: typeof fs.writeFileSync = fs.writeFileSync",
      "const { writeFileSync: wf } /* x */ = fs",
    ]) {
      const { status, out } = runCase("packages/core/src/comment-tokens.ts", capture(line));
      assert.equal(status, 1, `${line}: ${out}`);
      assert.match(out, /packages\/core\/src\/comment-tokens\.ts:4/, `${line}: ${out}`);
      assert.match(out, /process\.cwd\(\)/, `${line}: ${out}`);
    }

    // A receiver that is not an fs namespace still binds nothing through the
    // same spelling, and a capture named only in a comment is not a site.
    for (const [content, label] of [
      [
        `import { join } from "node:path";
const wf = widget.writeFileSync /* x */
wf(join(process.cwd(), "leak.json"), "{}");`,
        "a non-fs receiver",
      ],
      ["// const wf = fs.writeFileSync /* x */", "a comment only"],
    ]) {
      const { status, out } = runCase("packages/core/src/comment-tokens-control.ts", content);
      assert.equal(status, 0, `${label}: ${out}`);
      assert.match(out, /0 write sites/, `${label}: ${out}`);
    }
  });

  test("a comment inside a name does not hide the write", () => {
    // A comment is whitespace to the language, so the scan reads the source with
    // its comments deleted: `fs.write` ⟪comment⟫ `FileSync` is the member chain
    // `fs.writeFileSync`, and a capture's own tokens join the same way.
    for (const [label, content, line] of [
      [
        "a split call",
        `import { join } from "node:path";
import * as fs from "node:fs";
fs.write/* x */FileSync(join(process.cwd(), "leak.json"), "{}");`,
        3,
      ],
      [
        "a split capture",
        `import { join } from "node:path";
import * as fs from "node:fs";
const wf = fs.write/* x */FileSync;
wf(join(process.cwd(), "leak.json"), "{}");`,
        4,
      ],
      [
        "a split destructured capture",
        `import { join } from "node:path";
import * as fs from "node:fs";
const { write/* x */FileSync: wf } = fs;
wf(join(process.cwd(), "leak.json"), "{}");`,
        4,
      ],
      [
        "a split import specifier",
        `import { join } from "node:path";
import { write/* x */FileSync } from "node:fs";
writeFileSync(join(process.cwd(), "leak.json"), "{}");`,
        3,
      ],
    ]) {
      const { status, out } = runCase("packages/core/src/comment-inside-name.ts", content);
      assert.equal(status, 1, `${label}: ${out}`);
      assert.match(
        out,
        new RegExp(`packages/core/src/comment-inside-name\\.ts:${line}`),
        `${label}: ${out}`,
      );
      assert.match(out, /process\.cwd\(\)/, `${label}: ${out}`);
    }

    // A comment inside a quoted bracket key is inside a string, so the key
    // really is a different name and no write-family call is resolved; a split
    // on a receiver that is not an fs namespace resolves to nothing, and a
    // comment on its own is not a site.
    for (const [label, content] of [
      [
        "a quoted key that really differs",
        `import { join } from "node:path";
import * as fs from "node:fs";
fs["write/* x */FileSync"](join(process.cwd(), "leak.json"), "{}");`,
      ],
      [
        "a non-fs receiver",
        `import { join } from "node:path";
import * as fs from "node:fs";
const wf = widget.write/* x */FileSync;
wf(join(process.cwd(), "leak.json"), "{}");`,
      ],
      ["a comment only", `// fs.write/* x */FileSync(join(process.cwd(), "leak.json"))`],
    ]) {
      const { status, out } = runCase("packages/core/src/comment-inside-name-control.ts", content);
      assert.equal(status, 0, `${label}: ${out}`);
      assert.match(out, /0 write sites/, `${label}: ${out}`);
    }
  });
}
