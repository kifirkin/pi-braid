/**
 * test-check-write-scope.mjs — the production scan refuses a write whose
 * target can resolve into the session's project.
 *
 * The check reads the working tree of its own repo root, so each case runs a
 * copy of the script against a throwaway tree it owns and removes afterward.
 * The real checkout is never touched.
 *
 * Cases:
 *   1. a target resolved through a helper call is neutral -> exit 0
 *   2. `process.cwd()` in the target expression -> exit 1, naming file + line
 *   3. a bare relative literal target -> exit 1
 *   4. a `HOME || "."` fallback chain -> exit 1 (cwd-relative when unset)
 *   5. the same cwd base laundered through a local `const` -> exit 1
 *   6. `openSync(path, "r")` is a read -> exit 0; a write mode -> exit 1
 *   7. a test-tree file under a *scanned* root is out of scope -> exit 0
 *   8. a write-family call through a named import alias -> exit 1 naming the line
 *   9. an aliased `openSync` with a read mode is not a write -> exit 0
 *  10. namespace bracket access (`fs["writeFileSync"]`) -> exit 1
 *  11. a capture (`const wf = fs.writeFileSync`) -> exit 1
 *  12. a destructured capture (`const { writeFileSync: wf } = fs`) -> exit 1
 *  13. `process.env.PWD` is a cwd source -> exit 1
 *  14. a relative target built without `path.join` (`["out","x"].join("/")`) -> exit 1
 *  15. a write-family name only in a comment or a string is not a site -> exit 0
 *  16. a non-fs method with a write-family name (`new Widget().mkdir(...)`) -> exit 0
 *  17. the allowlist sanctions a call, not a file: the sanctioned call alone is
 *      allowlisted -> exit 0; a second cwd write in the same file -> exit 1
 *  18. the flat package trees are scanned: a plant under `packages/contrib`,
 *      `packages/providers` or `packages/skills` is reported -> exit 1
 *  19. an alias from `node:fs/promises` (absolute and relative targets) -> exit 1
 *  20. a write bound from a dynamic import (destructured and namespace) -> exit 1
 *  21. a template based at an interpolated relative literal -> exit 1, while a
 *      genuinely dynamic base stays out of reach -> exit 0
 *  22. a write-family alias re-exported from a scanned local module -> exit 1
 *  23. an alias named only in a comment (a local function of the same name) is
 *      not a site -> exit 0
 *  24. a write inside `${…}` after a regex carrying `}` -> exit 1
 *  25. the same after a block comment carrying `}` -> exit 1
 *  26. `return /['"]/` followed by a cwd write -> exit 1 (the regex is a
 *      literal, not the division its last letter suggested)
 *  27. a call-shaped regex after a statement head's `)` -> exit 0, while one
 *      after a block-closing `}` is still reported (a documented residual)
 *  28. the remaining binding spellings resolve: `import fs = require(...)`,
 *      `const { promises: p } = require(...)`, `const { wf } = fs.promises`,
 *      `let wf; wf = fs.writeFileSync`, a second declarator and
 *      `.bind(receiver)` -> exit 1 each
 *  29. shapes the header names as out of reach stay out of reach and stay
 *      counted rather than reported: `fs[key]`, `fs["write" + "FileSync"]`,
 *      `require("node:fs").writeFileSync(...)`, `writeFileSync.call(…)`, an
 *      `export *` shim, an unscanned specifier, a template base that starts
 *      at an interpolation, and an `execSync` shell write -> exit 0
 *  30. the allowlist matches the whole target, not a substring: a cwd write
 *      naming `braid.schema.json` is a finding, and so is the workers call
 *      with a different argument, while the sanctioned calls stay allowlisted
 *  31. a name declared twice in one file is judged against its LAST
 *      declaration -> exit 0 when the hazardous declaration comes first, exit 1
 *      when it comes last (a documented bound, pinned in both directions)
 *  32. a `.js`/`.mjs` specifier naming a scanned TypeScript re-export shim
 *      resolves through the TS twin (the repo's own import spelling) -> exit 1
 *  33. a `for await (…)` head is a statement head: a quote-carrying regex
 *      after it does not swallow the file (a cwd write on the next line ->
 *      exit 1), while a call-shaped regex after it stays masked -> exit 0
 *  34. a postfix `++`/`--` before a division does not blank the rest of the
 *      line, so a same-line cwd write is reported -> exit 1
 *  35. a capture through a plain quoted bracket key (`const wf =
 *      fs["writeFileSync"]`, including through a namespace alias) -> exit 1
 *  36. the allowlist keys a call shape: a duplicate of a sanctioned call is
 *      allowlisted, the same target spelled at its expanded form is a finding
 *  37. a local function shadowing an imported write-family name is reported
 *      (the real, fail-loud behaviour, pinned) -> exit 1
 *  38. the JSX extensions are scanned and reachable: a `.js`/`.jsx` specifier
 *      naming a `.tsx` re-export shim, an extensionless specifier naming the
 *      same module, and a `.tsx` module writing on its own -> exit 1 each,
 *      while a `.tsx` shim with no write export stays out of reach -> exit 0
 *  39. a capture line continued by a comment (`const wf = fs.writeFileSync //
 *      note`, and the bracket and destructured spellings) still binds -> exit
 *      1 each, while the no-comment control and a non-fs receiver stay as
 *      they are
 *  40. `await (p) / 2` is a division, not a regex: a cwd write on the same
 *      line as the division is reported -> exit 1 (an `await` statement head
 *      is only transparent after `for`)
 *  41. a comment between the tokens of a capture does not break the binding:
 *      before the `=`, after the `=`, inside a quoted bracket key and before a
 *      destructured `=` -> exit 1 each, while a non-fs receiver and a capture
 *      named only in a comment stay clean -> exit 0
 *  42. a comment inside a name does not hide it: the scan reads the source with
 *      its comments deleted, so `fs.write` ⟪comment⟫ `FileSync` is the member
 *      chain `fs.writeFileSync` — a split call, a split capture, a split
 *      destructured capture and a split import specifier are each reported at
 *      the line the write sits on -> exit 1, while a split that only looks
 *      split (inside a quoted bracket key, whose string really differs) and a
 *      split non-fs receiver stay clean -> exit 0
 *
 * The cases after the first fifteen live in sibling modules under
 * test-check-write-scope/, registered at load from this entry; the suite runner
 * counts only this file (the part modules are declared non-fixtures in
 * fixture-manifest.json).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { runCase, CLEAN } from "./test-check-write-scope/harness.mjs";
import { registerAllowlistBindingsCases } from "./test-check-write-scope/allowlist-bindings-cases.mjs";
import { registerScannerBoundsCases } from "./test-check-write-scope/scanner-bounds-cases.mjs";
import { registerCommentTokenCases } from "./test-check-write-scope/comment-token-cases.mjs";

test("a caller-supplied path is neutral (exit 0, counts reported)", () => {
  const { status, out } = runCase("packages/core/src/clean.ts", CLEAN);
  assert.equal(status, 0, out);
  assert.match(out, /check-write-scope: clean/);
  assert.match(out, /write sites/);
});

test("a process.cwd() target is reported with file and line", () => {
  const content = `import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
const projectPath = join(process.cwd(), ".pi", "settings.json");
mkdirSync(dirname(projectPath), { recursive: true });`;
  const { status, out } = runCase("packages/core/src/leak.ts", content);
  assert.equal(status, 1, out);
  assert.match(out, /packages\/core\/src\/leak\.ts:4/);
  assert.match(out, /process\.cwd\(\)/);
  assert.match(out, /1 write\(s\) can resolve into the project/);
});

test("a bare relative literal target is reported", () => {
  const content = `import { writeFileSync } from "node:fs";
writeFileSync("settings.json", "{}");`;
  const { status, out } = runCase("packages/core/src/relative.ts", content);
  assert.equal(status, 1, out);
  assert.match(out, /relative-literal/);
  assert.match(out, /settings\.json/);
});

test('a HOME fallback chain ending in "." is reported', () => {
  const content = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
const home = process.env.HOME || process.env.USERPROFILE || ".";
writeFileSync(join(home, ".key-ring-state.json"), "{}");`;
  const { status, out } = runCase("packages/core/src/fallback.ts", content);
  assert.equal(status, 1, out);
  assert.match(out, /dot-fallback/);
});

test("a cwd base laundered through a local const is still reported", () => {
  const content = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
const out = join(process.cwd(), "stats.json");
writeFileSync(out, "{}");`;
  const { status, out } = runCase("packages/core/src/laundered.ts", content);
  assert.equal(status, 1, out);
  assert.match(out, /packages\/core\/src\/laundered\.ts:4/);
});

test('openSync with a read mode is not a write; a write mode is', () => {
  const readCase = `import { openSync, closeSync } from "node:fs";
import { join } from "node:path";
const fd = openSync(join(process.cwd(), "log.txt"), "r");
closeSync(fd);`;
  const read = runCase("packages/core/src/read-only.ts", readCase);
  assert.equal(read.status, 0, read.out);

  const writeCase = `import { openSync, closeSync } from "node:fs";
import { join } from "node:path";
const fd = openSync(join(process.cwd(), "log.txt"), "w");
closeSync(fd);`;
  const write = runCase("packages/core/src/write-mode.ts", writeCase);
  assert.equal(write.status, 1, write.out);
  assert.match(write.out, /packages\/core\/src\/write-mode\.ts:3/);
});

test("a test-tree file under a scanned root is out of the production scope", () => {
  // `packages/contrib/**` is inside a scan root, so this case is decided by
  // the test-tree exclusion and by nothing else.
  const { status, out } = runCase(
    "packages/contrib/test/leak.test.mjs",
    `import { writeFileSync } from "node:fs";
import { join } from "node:path";
writeFileSync(join(process.cwd(), "x.json"), "{}");`,
  );
  assert.equal(status, 0, out);
  assert.match(out, /check-write-scope: clean/);
});

test("a write-family call through a named import alias is still the write it is", () => {
  const content = `import { writeFileSync as wf } from "node:fs";
import { join as j } from "node:path";
export function probe() { wf(j(process.cwd(), "x.json"), "x"); }`;
  const { status, out } = runCase("packages/core/src/alias.ts", content);
  assert.equal(status, 1, out);
  assert.match(out, /packages\/core\/src\/alias\.ts:3/, out);
  assert.match(out, /process\.cwd\(\)/);
  assert.match(out, /1 write\(s\) can resolve into the project/);
});

test("an aliased openSync keeps its read mode (a read is not a write)", () => {
  const content = `import { openSync as o, closeSync as c } from "node:fs";
import { join as j } from "node:path";
const fd = o(j(process.cwd(), "log.txt"), "r");
c(fd);`;
  const { status, out } = runCase("packages/core/src/alias-read.ts", content);
  assert.equal(status, 0, out);
  assert.match(out, /check-write-scope: clean/);
});

test("namespace bracket access, a capture and a destructured capture all resolve", () => {
  const bracket = `import * as fs from "node:fs";
import { join } from "node:path";
fs["writeFileSync"](join(process.cwd(), "leak.json"), "{}");`;
  const b = runCase("packages/core/src/bracket.ts", bracket);
  assert.equal(b.status, 1, b.out);
  assert.match(b.out, /packages\/core\/src\/bracket\.ts:3/);
  assert.match(b.out, /process\.cwd\(\)/);

  const capture = `import * as fs from "node:fs";
import { join } from "node:path";
const wf = fs.writeFileSync;
wf(join(process.cwd(), "leak.json"), "{}");`;
  const c = runCase("packages/core/src/capture.ts", capture);
  assert.equal(c.status, 1, c.out);
  assert.match(c.out, /packages\/core\/src\/capture\.ts:4/);

  const destructured = `import * as fs from "node:fs";
import { join } from "node:path";
const { writeFileSync: wf } = fs;
wf(join(process.cwd(), "leak.json"), "{}");`;
  const d = runCase("packages/core/src/destructured.ts", destructured);
  assert.equal(d.status, 1, d.out);
  assert.match(d.out, /packages\/core\/src\/destructured\.ts:4/);
});

test("optional chaining, a template bracket key and require captures resolve", () => {
  const optional = `import * as fs from "node:fs";
import { join } from "node:path";
fs?.writeFileSync(join(process.cwd(), "leak.json"), "{}");`;
  const o = runCase("packages/core/src/optional.ts", optional);
  assert.equal(o.status, 1, o.out);
  assert.match(o.out, /packages\/core\/src\/optional\.ts:3/);

  const templateKey = `import * as fs from "node:fs";
import { join } from "node:path";
fs[\`writeFileSync\`](join(process.cwd(), "leak.json"), "{}");`;
  const k = runCase("packages/core/src/template-key.ts", templateKey);
  assert.equal(k.status, 1, k.out);
  assert.match(k.out, /packages\/core\/src\/template-key\.ts:3/);

  const promises = `import * as fs from "node:fs";
import { join } from "node:path";
const { promises: fsp } = fs;
fsp.writeFile(join(process.cwd(), "leak.json"), "{}");`;
  const p = runCase("packages/core/src/promises.ts", promises);
  assert.equal(p.status, 1, p.out);
  assert.match(p.out, /packages\/core\/src\/promises\.ts:4/);

  const requireCase = `const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
writeFileSync(join(process.cwd(), "leak.json"), "{}");`;
  const r = runCase("packages/core/src/require.ts", requireCase);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /packages\/core\/src\/require\.ts:3/);
});

test("process.env.PWD is a cwd source", () => {
  const content = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
writeFileSync(join(process.env.PWD, "leak.json"), "{}");`;
  const { status, out } = runCase("packages/core/src/pwd.ts", content);
  assert.equal(status, 1, out);
  assert.match(out, /process\.env\.PWD/);
});

test("a relative target built without path.join is reported", () => {
  const content = `import { writeFileSync } from "node:fs";
writeFileSync(["out", "leak.json"].join("/"), "{}");`;
  const { status, out } = runCase("packages/core/src/array-join.ts", content);
  assert.equal(status, 1, out);
  assert.match(out, /relative-literal/);
  assert.match(out, /out/);
});

test("a write-family name only in a comment or a string is not a site", () => {
  const comment = `export const NOTE = "do not";
// never do this: writeFileSync("out.json", "{}")
export function noop(): void {}`;
  const c = runCase("packages/core/src/comment.ts", comment);
  assert.equal(c.status, 0, c.out);
  assert.match(c.out, /0 write sites/);

  const stringCase = `export const doc = 'call writeFileSync("out.json") only in tests';`;
  const s = runCase("packages/core/src/string.ts", stringCase);
  assert.equal(s.status, 0, s.out);
  assert.match(s.out, /0 write sites/);
});

test("a non-fs method with a write-family name is not a write", () => {
  const content = `export class Widget { mkdir(target: string): void { void target; } }
new Widget().mkdir("relative/dir");`;
  const { status, out } = runCase("packages/core/src/widget.ts", content);
  assert.equal(status, 0, out);
  assert.match(out, /0 write sites/);
});

registerAllowlistBindingsCases();
registerScannerBoundsCases();
registerCommentTokenCases();
