/**
 * What each shipped package needs at runtime must be inside its tarball, and
 * every bare import must be something the pi loader aliases or the package
 * declares as a dependency.
 *
 * Two release failures motivate the check, and each case walks the same paths
 * a packer walks without running npm:
 *
 *   - a package whose `files` whitelist only lists `*.ts` ships its top-level
 *     sources but drops a subdirectory those sources import (providers 1.1.6
 *     lost key-ring/ and outage-watch/)
 *   - a package that names a host-runtime library only as a peerDependency
 *     ships a source file importing it that npm never installs, because the
 *     loader aliases a fixed set and does not forward peers (core 0.54.0 lost
 *     @earendil-works/pi-codemode that way)
 *
 * The scanner reads TypeScript ASTs from the real workspace manifests, so a
 * new extension entry, a new relative import or a new bare specifier is
 * covered without a hand-maintained file list. Entries that name compiled
 * output (core and telegram declare `./dist/index.js`) walk their `.js`
 * import closure the same way a source entry walks `.ts`. The planted
 * controls at the end prove each arm can redden: an omitted subdirectory, an
 * omitted subdirectory reached from compiled output, an undeclared bare
 * import, and a clean package that must pass.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { builtinModules } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((name) => `node:${name}`),
]);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../../../..");
const PACKAGES_DIR = path.join(REPO_ROOT, "packages");
const SHIPPED_PACKAGES = ["core", "providers", "telegram", "contrib"];

/**
 * The aliases pi-core wires into the module loader (its plugin host and the
 * four packages whose entry points the extension runtime exposes). A bare
 * specifier matching one of these prefixes resolves without npm installing it.
 */
const LOADER_ALIASES = [
  /^@earendil-works\/pi-coding-agent(\/|$)/,
  /^@earendil-works\/pi-agent-core(\/|$)/,
  /^@earendil-works\/pi-tui(\/|$)/,
  /^@earendil-works\/pi-ai(\/|$)/,
  /^@mariozechner\/pi-coding-agent(\/|$)/,
  /^@mariozechner\/pi-agent-core(\/|$)/,
  /^@mariozechner\/pi-tui(\/|$)/,
  /^@mariozechner\/pi-ai(\/|$)/,
  /^typebox(\/|$)/,
  /^@sinclair\/typebox(\/|$)/,
];

