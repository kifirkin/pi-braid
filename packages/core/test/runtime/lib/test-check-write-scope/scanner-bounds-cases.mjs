/**
 * Scanner-bound, resolution and allowlist cases for the check-write-scope
 * fixture: out-of-reach callee shapes, export-star and unscanned shims, TS/JSX
 * twin resolution, duplicate-declaration and shadowing bounds, lexer statement
 * heads, postfix operators, bracket captures and call-shape allowlisting.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { runCase } from "./harness.mjs";

export function registerScannerBoundsCases() {
  test("the callee shapes the header names as out of reach stay counted, not reported", () => {
    const cases = {
      "variable-bracket.ts": `import * as fs from "node:fs";
import { join } from "node:path";
const key = "writeFileSync";
fs[key](join(process.cwd(), "leak.json"), "{}");`,
      "concat-bracket.ts": `import * as fs from "node:fs";
import { join } from "node:path";
fs["write" + "FileSync"](join(process.cwd(), "leak.json"), "{}");`,
      "inline-require.ts": `const { join } = require("node:path");
require("node:fs").writeFileSync(join(process.cwd(), "leak.json"), "{}");`,
      "inline-import.ts": `import { join } from "node:path";
export async function save(): Promise<void> {
  (await import("node:fs")).writeFileSync(join(process.cwd(), "leak.json"), "{}");
}`,
      "fn-call.ts": `import { writeFileSync } from "node:fs";
import { join } from "node:path";
writeFileSync.call(null, join(process.cwd(), "leak.json"), "{}");`,
      "shell.ts": `import { execSync } from "node:child_process";
import { join } from "node:path";
export function prep(): void {
  execSync(\`mkdir -p "\${join(process.cwd(), "scratch")}"\`, { stdio: "ignore" });
  execSync("rm -f ./state.json", { stdio: "ignore" });
}`,
    };
    for (const [name, content] of Object.entries(cases)) {
      const { status, out } = runCase(`packages/core/src/${name}`, content);
      assert.equal(status, 0, `${name}: ${out}`);
      assert.match(out, /0 write sites/, `${name}: ${out}`);
    }
  });

  test("an export-star shim and an unscanned specifier stay out of reach", () => {
    const star = `import { writeFileSync } from "./shim.mjs";
import { join } from "node:path";
writeFileSync(join(process.cwd(), "leak.json"), "{}");`;
    const s = runCase("packages/core/src/export-star.ts", star, {
      "packages/core/src/shim.mjs": `export * from "node:fs";`,
    });
    assert.equal(s.status, 0, s.out);
    assert.match(s.out, /0 write sites/);

    const unscanned = `import { wf } from "pi-braid-lib/fs-extra";
import { join } from "node:path";
wf(join(process.cwd(), "leak.json"), "{}");`;
    const u = runCase("packages/core/src/unscanned.ts", unscanned);
    assert.equal(u.status, 0, u.out);
    assert.match(u.out, /0 write sites/);
  });

  test("a template base that starts at an interpolation stays out of reach", () => {
    const content = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
const file = join(process.cwd(), "state.json");
writeFileSync(\`\${file}.tmp-\${process.pid}\`, "{}");`;
    const { status, out } = runCase("packages/core/src/template-base.ts", content);
    assert.equal(status, 0, out);
    assert.match(out, /1 write sites/);
  });

  test("the allowlist matches the whole target, not a substring of it", () => {
    const sanctioned = `import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
const __dirname = "/repo/packages/core/scripts";
const REPO_ROOT = resolve(__dirname, "..", "..", "..");
const artifactPath = join(REPO_ROOT, "packages/core/schema/braid.schema.json");
mkdirSync(dirname(artifactPath), { recursive: true });
writeFileSync(artifactPath, "{}", "utf8");`;
    const clean = runCase("packages/core/scripts/gen-braid-schema.mjs", sanctioned);
    assert.equal(clean.status, 0, clean.out);
    assert.match(clean.out, /2 allowlisted/);

    // The reviewer's widening plant: the artifact name inside a cwd target.
    const widened = `${sanctioned}
writeFileSync(join(process.cwd(), "braid.schema.json.bak"), "{}");`;
    const w = runCase("packages/core/scripts/gen-braid-schema.mjs", widened);
    assert.equal(w.status, 1, w.out);
    assert.match(w.out, /gen-braid-schema\.mjs:8/);
    assert.match(w.out, /source-dir/);
  });

  test("the workers registry entry pins its argument, not its shape", () => {
    const sanctioned = `import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { getWorkersFilePath } from "../../config/braid-paths.js";
export function save(cwd?: string): void {
  const file = getWorkersFilePath(cwd ?? process.cwd());
  mkdirSync(dirname(file), { recursive: true });
}`;
    const clean = runCase("packages/core/src/lib/orchestrator/workers.ts", sanctioned);
    assert.equal(clean.status, 0, clean.out);
    assert.match(clean.out, /1 allowlisted/);

    const different = sanctioned.replace(
      "getWorkersFilePath(cwd ?? process.cwd())",
      "getWorkersFilePath(process.cwd())",
    );
    const d = runCase("packages/core/src/lib/orchestrator/workers.ts", different);
    assert.equal(d.status, 1, d.out);
    assert.match(d.out, /source-dir/);
  });

  test("a `.js` or `.mjs` specifier resolves to the scanned TypeScript module it names", () => {
    // The repo imports its sources with the emitted spelling
    // (`from "../../config/braid-paths.js"`), so the one-hop re-export rule has
    // to bridge `.js` -> `.ts` (and `.mjs` -> `.mts`); a base that keeps the
    // importer's extension never reaches the source file.
    const shim = `import { writeFileSync } from "node:fs";
export { writeFileSync as wf };`;
    const jsCaller = `import { wf } from "./ts-shim.js";
import { join } from "node:path";
export function save(): void {
  wf(join(process.cwd(), "leak.json"), "{}");
}`;
    const js = runCase("packages/core/src/reexport-js.ts", jsCaller, {
      "packages/core/src/ts-shim.ts": shim,
    });
    assert.equal(js.status, 1, js.out);
    assert.match(js.out, /packages\/core\/src\/reexport-js\.ts:4/);
    assert.match(js.out, /process\.cwd\(\)/);

    const mjsCaller = jsCaller.replace("./ts-shim.js", "./mts-shim.mjs");
    const mjs = runCase("packages/core/src/reexport-mjs.ts", mjsCaller, {
      "packages/core/src/mts-shim.mts": shim,
    });
    assert.equal(mjs.status, 1, mjs.out);
    assert.match(mjs.out, /packages\/core\/src\/reexport-mjs\.ts:4/);

    // A specifier that names no scanned module still stays out of reach.
    const unscanned = jsCaller.replace("./ts-shim.js", "pi-braid-lib/ts-shim.js");
    const u = runCase("packages/core/src/reexport-unscanned.ts", unscanned, {
      "packages/core/src/ts-shim.ts": shim,
    });
    assert.equal(u.status, 0, u.out);
    assert.match(u.out, /0 write sites/);
  });

  test("a name declared twice is judged against its last declaration", () => {
    // The binding table is per file, not per scope: a call site bound to an
    // earlier declaration of the same name is judged against the later one. That
    // is a documented bound, and this case pins both directions of it.
    const hazardousFirst = `import * as fs from "node:fs";
function pinnedDir(): string { return "/abs/pinned"; }
function append(): void {
  const dir = process.cwd();
  fs.mkdirSync(dir, { recursive: true });
}
const dir = pinnedDir();
export default append;`;
    const first = runCase("packages/core/src/dupname-first.ts", hazardousFirst);
    assert.equal(first.status, 0, first.out);
    assert.match(first.out, /1 write sites/);

    const hazardousLast = `import * as fs from "node:fs";
function pinnedDir(): string { return "/abs/pinned"; }
const dir = pinnedDir();
function append(): void {
  const dir = process.cwd();
  fs.mkdirSync(dir, { recursive: true });
}
export default append;`;
    const last = runCase("packages/core/src/dupname-last.ts", hazardousLast);
    assert.equal(last.status, 1, last.out);
    assert.match(last.out, /source-dir/);
  });

  test("a `for await` head keeps a quote-carrying regex from swallowing the file", () => {
    const fn = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
export async function f(ys: string[]): Promise<void> {
  for await (const y of ys) /['"]/.test(y);
  writeFileSync(join(process.cwd(), "leak.json"), "{}");
}`;
    const missed = runCase("packages/core/src/for-await-fn.ts", fn);
    assert.equal(missed.status, 1, missed.out);
    assert.match(missed.out, /packages\/core\/src\/for-await-fn\.ts:5/);
    assert.match(missed.out, /process\.cwd\(\)/);

    // ...while a call-shaped regex after the same head stays masked.
    const fp = `import { writeFileSync } from "node:fs";
export async function scan(ys: string[]): Promise<boolean> {
  for await (const y of ys) /writeFileSync("leak.json")/.test(y);
  return false;
}`;
    const clean = runCase("packages/core/src/for-await-regex.ts", fp);
    assert.equal(clean.status, 0, clean.out);
    assert.match(clean.out, /0 write sites/);
  });

  test("a postfix `++`/`--` before a division does not blank the assignment line", () => {
    const increment = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
let i = 1; const q = i++ / 2; writeFileSync(join(process.cwd(), "leak.json"), String(q));`;
    const inc = runCase("packages/core/src/postfix-increment.ts", increment);
    assert.equal(inc.status, 1, inc.out);
    assert.match(inc.out, /packages\/core\/src\/postfix-increment\.ts:3/);

    const decrement = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
let i = 1; const q = i-- / 2; writeFileSync(join(process.cwd(), "leak.json"), String(q));`;
    const dec = runCase("packages/core/src/postfix-decrement.ts", decrement);
    assert.equal(dec.status, 1, dec.out);
    assert.match(dec.out, /packages\/core\/src\/postfix-decrement\.ts:3/);
  });

  test("a capture through a plain quoted bracket key resolves", () => {
    const direct = `import * as fs from "node:fs";
import { join } from "node:path";
const wf = fs["writeFileSync"];
wf(join(process.cwd(), "leak.json"), "{}");`;
    const d = runCase("packages/core/src/bracket-capture.ts", direct);
    assert.equal(d.status, 1, d.out);
    assert.match(d.out, /packages\/core\/src\/bracket-capture\.ts:4/);
    assert.match(d.out, /process\.cwd\(\)/);

    const viaAlias = `import * as fs from "node:fs";
import { join } from "node:path";
const a = fs;
const wf = a["writeFileSync"];
wf(join(process.cwd(), "leak.json"), "{}");`;
    const v = runCase("packages/core/src/bracket-capture-alias.ts", viaAlias);
    assert.equal(v.status, 1, v.out);
    assert.match(v.out, /packages\/core\/src\/bracket-capture-alias\.ts:5/);
  });

  test("the allowlist keys a call shape: duplicates pass, a deeper spelling does not", () => {
    const sanctioned = `import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
const __dirname = "/repo";
const REPO_ROOT = resolve(__dirname, "..", "..", "..");
const artifactPath = join(REPO_ROOT, "packages/core/schema/braid.schema.json");
mkdirSync(dirname(artifactPath), { recursive: true });
writeFileSync(artifactPath, "{}", "utf8");`;

    // A duplicate of a sanctioned shape (same file, callee and expanded
    // argument) matches the entry: the allowlist sanctions a call shape, not a
    // one-off site.
    const duplicate = `${sanctioned}
writeFileSync(artifactPath, "{}");`;
    const dup = runCase("packages/core/scripts/gen-braid-schema.mjs", duplicate);
    assert.equal(dup.status, 0, dup.out);
    assert.match(dup.out, /3 allowlisted/);

    // The same target spelled as the expanded expression keys differently: the
    // key is the expanded argument, pinned at the call site's expansion depth
    // (a documented bound).
    const literal = `${sanctioned}
writeFileSync(join(resolve(__dirname, "..", "..", ".."), "packages/core/schema/braid.schema.json"), "{}");`;
    const lit = runCase("packages/core/scripts/gen-braid-schema.mjs", literal);
    assert.equal(lit.status, 1, lit.out);
    assert.match(lit.out, /source-dir/);
  });

  test("a local function shadowing an imported write-family name is reported", () => {
    // The binding table is import-based and the call is judged fail-loud: a
    // shadowing local of the same name does not hide the call site.
    const content = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
function writeFileSync(target: string, text: string): void { void target; void text; }
writeFileSync(join(process.cwd(), "leak.json"), "{}");`;
    const { status, out } = runCase("packages/core/src/shadow.ts", content);
    assert.equal(status, 1, out);
    assert.match(out, /packages\/core\/src\/shadow\.ts:4/);
  });

  test("the JSX extensions are scanned and reachable", () => {
    // The twin table maps `.js`/`.jsx` onto `.tsx`; the scan must see `.tsx`
    // files for those rows to name anything, and the extensionless candidates
    // cover the same extensions.
    const shim = `import { writeFileSync } from "node:fs";
export { writeFileSync as wf };`;
    const caller = (spec) => `import { wf } from "${spec}";
import { join } from "node:path";
export function save(): void {
  wf(join(process.cwd(), "leak.json"), "{}");
}`;

    const js = runCase("packages/core/src/tsx-js-caller.ts", caller("./tsx-shim.js"), {
      "packages/core/src/tsx-shim.tsx": shim,
    });
    assert.equal(js.status, 1, js.out);
    assert.match(js.out, /packages\/core\/src\/tsx-js-caller\.ts:4/);

    const jsx = runCase("packages/core/src/tsx-jsx-caller.ts", caller("./tsx-shim.jsx"), {
      "packages/core/src/tsx-shim.tsx": shim,
    });
    assert.equal(jsx.status, 1, jsx.out);

    const bare = runCase("packages/core/src/tsx-bare-caller.ts", caller("./tsx-shim"), {
      "packages/core/src/tsx-shim.tsx": shim,
    });
    assert.equal(bare.status, 1, bare.out);

    const own = runCase(
      "packages/core/src/plain-tsx.tsx",
      `import { writeFileSync } from "node:fs";
import { join } from "node:path";
export function save(): void {
  writeFileSync(join(process.cwd(), "leak.json"), "{}");
}`,
    );
    assert.equal(own.status, 1, own.out);
    assert.match(own.out, /packages\/core\/src\/plain-tsx\.tsx:4/);

    const control = runCase(
      "packages/core/src/tsx-control-caller.ts",
      caller("./tsx-shim.js"),
      { "packages/core/src/tsx-shim.tsx": `export const helper = (n: number): number => n + 1;` },
    );
    assert.equal(control.status, 0, control.out);
    assert.match(control.out, /0 write sites/);
  });
}
