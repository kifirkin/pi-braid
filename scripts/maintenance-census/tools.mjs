/**
 * maintenance-census tool ownership: extract the argument at every
 * `registerTool(` site, follow local bindings and imports for the declared
 * tool name, and report unresolved sites alongside the owned names.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { escapeRegExp, resolveSpecifier } from "./shared.mjs";
// ─── tool ownership: resolve every registerTool site to a tool name ─────────

/** The parenthesised argument of a call whose `(` is at `open`. */
function callArgument(text, open) {
  let depth = 0;
  let inString = null;
  for (let i = open; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (char === "\\") i += 1;
      else if (char === inString) inString = null;
      continue;
    }
    // A comment inside the argument can hold an apostrophe ("don't") or a
    // stray paren, and reading either as code loses the closing paren: six
    // tool registrations were dropped that way before this branch existed.
    if (char === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (char === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/"))
        i += 1;
      i += 1;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      inString = char;
      continue;
    }
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return null;
}

const NAME_LITERAL = /\bname:\s*(["'`])([A-Za-z][A-Za-z0-9_]*)\1/;
const NAME_REFERENCE = /\bname:\s*([A-Za-z_$][\w$]*)\s*[,}\n]/;

/** The tool name declared in a window of text, preferring one before `parameters:` */
function nameInWindow(window) {
  if (!window) return null;
  const parametersAt = window.indexOf("parameters:");
  const head = parametersAt > 0 ? window.slice(0, parametersAt) : window;
  const near = NAME_LITERAL.exec(head);
  if (near) return near[2];
  const anywhere = NAME_LITERAL.exec(window);
  return anywhere ? anywhere[2] : null;
}

/**
 * The tool name a declaration window carries: a string literal, or a constant
 * the literal is bound to (`name: ORCHESTRATE_TOOL`). The second arm is the
 * one that resolves the orchestrator's tool; the first arm alone reported that
 * module as registering nothing.
 */
function toolNameFromWindow(window, fromFile, visited) {
  const literal = nameInWindow(window);
  if (literal) return literal;
  const parametersAt = window.indexOf("parameters:");
  const head = parametersAt > 0 ? window.slice(0, parametersAt) : window;
  const reference = NAME_REFERENCE.exec(head);
  if (!reference || IGNORED_IDENTIFIERS.has(reference[1])) return null;
  return stringConstant(reference[1], fromFile, visited);
}

function declarationIndex(text, identifier) {
  const escaped = escapeRegExp(identifier);
  const patterns = [
    new RegExp(`\\b(?:export\\s+)?(?:async\\s+)?function\\s+${escaped}\\s*\\(`),
    new RegExp(
      `\\b(?:export\\s+)?(?:const|let|var)\\s+${escaped}\\s*(?::[^=]+)?=`,
    ),
    new RegExp(`\\b(?:export\\s+)?(?:const|let|var)\\s+${escaped}\\b[^=]*=`),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) return match.index;
  }
  return -1;
}

/** The module specifier an identifier was imported from, if it was imported. */
function importSpecifierFor(text, identifier) {
  for (const match of text.matchAll(
    /import\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g,
  )) {
    const names = match[1]
      .split(",")
      .map((piece) => piece.trim().split(/\s+as\s+/))
      .filter((parts) => parts.length >= 1 && parts[0]);
    for (const parts of names) {
      const local =
        parts.length > 1 ? parts[parts.length - 1].trim() : parts[0].trim();
      if (local === identifier) return match[2];
    }
  }
  const defaultImport = new RegExp(
    `import\\s+${escapeRegExp(identifier)}\\s+from\\s*["']([^"']+)["']`,
  ).exec(text);
  return defaultImport ? defaultImport[1] : null;
}

const IDENTIFIER = /[A-Za-z_$][\w$]*/g;
const IGNORED_IDENTIFIERS = new Set([
  "pi",
  "registerTool",
  "as",
  "typeof",
  "Parameters",
  "ToolDefinition",
  "await",
  "return",
  "const",
  "new",
  "true",
  "false",
  "null",
  "undefined",
]);

/** The string value of a `const X = "..."` declaration, following one import. */
function stringConstant(identifier, fromFile, visited = new Set()) {
  const text = readFileSync(fromFile, "utf8");
  const at = declarationIndex(text, identifier);
  if (at >= 0) {
    const local = /=\s*(["'`])([A-Za-z][A-Za-z0-9_-]*)\1/.exec(
      text.slice(at, at + 400),
    );
    if (local) return local[2];
  }
  const spec = importSpecifierFor(text, identifier);
  const file = spec ? resolveSpecifier(fromFile, spec) : null;
  if (file && !visited.has(`${file}:${identifier}`)) {
    visited.add(`${file}:${identifier}`);
    return stringConstant(identifier, file, visited);
  }
  return null;
}

/**
 * Resolve an expression to a tool name. `depth` bounds the hops and `visited`
 * stops a cycle. The returned object names the identifier that produced the
 * name, so a resolved row can be re-derived by hand. Only the head of the
 * expression is searched for a literal, because a tool definition declares its
 * `name` first and searching further would find a parameter named `name`.
 */
function resolveToolName(expression, fromFile, depth = 0, visited = new Set()) {
  if (depth > 4) return { name: null, via: null };
  const head = expression.slice(0, 800);
  const literal = NAME_LITERAL.exec(head);
  if (literal) return { name: literal[2], via: "literal" };
  const constant = /\bname:\s*([A-Za-z_$][\w$]*)\s*[,}\n]/.exec(head);
  if (constant && !IGNORED_IDENTIFIERS.has(constant[1])) {
    const value = stringConstant(constant[1], fromFile, visited);
    if (value) return { name: value, via: constant[1] };
  }
  const text = readFileSync(fromFile, "utf8");
  for (const match of expression.matchAll(IDENTIFIER)) {
    const identifier = match[0];
    if (IGNORED_IDENTIFIERS.has(identifier)) continue;
    const at = declarationIndex(text, identifier);
    if (at >= 0) {
      const window = text.slice(at, at + 6000);
      const name = toolNameFromWindow(window, fromFile, visited);
      if (name) return { name, via: identifier };
      const initializer = /=\s*([A-Za-z_$][\w$]*)\s*\(/.exec(window);
      if (initializer && !visited.has(`${fromFile}:${initializer[1]}`)) {
        visited.add(`${fromFile}:${initializer[1]}`);
        const target = declarationIndex(text, initializer[1]);
        if (target >= 0) {
          const innerName = toolNameFromWindow(
            text.slice(target, target + 6000),
            fromFile,
            visited,
          );
          if (innerName) return { name: innerName, via: initializer[1] };
        }
        const spec = importSpecifierFor(text, initializer[1]);
        const file = spec ? resolveSpecifier(fromFile, spec) : null;
        if (file) {
          const nested = resolveToolName(
            `${initializer[1]}()`,
            file,
            depth + 1,
            visited,
          );
          if (nested.name) return nested;
        }
      }
      continue;
    }
    const spec = importSpecifierFor(text, identifier);
    const file = spec ? resolveSpecifier(fromFile, spec) : null;
    if (!file) continue;
    const declared = readFileSync(file, "utf8");
    const importedAt = declarationIndex(declared, identifier);
    if (importedAt < 0) continue;
    const window = declared.slice(importedAt, importedAt + 6000);
    const name = toolNameFromWindow(window, file, visited);
    if (name) return { name, via: identifier };
    const initializer = /=\s*([A-Za-z_$][\w$]*)\s*\(/.exec(window);
    if (initializer) {
      const nested = resolveToolName(
        `${initializer[1]}()`,
        file,
        depth + 1,
        visited,
      );
      if (nested.name) return nested;
    }
  }
  return { name: null, via: null };
}

function dedupeByName(rows) {
  const seen = new Map();
  for (const row of rows) if (!seen.has(row.name)) seen.set(row.name, row);
  return [...seen.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

function lineNumberOf(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1)
    if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

/**
 * Every tool name the tree registers, mapped to the module that registers it.
 * Comment lines are skipped: a comment that names `registerTool(` describes the
 * mechanism, it does not register anything.
 */
export function readToolOwnership(modules, root) {
  const owned = new Map();
  const unresolved = [];
  for (const module of modules.values()) {
    const names = [];
    for (const file of module.files) {
      const abs = join(root, file.rel);
      const text = readFileSync(abs, "utf8");
      let offset = 0;
      for (const line of text.split("\n")) {
        const trimmed = line.trimStart();
        if (
          !trimmed.startsWith("//") &&
          !trimmed.startsWith("*") &&
          line.includes("registerTool(")
        ) {
          for (const hit of line.matchAll(/registerTool\(/g)) {
            const open = offset + hit.index + "registerTool".length;
            const argument = callArgument(text, open);
            const site = `${file.rel}:${lineNumberOf(text, open)}`;
            if (argument === null) {
              unresolved.push({
                module: module.key,
                site,
                argument: "(unbalanced parentheses: no closing paren found)",
              });
              continue;
            }
            const resolved = resolveToolName(argument, abs);
            if (resolved.name)
              names.push({ name: resolved.name, site, via: resolved.via });
            else
              unresolved.push({
                module: module.key,
                site,
                argument: argument.trim().slice(0, 120),
              });
          }
        }
        offset += line.length + 1;
      }
    }
    if (names.length) owned.set(module.key, dedupeByName(names));
  }
  return { owned, unresolved };
}
