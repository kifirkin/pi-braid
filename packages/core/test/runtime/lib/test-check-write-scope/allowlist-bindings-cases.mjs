/**
 * Allowlist, cross-module alias and lexer-token cases for the check-write-scope
 * fixture: allowlist call keying, flat package trees, fs/promises and
 * dynamic-import aliases, re-exports, template and regex token boundaries, and
 * the remaining binding spellings.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { runCase } from "./harness.mjs";

export function registerAllowlistBindingsCases() {
  test("the allowlist sanctions a call, not a file", () => {
    const sanctioned = `import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
const __dirname = "/repo";
const REPO_ROOT = resolve(__dirname, "..", "..", "..");
const artifactPath = join(REPO_ROOT, "packages/core/schema/braid.schema.json");
mkdirSync(dirname(artifactPath), { recursive: true });
writeFileSync(artifactPath, "{}", "utf8");`;
    const clean = runCase("packages/core/scripts/gen-braid-schema.mjs", sanctioned);
    assert.equal(clean.status, 0, clean.out);
    assert.match(clean.out, /2 allowlisted/);

    // The reviewer's plant: a new cwd write appended to an allowlisted file.
    const planted = `${sanctioned}
writeFileSync(join(process.cwd(), "schema-leak.json"), "{}");`;
    const dirty = runCase("packages/core/scripts/gen-braid-schema.mjs", planted);
    assert.equal(dirty.status, 1, dirty.out);
    assert.match(dirty.out, /gen-braid-schema\.mjs:8/);
    assert.match(dirty.out, /source-dir/);
  });

  test("a plant under a flat package tree is reported", () => {
    const content = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
writeFileSync(join(process.cwd(), "leak.json"), "{}");`;
    for (const pkg of ["contrib", "providers", "skills"]) {
      const { status, out } = runCase(`packages/${pkg}/leak.ts`, content);
      assert.equal(status, 1, `${pkg}: ${out}`);
      assert.match(out, new RegExp(`packages/${pkg}/leak\\.ts:3`));
    }
  });

  test("an aliased write from node:fs/promises resolves like its node:fs twin", () => {
    const absolute = `import { writeFile as wf } from "node:fs/promises";
import { join } from "node:path";
export async function save(): Promise<void> {
  await wf(join(process.cwd(), "leak.json"), "{}");
}`;
    const a = runCase("packages/core/src/promises-alias.ts", absolute);
    assert.equal(a.status, 1, a.out);
    assert.match(a.out, /packages\/core\/src\/promises-alias\.ts:4/);
    assert.match(a.out, /process\.cwd\(\)/);

    const relative = `import { appendFile as af } from "node:fs/promises";
export async function save(): Promise<void> {
  await af("out.json", "{}");
}`;
    const r = runCase("packages/core/src/promises-relative.ts", relative);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /relative-literal/);
    assert.match(r.out, /out\.json/);
  });

  test("a write bound from a dynamic import resolves", () => {
    const destructured = `import { join } from "node:path";
export async function save(): Promise<void> {
  const { writeFile: wf } = await import("node:fs/promises");
  await wf(join(process.cwd(), "leak.json"), "{}");
}`;
    const d = runCase("packages/core/src/dynamic-destructured.ts", destructured);
    assert.equal(d.status, 1, d.out);
    assert.match(d.out, /packages\/core\/src\/dynamic-destructured\.ts:4/);

    const namespace = `import { join } from "node:path";
export async function save(): Promise<void> {
  const fsp = await import("node:fs");
  await fsp.writeFile(join(process.cwd(), "leak.json"), "{}");
}`;
    const n = runCase("packages/core/src/dynamic-namespace.ts", namespace);
    assert.equal(n.status, 1, n.out);
    assert.match(n.out, /packages\/core\/src\/dynamic-namespace\.ts:4/);
  });

  test("a template based at an interpolated relative literal is reported", () => {
    const content = `import { writeFileSync } from "node:fs";
export function save(): void {
  writeFileSync(\`\${'.'}/leak.json\`, "{}");
}`;
    const { status, out } = runCase("packages/core/src/template-interpolated.ts", content);
    assert.equal(status, 1, out);
    assert.match(out, /packages\/core\/src\/template-interpolated\.ts:3/);
    assert.match(out, /relative-literal/);

    // ...while a genuinely dynamic base stays out of reach (a documented bound).
    const dynamic = `import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
export function save(): void {
  writeFileSync(\`\${tmpdir()}/scratch.json\`, "{}");
}`;
    const d = runCase("packages/core/src/template-dynamic.ts", dynamic);
    assert.equal(d.status, 0, d.out);
    assert.match(d.out, /1 write sites/);
  });

  test("a write-family alias re-exported from a local module resolves", () => {
    const shim = `import { writeFileSync } from "node:fs";
export { writeFileSync as wf };`;
    const content = `import { wf } from "./shim.mjs";
import { join } from "node:path";
export function save(): void {
  wf(join(process.cwd(), "leak.json"), "{}");
}`;
    const { status, out } = runCase("packages/core/src/reexport.ts", content, {
      "packages/core/src/shim.mjs": shim,
    });
    assert.equal(status, 1, out);
    assert.match(out, /packages\/core\/src\/reexport\.ts:4/);
    assert.match(out, /process\.cwd\(\)/);
  });

  test("an alias named only in a comment does not register", () => {
    const content = `// import { writeFileSync as wf } from "node:fs" — prose, not a binding
function wf(target: string, text: string): void {
  void target;
  void text;
}
export function save(): void {
  wf("not-a-write.json", "{}");
}`;
    const { status, out } = runCase("packages/core/src/comment-alias.ts", content);
    assert.equal(status, 0, out);
    assert.match(out, /0 write sites/);
  });

  test("a write inside a template interpolation is not lost to a `}` in a regex or comment", () => {
    const afterRegex = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
const s = \`prefix \${/\\}/.test(name) ? writeFileSync(join(process.cwd(), "leak.json"), "{}") : "no"}\`;
export default s;`;
    const r = runCase("packages/core/src/interp-regex.ts", afterRegex);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /packages\/core\/src\/interp-regex\.ts:3/);
    assert.match(r.out, /process\.cwd\(\)/);

    const afterComment = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
const s = \`\${/* } */ writeFileSync(join(process.cwd(), "leak.json"), "{}")}\`;
export default s;`;
    const c = runCase("packages/core/src/interp-comment.ts", afterComment);
    assert.equal(c.status, 1, c.out);
    assert.match(c.out, /packages\/core\/src\/interp-comment\.ts:3/);
    assert.match(c.out, /process\.cwd\(\)/);
  });

  test("a quote inside a regex after a keyword no longer swallows the file", () => {
    const content = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
export function isQuoted(s: string): boolean { return /['"]/.test(s); }
writeFileSync(join(process.cwd(), "leak.json"), "{}");`;
    const { status, out } = runCase("packages/core/src/regex-quote.ts", content);
    assert.equal(status, 1, out);
    assert.match(out, /packages\/core\/src\/regex-quote\.ts:4/);
    assert.match(out, /process\.cwd\(\)/);
  });

  test("a call-shaped regex is a regex after a statement head, not after a block", () => {
    const afterHead = `import { writeFileSync } from "node:fs";
export function scan(line: string): boolean {
  if (!line) /writeFileSync("leak.json")/.test(line);
  return false;
}`;
    const head = runCase("packages/core/src/regex-head.ts", afterHead);
    assert.equal(head.status, 0, head.out);

    // A regex whose first token follows a `}` that closed a block is the one
    // position the heuristic still reads as a division: a documented residual.
    const afterBlock = `import { writeFileSync } from "node:fs";
if (1 > 2) {} /writeFileSync("leak.json")/.test("x");`;
    const block = runCase("packages/core/src/regex-block.ts", afterBlock);
    assert.equal(block.status, 1, block.out);
    assert.match(block.out, /relative-literal/);
  });

  test("an import-equals, a require promises destructuring and a namespace-member destructuring resolve", () => {
    const importEquals = `import fs = require("node:fs");
import { join } from "node:path";
fs.writeFileSync(join(process.cwd(), "leak.json"), "{}");`;
    const ie = runCase("packages/core/src/import-equals.ts", importEquals);
    assert.equal(ie.status, 1, ie.out);
    assert.match(ie.out, /packages\/core\/src\/import-equals\.ts:3/);

    const requirePromises = `const { promises: p } = require("node:fs");
const { join } = require("node:path");
p.writeFile(join(process.cwd(), "leak.json"), "{}");`;
    const rp = runCase("packages/core/src/require-promises.ts", requirePromises);
    assert.equal(rp.status, 1, rp.out);
    assert.match(rp.out, /packages\/core\/src\/require-promises\.ts:3/);

    const barePromises = `const { promises } = require("node:fs");
const { join } = require("node:path");
promises.writeFile(join(process.cwd(), "leak.json"), "{}");`;
    const bp = runCase("packages/core/src/require-promises-bare.ts", barePromises);
    assert.equal(bp.status, 1, bp.out);

    const namespaceMember = `import * as fs from "node:fs";
import { join } from "node:path";
const { writeFileSync } = fs.promises;
writeFileSync(join(process.cwd(), "leak.json"), "{}");`;
    const nm = runCase("packages/core/src/fs-promises.ts", namespaceMember);
    assert.equal(nm.status, 1, nm.out);
    assert.match(nm.out, /packages\/core\/src\/fs-promises\.ts:4/);
  });

  test("an assignment, a second declarator and a bound capture all resolve", () => {
    const assigned = `import * as fs from "node:fs";
import { join } from "node:path";
let wf;
wf = fs.writeFileSync;
wf(join(process.cwd(), "leak.json"), "{}");`;
    const a = runCase("packages/core/src/assigned.ts", assigned);
    assert.equal(a.status, 1, a.out);
    assert.match(a.out, /packages\/core\/src\/assigned\.ts:5/);

    const multiDeclarator = `import * as fs from "node:fs";
import { join } from "node:path";
const wf = fs.writeFileSync, md = fs.mkdirSync;
wf(join(process.cwd(), "leak.json"), "{}");
md(join(process.cwd(), "leak-dir"));`;
    const m = runCase("packages/core/src/multi-declarator.ts", multiDeclarator);
    assert.equal(m.status, 1, m.out);
    assert.match(m.out, /packages\/core\/src\/multi-declarator\.ts:4/);

    const bound = `import * as fs from "node:fs";
import { join } from "node:path";
const wf = fs.writeFileSync.bind(fs);
wf(join(process.cwd(), "leak.json"), "{}");`;
    const b = runCase("packages/core/src/bound.ts", bound);
    assert.equal(b.status, 1, b.out);
    assert.match(b.out, /packages\/core\/src\/bound\.ts:4/);
  });
}
