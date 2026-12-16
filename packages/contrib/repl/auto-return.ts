/**
 * Auto-return rewriting: wraps a trailing top-level expression statement in
 * `return (...)` so the value flows back to the model.
 */

import { parse as acornParse, type Program } from "acorn";

/**
 * Auto-return: if the top-level body ends in an ExpressionStatement, wrap
 * that expression in `return (...)`. This is what makes `const a = 1; a + 1`
 * return 2 instead of undefined, matching REPL conventions. Acorn skips
 * comments in the AST, so trailing `// comment` blocks remain in `prefix`.
 *
 * If parsing fails, we return the original code so `new Function` reports
 * the syntax error with its usual message.
 */
export function autoReturn(code: string): string {
  let ast: Program;
  try {
    ast = acornParse(code, { ecmaVersion: "latest", sourceType: "script" });
  } catch {
    return code;
  }
  if (!ast.body || ast.body.length === 0) return code;
  const last = ast.body[ast.body.length - 1];
  if (last.type !== "ExpressionStatement") return code;
  // Acorn's `end` for `x + 1;` includes the trailing semicolon. Strip
  // trailing whitespace/semicolons so we don't emit `return (x + 1;)`.
  let exprEnd = last.end;
  while (exprEnd > last.start && /[\s;]/.test(code[exprEnd - 1])) exprEnd--;
  const exprText = code.slice(last.start, exprEnd);
  const prefix = code.slice(0, last.start);
  return `${prefix}return (${exprText});`;
}
