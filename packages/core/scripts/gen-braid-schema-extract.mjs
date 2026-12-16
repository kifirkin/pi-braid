/**
 * gen-braid-schema-extract.mjs — literal extraction and row validation: the
 * defaults-constant parser, the evidence-line resolver and per-row default
 * resolution.
 */

import { CONST_SOURCES } from "./gen-braid-schema-readers.mjs";

// ── Extraction ──────────────────────────────────────────────────────────────

/** Evaluate a numeric literal expression (digits, separators, arithmetic). */
function evalNumericLiteral(raw) {
  const s = raw.replace(/_/g, "").trim();
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (/^[\d\s*+().-]+$/.test(s)) {
    const value = Function(`"use strict"; return (${s});`)();
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error(`numeric literal expression did not evaluate: ${raw}`);
    }
    return value;
  }
  throw new Error(`not a numeric literal: ${raw}`);
}

/** Parse a TS literal token (string, boolean, number) into a JS value. */
function parseLiteralToken(raw) {
  const s = raw.trim().replace(/,\s*$/, "");
  if (/^"([^"]*)"$/.test(s)) return s.slice(1, -1);
  if (/^'([^']*)'$/.test(s)) return s.slice(1, -1);
  if (s === "true") return true;
  if (s === "false") return false;
  return evalNumericLiteral(s);
}

/**
 * Strip comments from TS source, respecting string literals (so a `//` inside
 * a URL string survives). Needed because the DEFAULTS literals carry JSDoc.
 */
function stripComments(text) {
  let out = "";
  let i = 0;
  let quote = null;
  while (i < text.length) {
    const ch = text[i];
    if (quote) {
      out += ch;
      if (ch === "\\") out += text[i + 1] ?? "";
      if (i++, ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Extract a defaults constant from source text: a scalar `const NAME = <lit>;`
 * or an object literal `const NAME = { key: <lit>, ... }`. Values may be
 * numeric literal expressions (e.g. `20 * 60 * 1000`). Only the requested
 * property is parsed, so a sibling that is an object literal or a reference to
 * another constant does not block a property that is a flat literal; a
 * requested property that is itself unresolved (nested object, bare
 * identifier) still fails loudly.
 */
export function extractConstDefault(text, constName, prop) {
  const decl = new RegExp(`(?:export\\s+)?const\\s+${constName}\\b[^=;{]*=\\s*`);
  const m = text.match(decl);
  if (!m) throw new Error(`defaults constant not found: ${constName}`);
  const rest = stripComments(text.slice(m.index + m[0].length));
  if (rest.startsWith("{")) {
    let depth = 0;
    let end = -1;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "{") depth++;
      else if (rest[i] === "}") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) throw new Error(`unbalanced object literal for ${constName}`);
    const body = rest.slice(1, end);
    const raw = {};
    for (const em of body.matchAll(/([A-Za-z_]\w*)\s*:\s*([\s\S]*?)(?=,\s*[A-Za-z_]\w*\s*:|,\s*$|$)/gm)) {
      raw[em[1]] = em[2];
    }
    if (prop === null) {
      throw new Error(`constant ${constName} is an object literal; a property is required`);
    }
    if (!(prop in raw)) {
      throw new Error(`property ${prop} not found in constant ${constName}`);
    }
    return parseLiteralToken(raw[prop]);
  }
  if (prop !== null) {
    throw new Error(`constant ${constName} is scalar; no property to select`);
  }
  const semi = rest.indexOf(";");
  if (semi < 0) throw new Error(`no terminating semicolon after ${constName}`);
  return parseLiteralToken(rest.slice(0, semi));
}

/**
 * The line in `src` carrying the row's evidence, or null when the file does not
 * carry it at all.
 *
 * `read.line` is a hint, not the binding. Pinning the check to that exact line
 * means any edit above the evidence breaks the build for a key that did not
 * change; that has now happened twice, once with a release blocked on it. The
 * evidence must still live in the named file, so a reader that stops reading the
 * key is still refused. Only the position stops being load-bearing. The named
 * line is tried first, so a correct pointer costs nothing and keeps its meaning.
 */
function resolveEvidenceLine(row, src) {
  const lines = src.split("\n");
  const named = lines[row.read.line - 1];
  if (named !== undefined && named.includes(row.read.evidence)) return row.read.line;
  const found = lines.findIndex((l) => l.includes(row.read.evidence));
  return found === -1 ? null : found + 1;
}

/** Validate one row against the reader texts: existence + (mech) extraction. */
export function resolveRowDefault(row, texts, constSources = CONST_SOURCES) {
  const src = texts.get(row.read.file);
  if (src === undefined) {
    throw new Error(`row source file is not a reader: ${row.read.file} (${row.path})`);
  }
  const resolvedLine = resolveEvidenceLine(row, src);
  if (resolvedLine === null) {
    throw new Error(
      `existence check failed for ${row.path}: ${row.read.file} does not contain ` +
        `${JSON.stringify(row.read.evidence)} (pointer line ${row.read.line})`,
    );
  }
  // leafNode reads this back, so the published x-source names the line the
  // evidence was actually found on rather than the pointer it was written with.
  row.__sourceLine = resolvedLine;
  if (row.mech) {
    const constFile = constSources[row.mech.const];
    if (!constFile) throw new Error(`unmapped defaults constant: ${row.mech.const}`);
    if (!texts.has(constFile)) {
      throw new Error(`defaults constant file is not a reader: ${constFile}`);
    }
    return extractConstDefault(texts.get(constFile), row.mech.const, row.mech.prop);
  }
  return row.default === undefined ? null : row.default;
}
