/**
 * shape.mjs — the target-shape tests for the write-scope scan: which target
 * expressions name the cwd, a `|| "."` fallback or a relative literal base
 * (shapeOf), and the helpers that read those bases and quote forms.
 */

import { scanCode } from "./masking.mjs";
import { readArgs, splitTopLevel } from "./expr.mjs";

// ── Shape tests ─────────────────────────────────────────────────────────────

const CWD_TOKENS = [
  ["process.cwd()", /\bprocess\.cwd\s*\(/],
  ["process.env.PWD", /\bprocess\.env\.PWD\b/],
  ["__dirname", /\b__dirname\b/],
  ["__filename", /\b__filename\b/],
  ["import.meta.url", /\bimport\.meta\.(?:url|dirname|filename)\b/],
];

const DOT_FALLBACK = /\|\|\s*["'`]\.\s*["'`]|\?\?\s*["'`]\.\s*["'`]/;

/** Interiors of a quoted literal, or null when `expr` is not one. */
export function unquote(expr) {
  const s = expr.trim();
  if (s.length < 2) return null;
  const quote = s[0];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  if (s[s.length - 1] !== quote) return null;
  return s.slice(1, -1);
}

function isAbsolute(path) {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
}

/** The base of a target expression: the first argument of nested joins. */
function targetBase(expr) {
  let e = expr.trim();
  for (let i = 0; i < 4; i++) {
    const m = /^(?:path\.)?(?:join|resolve)\s*\(/.exec(e);
    if (m) {
      const args = readArgs(e, e.indexOf("(", m.index));
      if (args.length === 0) return e;
      e = args[0].trim();
      continue;
    }
    // A relative target built without path.join: `["out", "x"].join("/")`.
    const arr = /^\[([\s\S]*)\]\s*\.\s*(?:join|concat)\s*\(/.exec(e);
    if (arr) {
      const first = splitTopLevel(arr[1])[0];
      if (first === undefined || first.trim() === "") return e;
      e = first.trim();
      continue;
    }
    break;
  }
  return e;
}

/**
 * The static base of a template-literal target: its leading static text plus
 * every interpolation that is itself a quoted string literal, concatenated —
 * `` `${'.'}/p11.json` `` bases at `./p11.json`. Reading stops at the first
 * interpolation that is not a literal, so a genuinely dynamic base
 * (`` `${os.tmpdir()}/x` ``) yields an empty base and stays out of reach
 * (see the bounds in the header). Returns null when `expr` is no template.
 */
function templateBase(expr) {
  const s = expr.trim();
  if (s[0] !== "`") return null;
  let i = 1;
  let out = "";
  while (i < s.length) {
    const ch = s[i];
    if (ch === "\\") {
      out += s[i + 1] ?? "";
      i += 2;
      continue;
    }
    if (ch === "`") break;
    if (ch === "$" && s[i + 1] === "{") {
      const close = scanCode(s, i + 2, s.length, { stopAtClose: true }).i;
      const literal = unquote(s.slice(i + 2, close));
      if (literal === null) break; // dynamic from here on
      out += literal;
      i = close + 1;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * The offending shape of a target expression, or null. `expanded` is the
 * expression with local bindings substituted; both are searched so a literal
 * that only looks relative after expansion is still caught.
 */
export function shapeOf(raw, expanded) {
  for (const [token, re] of CWD_TOKENS) {
    if (re.test(expanded) || re.test(raw)) return { id: "source-dir", token };
  }
  if (DOT_FALLBACK.test(expanded) || DOT_FALLBACK.test(raw)) {
    return { id: "dot-fallback", token: '"" || "."' };
  }
  const inner = unquote(targetBase(expanded));
  if (inner !== null && inner !== "" && !inner.startsWith("${")) {
    if (!isAbsolute(inner)) {
      return { id: "relative-literal", token: JSON.stringify(inner) };
    }
  }
  // A template whose leading interpolation is a relative literal bases the
  // target at that literal: `${'.'}/p11.json` writes beside the cwd.
  const tplBase = templateBase(targetBase(expanded));
  if (tplBase !== null && tplBase !== "" && !isAbsolute(tplBase)) {
    return { id: "relative-literal", token: JSON.stringify(tplBase) };
  }
  // A leading relative literal followed by concatenation: `"x" + name`.
  const lead = unquote(expanded.trim().split(/\s*\+\s*/)[0]);
  if (
    lead !== null &&
    lead !== "" &&
    !lead.startsWith("${") &&
    !isAbsolute(lead) &&
    /^["'`][\s\S]*["'`]\s*\+/.test(expanded.trim())
  ) {
    return { id: "relative-literal", token: JSON.stringify(lead) };
  }
  return null;
}