function escapeRegex(text) {
  return text.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

/** Compile one npm `files` pattern: `**` spans zero or more path segments, `*` stops at `/`. */
function patternMatches(pattern, relativePath) {
  if (pattern.endsWith("/")) {
    const dir = pattern.slice(0, -1);
    return relativePath === dir || relativePath.startsWith(`${dir}/`);
  }
  if (!pattern.includes("*")) {
    return relativePath === pattern;
  }
  let source = "";
  for (let i = 0; i < pattern.length; ) {
    if (pattern.startsWith("**/", i)) {
      source += "(?:.*/)?";
      i += 3;
    } else if (pattern.startsWith("/**", i) && i + 3 === pattern.length) {
      source += "(?:/.*)?";
      i += 3;
    } else if (pattern.startsWith("**", i)) {
      source += ".*";
      i += 2;
    } else if (pattern[i] === "*") {
      source += "[^/]*";
      i += 1;
    } else {
      source += escapeRegex(pattern[i]);
      i += 1;
    }
  }
  return new RegExp(`^${source}$`).test(relativePath);
}

export function includedInFiles(relativePath, files) {
  let included = false;
  for (const raw of files ?? []) {
    const negated = raw.startsWith("!");
    const pattern = (negated ? raw.slice(1) : raw).replace(/^\.\//, "");
    if (patternMatches(pattern, relativePath)) {
      included = !negated;
    }
  }
  return included;
}

/** Static and dynamic runtime imports/re-exports; type-only forms are skipped. */
export function runtimeSpecifiers(sourceText, fileName) {
  const sourceFile = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const specifiers = [];

  function importHasRuntimeValue(node) {
    const clause = node.importClause;
    if (!clause) return true; // side-effect import
    if (clause.isTypeOnly) return false;
    if (clause.name) return true;
    const bindings = clause.namedBindings;
    if (!bindings) return false;
    if (ts.isNamespaceImport(bindings)) return true;
    return bindings.elements.some((element) => !element.isTypeOnly);
  }

  function exportHasRuntimeValue(node) {
    if (node.isTypeOnly) return false;
    const clause = node.exportClause;
    if (!clause) return true; // export * from
    if (ts.isNamespaceExport(clause)) return true;
    return clause.elements.some((element) => !element.isTypeOnly);
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (importHasRuntimeValue(node)) specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      if (exportHasRuntimeValue(node)) specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire =
        ts.isIdentifier(node.expression) && node.expression.text === "require";
      const first = node.arguments[0];
      if ((isDynamicImport || isRequire) && first && ts.isStringLiteralLike(first)) {
        specifiers.push(first.text);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return specifiers;
}

function resolveRelative(packageDir, importerFile, specifier) {
  const base = path.resolve(path.dirname(importerFile), specifier);
  const candidates = [base];
  if (base.endsWith(".js")) {
    candidates.push(`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`);
  }
  if (!path.extname(base)) {
    candidates.push(`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"));
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function toPosixRelative(root, file) {
  return path.relative(root, file).split(path.sep).join("/");
}

/**
 * Walk the runtime import closure of one package and return two lists:
 * relative imports that resolve to files the tarball would omit (or to no
 * file at all), and bare imports that are neither loader-aliased nor declared.
 */
export function scanPackage(packageDir) {
  const manifestPath = path.join(packageDir, "package.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const files = manifest.files ?? [];
  const dependencies = manifest.dependencies ?? {};
  const peerDependencies = manifest.peerDependencies ?? {};
  const missingRelative = [];
  const undeclaredBare = [];
  const seen = new Set();
  const queue = [];

  function enqueue(entry) {
    if (seen.has(entry)) return;
    seen.add(entry);
    queue.push(entry);
  }

  for (const entry of manifest.pi?.extensions ?? []) {
    const resolved = path.resolve(packageDir, entry);
    if (fs.existsSync(resolved)) {
      enqueue(resolved);
    } else {
      missingRelative.push({ from: manifestPath, specifier: entry, detail: "extension entry does not exist" });
    }
  }

  while (queue.length > 0) {
    const file = queue.shift();
    const relative = toPosixRelative(packageDir, file);
    if (includedInFiles(relative, files) === false) {
      // An entry itself can be omitted by the whitelist; every later target
      // check reports against its importer, so name this one too.
      missingRelative.push({
        from: "package.json",
        specifier: relative,
        detail: "file is not matched by `files`",
      });
    }
    const sourceText = fs.readFileSync(file, "utf8");
    for (const specifier of runtimeSpecifiers(sourceText, file)) {
      if (specifier.startsWith(".")) {
        const target = resolveRelative(packageDir, file, specifier);
        if (!target) {
          missingRelative.push({ from: relative, specifier, detail: "relative import resolves to no file" });
          continue;
        }
        const targetRelative = toPosixRelative(packageDir, target);
        if (targetRelative.startsWith("..")) {
          missingRelative.push({ from: relative, specifier, detail: "relative import leaves the package" });
          continue;
        }
        if (!includedInFiles(targetRelative, files)) {
          missingRelative.push({
            from: relative,
            specifier,
            detail: `target ${targetRelative} is not matched by \`files\``,
          });
          continue;
        }
        if (/\.[cm]?[jt]sx?$/.test(target) && !seen.has(target)) enqueue(target);
      } else if (!BUILTINS.has(specifier)) {
        const aliased = LOADER_ALIASES.some((pattern) => pattern.test(specifier));
        const declaredDependency = Object.keys(dependencies).some(
          (name) => specifier === name || specifier.startsWith(`${name}/`),
        );
        const hostPackage =
          (peerDependencies[manifest.name] !== undefined || peerDependencies["pi-braid"] !== undefined) &&
          (specifier === manifest.name ||
            specifier.startsWith(`${manifest.name}/`) ||
            specifier === "pi-braid" ||
            specifier.startsWith("pi-braid/"));
        if (!aliased && !declaredDependency && !hostPackage) {
          undeclaredBare.push({ from: relative, specifier });
        }
      }
    }
  }

  return { manifest, missingRelative, undeclaredBare };
}

