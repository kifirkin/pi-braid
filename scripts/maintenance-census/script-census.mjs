/**
 * maintenance-census script evidence: which scripts exist and what wires
 * them (`readScriptCensus`), and how often a script path appears in the
 * `arguments` of a tool call in the session corpus
 * (`readScriptInvocations`).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import {
  PACKAGES,
  SELF,
  UNIT_SOURCES,
  isDeclaration,
  isTestFile,
  rel,
  walkFiles,
} from "./shared.mjs";
// ─── the corpus: script invocations, from toolCall arguments only ───────────

/**
 * How often a script's file name appears in a command that ran. Only the
 * `arguments` of a `toolCall` part are read: a session that mentions the path
 * in prose, or a result that prints it, is not an invocation. This is the one
 * count this reader owns, and it exists because the tool census answers a
 * per-tool question and cannot answer a per-path one.
 */
export function readScriptInvocations(corpusDir, scriptPaths, untilMs) {
  const counts = new Map(scriptPaths.map((path) => [path, 0]));
  const sessionsWith = new Map(scriptPaths.map((path) => [path, new Set()]));
  const byBase = new Map(scriptPaths.map((path) => [basename(path), path]));
  let files = 0;
  let calls = 0;
  const visit = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "archive" && dir === corpusDir) continue;
        visit(full);
        continue;
      }
      if (!entry.name.endsWith(".jsonl")) continue;
      // A live corpus grows while it is read. `--corpus-until` bounds the read
      // by file mtime so a second run over the same instant counts the same
      // files, which is the only way this arm can be re-derived.
      if (untilMs !== null && statSync(full).mtimeMs > untilMs) continue;
      files += 1;
      let text;
      try {
        text = readFileSync(full, "utf8");
      } catch {
        continue;
      }
      for (const line of text.split("\n")) {
        if (!line.includes("toolCall")) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        const content = parsed?.message?.content;
        if (!Array.isArray(content)) continue;
        for (const part of content) {
          if (part?.type !== "toolCall") continue;
          calls += 1;
          const argumentText = JSON.stringify(part.arguments ?? {});
          for (const [base, path] of byBase) {
            if (!argumentText.includes(base)) continue;
            const at = argumentText.indexOf(base);
            const before = argumentText.slice(Math.max(0, at - 160), at);
            if (!/scripts\//.test(before)) continue;
            counts.set(path, counts.get(path) + 1);
            sessionsWith.get(path).add(full);
          }
        }
      }
    }
  };
  visit(corpusDir);
  return { files, calls, counts, sessionsWith };
}

// ─── scripts: wired or not ──────────────────────────────────────────────────

export function readScriptCensus(root) {
  const scripts = [];
  for (const base of [
    "packages/core/scripts",
    "packages/contrib/scripts",
    "packages/providers/scripts",
    "packages/telegram/scripts",
    "scripts",
  ]) {
    const abs = join(root, base);
    if (!existsSync(abs)) continue;
    for (const file of walkFiles(abs)) {
      if (
        !/\.(?:mjs|cjs|js)$/.test(file) ||
        isDeclaration(basename(file)) ||
        basename(file) === SELF
      )
        continue;
      scripts.push(rel(root, file));
    }
  }
  const wiring = [];
  for (const base of [".", ...PACKAGES.map((pkg) => `packages/${pkg}`)]) {
    const path = join(root, base, "package.json");
    if (existsSync(path))
      wiring.push({ path: rel(root, path), text: readFileSync(path, "utf8") });
  }
  const workflowDir = join(root, ".github/workflows");
  if (existsSync(workflowDir)) {
    for (const file of walkFiles(workflowDir))
      wiring.push({ path: rel(root, file), text: readFileSync(file, "utf8") });
  }
  for (const source of UNIT_SOURCES) {
    const abs = join(root, source);
    if (!existsSync(abs)) continue;
    for (const file of walkFiles(abs)) {
      if (
        !/\.ts$/.test(file) ||
        isDeclaration(basename(file)) ||
        isTestFile(basename(file))
      )
        continue;
      wiring.push({ path: rel(root, file), text: readFileSync(file, "utf8") });
    }
  }
  return scripts.sort().map((path) => {
    const name = basename(path);
    const wiredBy = wiring
      .filter((entry) => entry.text.includes(name))
      .map((entry) => entry.path);
    return { path, name, wiredBy };
  });
}
