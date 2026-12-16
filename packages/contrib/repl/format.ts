/**
 * Result formatting: the text shown to the model (`formatVerbose`, including
 * the undefined-result tip), the plain string preview and the JSON-safe copy
 * carried in `details`.
 */

import { parse as acornParse } from "acorn";

export function formatResult(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value === "function")
    return `[Function: ${(value as { name?: string }).name || "anonymous"}]`;
  if (typeof value === "object") {
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

export function formatForDetails(value: unknown): unknown {
  if (value === undefined || value === null) return value;
  if (typeof value === "function")
    return `[Function: ${(value as { name?: string }).name || "anonymous"}]`;
  if (typeof value === "object") {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch {
      return String(value);
    }
  }
  return value;
}

// Detect if code ends with a non-expression statement (declaration, if, for, etc.)
// so we can hint when the result is undefined.
function _lastStatementIsNonExpression(code: string): boolean {
  try {
    const ast = acornParse(code, {
      ecmaVersion: "latest",
      sourceType: "script",
    });
    if (!ast.body || ast.body.length === 0) return false;
    const last = ast.body[ast.body.length - 1];
    return last.type !== "ExpressionStatement";
  } catch {
    return false;
  }
}

// Verbose result for content (user-visible output) — shows code executed + result
export function formatVerbose(
  result: unknown,
  count: number,
  code: string,
  _mode: string,
): string {
  const prefix = `[repl #${count}]`;
  const codePreview = code.length > 60 ? code.slice(0, 60) + "..." : code;
  if (result === undefined) {
    let msg = `${prefix} ${codePreview} => undefined`;
    if (_lastStatementIsNonExpression(code)) {
      msg +=
        "\n(Tip: result is undefined because the code ends with a declaration or control-flow statement. " +
        "Add an expression at the end — e.g. `const x = 5; x` — to return a value.)";
    }
    return msg;
  }
  if (result === null) return `${prefix} ${codePreview} => null`;
  if (typeof result === "function")
    return `${prefix} ${codePreview} => [Function: ${(result as { name?: string }).name || "anonymous"}]`;
  if (typeof result === "object") {
    try {
      return `${prefix} ${codePreview} =>
${JSON.stringify(result, null, 2)}`;
    } catch {
      return `${prefix} ${codePreview} => ${String(result)}`;
    }
  }
  return `${prefix} ${codePreview} => ${String(result)}`;
}