test("every shipped package packs its runtime import closure", () => {
  for (const pkg of SHIPPED_PACKAGES) {
    const packageDir = path.join(PACKAGES_DIR, pkg);
    const { missingRelative } = scanPackage(packageDir);
    assert.deepEqual(
      missingRelative,
      [],
      `${pkg} ships relative imports the tarball would omit:\n${JSON.stringify(missingRelative, null, 2)}`,
    );
  }
});

test("every runtime bare import is loader-aliased or a declared dependency", () => {
  for (const pkg of SHIPPED_PACKAGES) {
    const packageDir = path.join(PACKAGES_DIR, pkg);
    const { undeclaredBare } = scanPackage(packageDir);
    assert.deepEqual(
      undeclaredBare,
      [],
      `${pkg} imports undeclared runtime dependencies:\n${JSON.stringify(undeclaredBare, null, 2)}`,
    );
  }
});

function makePackage(files, sources, extra = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "pack-closure-"));
  const manifest = {
    name: "pack-closure-fixture",
    version: "0.0.0",
    pi: { extensions: ["./index.ts"] },
    files,
    ...extra,
  };
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify(manifest, null, 2));
  for (const [relative, source] of Object.entries(sources)) {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source);
  }
  return root;
}

test("compiled-entry packages declare the built entry as their extension entry", () => {
  for (const pkg of ["core", "telegram"]) {
    const packageDir = path.join(PACKAGES_DIR, pkg);
    const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
    const entries = manifest.pi?.extensions ?? [];
    assert.deepEqual(entries, ["./dist/index.js"], `${pkg} must load its compiled entry, not TypeScript source`);
    assert.ok(
      fs.existsSync(path.join(packageDir, entries[0])),
      `${pkg}: ${entries[0]} is missing; run npm run build before this test`,
    );
  }
});

test("control: an omitted subdirectory import is reported by name", () => {
  const root = makePackage(
    ["*.ts"],
    {
      "index.ts": 'export * from "./nested/helper";\n',
      "nested/helper.ts": "export const answer = 42;\n",
    },
  );
  try {
    const { missingRelative } = scanPackage(root);
    assert.equal(missingRelative.length, 1);
    assert.match(missingRelative[0].detail, /nested\/helper\.ts is not matched by `files`/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("control: a ** segment matches zero directories in a files pattern", () => {
  const files = ["dist/**/*.js", "dist/**/*.d.ts"];
  assert.equal(includedInFiles("dist/index.js", files), true);
  assert.equal(includedInFiles("dist/lib/core/logger.js", files), true);
  assert.equal(includedInFiles("dist/index.d.ts", files), true);
  assert.equal(includedInFiles("dist/index.js.map", files), false);
});

test("control: a compiled JS entry walks its own JS import closure", () => {
  const root = makePackage(
    ["index.js"],
    {
      "index.js": 'export * from "./lib/helper.js";\n',
      "lib/helper.js": "export const answer = 42;\n",
    },
    { pi: { extensions: ["./index.js"] } },
  );
  try {
    const { missingRelative } = scanPackage(root);
    assert.equal(missingRelative.length, 1);
    assert.match(missingRelative[0].detail, /lib\/helper\.js is not matched by `files`/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("control: an undeclared bare import is reported by name", () => {
  const root = makePackage(
    ["index.ts"],
    {
      "index.ts": 'import leftPad from "left-pad";\nexport default leftPad;\n',
    },
  );
  try {
    const { undeclaredBare } = scanPackage(root);
    assert.deepEqual(undeclaredBare, [{ from: "index.ts", specifier: "left-pad" }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("control: declared, aliased and type-only imports all pass", () => {
  const root = makePackage(
    ["index.ts", "lib/"],
    {
      "index.ts": [
        'import type { TypeOnly } from "type-only-pkg";',
        'import { z } from "typebox";',
        'import { helper } from "./lib/helper";',
        "export const value = helper;",
      ].join("\n"),
      "lib/helper.ts": 'export const helper = 1;\n',
    },
    { dependencies: { "runtime-pkg": "^1.0.0" } },
  );
  try {
    const { missingRelative, undeclaredBare } = scanPackage(root);
    assert.deepEqual(missingRelative, []);
    assert.deepEqual(undeclaredBare, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
