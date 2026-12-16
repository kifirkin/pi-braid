/**
 * expr.mjs — expression reading for the write-scope scan: argument and
 * top-level splitting, the initializer reader, the local binding table
 * (fileBindings) and identifier expansion (expand).
 */

import { skipStringLiteral } from "./masking.mjs";

// ── Expression reading ──────────────────────────────────────────────────────

/**
 * Read the balanced argument list of a call whose `(` is at `open`. Returns
 * the raw argument strings (comma-split at depth 0, literals respected).
 */
export function readArgs(text, open) {
  const args = [];
  let depth = 0;
  let start = open + 1;
  let i = open + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipStringLiteral(text, i);
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0 && ch === ")") {
        args.push(text.slice(start, i));
        return args;
      }
      depth--;
    } else if (ch === "," && depth === 0) {
      args.push(text.slice(start, i));
      start = i + 1;
    }
    i++;
  }
  args.push(text.slice(start));
  return args;
}

/** Split on depth-0 commas (literals respected). */
export function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipStringLiteral(text, i);
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
    i++;
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * Read a binding initializer: from `start` to the first `;` at depth 0, or to
 * the end of the line when no semicolon follows (bounded either way).
 */
function readInitializer(text, start) {
  let depth = 0;
  let i = start;
  const limit = Math.min(text.length, start + 500);
  while (i < limit) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipStringLiteral(text, i);
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === ";" && depth === 0) break;
    else if (ch === "\n" && depth === 0) {
      const next = text.slice(i + 1, i + 40).trimStart();
      if (next.startsWith("const ") || next.startsWith("let ")) break;
    }
    i++;
  }
  return text.slice(start, i).trim();
}

/** Local `const NAME = <expr>` bindings, for one-level path laundering. */
export function fileBindings(text) {
  const bindings = new Map();
  const re = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*/g;
  let m;
  while ((m = re.exec(text))) {
    bindings.set(m[1], readInitializer(text, re.lastIndex));
  }
  return bindings;
}

/** Replace identifiers that have a local binding, bounded depth and size. */
export function expand(expr, bindings, depth = 2, seen = new Set()) {
  if (depth <= 0 || expr.length > 800) return expr;
  let out = "";
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const end = skipStringLiteral(expr, i);
      out += expr.slice(i, end);
      i = end;
      continue;
    }
    const m = /^[A-Za-z_$][\w$]*/.exec(expr.slice(i));
    if (m && !(i > 0 && /[\w$.]/.test(expr[i - 1]))) {
      const name = m[0];
      if (bindings.has(name) && !seen.has(name)) {
        const next = new Set(seen);
        next.add(name);
        out += expand(bindings.get(name), bindings, depth - 1, next);
        i += name.length;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out.length > 1200 ? out.slice(0, 1200) : out;
}
