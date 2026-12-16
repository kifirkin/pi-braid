/**
 * masking.mjs — literal-aware masking for the write-scope scan: the walk that
 * steps over string, template and regex literals and comments, and the three
 * views of a source file the gate reads (blankComments, fileView and the
 * offset-preserving scanCode).
 */

// ── Literal-aware masking ───────────────────────────────────────────────────

/** True when a `/` at this point starts a regex literal, not a division. */
const REGEX_AFTER = new Set([
  "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", ";", "+", "-", "*", "%",
  "^", "~", "<", ">", "return", "case", "typeof", "in", "of", "do", "else",
  "delete", "void", "instanceof", "yield", "await", "new", "throw",
]);

/**
 * Statement heads: the `)` closing one of these leaves a statement position,
 * where a `/` starts a regex (`while (n) /re/.test(s)`), not a division. The
 * tokens are read whole, so `iffy(…)` is not `if (…)`; `await` after `for` is
 * transparent, so `for await (` opens a head too.
 */
const STATEMENT_HEADS = new Set(["if", "while", "for", "switch", "catch", "with"]);

/** End index of the string literal starting at `start` (escapes respected). */
export function skipStringLiteral(text, start) {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    i++;
  }
  return text.length;
}

/** End index of the regex literal starting at `start` (character classes respected). */
function skipRegexLiteral(text, start) {
  let i = start + 1;
  let inClass = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "\n") return i;
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      i++;
      while (i < text.length && /[a-z]/i.test(text[i])) i++;
      return i;
    }
    i++;
  }
  return text.length;
}

/** The identifier (or keyword) starting at `i`. */
function readWord(text, i, to = text.length) {
  const m = /^[A-Za-z_$][\w$]*/.exec(text.slice(i, Math.min(to, i + 64)));
  return m ? m[0] : text[i];
}

/**
 * Walk a code region, literal-aware: comments and the interiors of string,
 * template and regex literals are stepped over, so a `}` inside one can never
 * close a template interpolation. `blank(from, to, false)` reports every
 * non-code region; the walk itself only reads.
 *
 * `prev` holds the last significant token, read as a whole word, so the regex
 * heuristic sees `return` rather than its last letter, and a `/` after the `)`
 * closing a statement head is a regex rather than a division.
 *
 * With `stopAtClose` the walk returns at the `}` that closes the enclosing
 * template interpolation, tracking brace depth so an object literal inside
 * (`${{ a: 1 }}`) does not end it early. `onComment` reports each comment
 * region, so a caller can blank comments without touching quoted text.
 *
 * Returns `{ i, prev }`, where `i` is the index the walk stopped at.
 */
export function scanCode(text, from, to, { prev = "", stopAtClose = false, blank = () => {}, onComment = () => {} } = {}) {
  let i = from;
  let depth = 0;
  // The `)` just consumed closed a statement head, so a `/` after it starts a
  // regex. Cleared by the next significant token.
  let afterHeadParen = false;
  /** One flag per open paren: was it opened right after a statement head? */
  const parens = [];
  while (i < to) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i);
      const end = nl === -1 || nl > to ? to : nl;
      blank(i, end, false);
      onComment(i, end);
      i = end;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      const end = close === -1 ? to : Math.min(to, close + 2);
      blank(i, end, false);
      onComment(i, end);
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = skipStringLiteral(text, i);
      blank(i + 1, end - 1, false);
      i = end;
      prev = '"';
      afterHeadParen = false;
      continue;
    }
    if (ch === "`") {
      i = skipTemplate(text, i, to, blank);
      prev = "`";
      afterHeadParen = false;
      continue;
    }
    if (ch === "/" && (afterHeadParen || REGEX_AFTER.has(prev))) {
      const end = skipRegexLiteral(text, i);
      blank(i, end, false);
      i = end;
      prev = "/";
      afterHeadParen = false;
      continue;
    }
    if (ch === "(") {
      parens.push(STATEMENT_HEADS.has(prev));
      prev = "(";
      afterHeadParen = false;
      i++;
      continue;
    }
    if (ch === ")") {
      afterHeadParen = parens.pop() ?? false;
      prev = ")";
      i++;
      continue;
    }
    if (stopAtClose) {
      if (ch === "{") {
        depth++;
        prev = "{";
        afterHeadParen = false;
        i++;
        continue;
      }
      if (ch === "}") {
        if (depth === 0) return { i, prev };
        depth--;
        prev = "}";
        afterHeadParen = false;
        i++;
        continue;
      }
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const word = readWord(text, i, to);
      // A word after `.` is a property name, and a property access ends a
      // value: `o.in / 2` and `cache.delete / 2` are divisions even though
      // `in` and `delete` are operators in their own right. `await` is
      // transparent after `for`, so `for await (` still opens a statement
      // head, while `await (p) / 2` stays a division.
      if (!(word === "await" && prev === "for")) {
        prev = prev === "." ? ")" : word;
      }
      i += word.length;
    } else if ((ch === "+" || ch === "-") && text[i + 1] === ch) {
      // A postfix `++`/`--` is a value, not an operator a regex can follow:
      // `i++ / 2` is a division, and the line is not blanked from the `/` on.
      prev = ch + ch;
      i += 2;
    } else {
      prev = ch;
      i++;
    }
    afterHeadParen = false;
  }
  return { i: to, prev };
}

/**
 * Blank a template literal's body and scan its `${…}` expressions; returns the
 * index just past the closing backtick. An interpolation opens in expression
 * position, so its scan starts from `(`: a `/` directly inside `${}` is a
 * regex, and a `}` inside that regex, a comment or a string cannot close the
 * interpolation early. The backticks and the `${` / `}` delimiters stay in
 * place (a quoted bracket key must still read as a quoted key); only the body
 * blanks.
 */
function skipTemplate(text, start, to, blank) {
  let i = start + 1;
  while (i < to) {
    if (text[i] === "\\") {
      blank(i, i + 2, false);
      i += 2;
      continue;
    }
    if (text[i] === "`") return i + 1;
    if (text[i] === "$" && text[i + 1] === "{") {
      blank(i, i + 2, false);
      const inner = scanCode(text, i + 2, to, { prev: "(", stopAtClose: true, blank });
      blank(inner.i, inner.i + 1, false);
      i = inner.i + 1;
      continue;
    }
    blank(i, i + 1, false);
    i += 1;
  }
  return to;
}

/**
 * Blank out comments and the interiors of string, template and regex
 * literals, preserving offsets (and newlines). `isCode[i]` marks the
 * positions that are real code, so binding-table regexes can run over the
 * original text and still ignore prose.
 */
function maskNonCode(text) {
  const out = text.split("");
  const isCode = new Array(text.length).fill(true);
  const blank = (from, to, code) => {
    for (let k = Math.max(0, from); k < Math.min(to, text.length); k++) {
      if (out[k] !== "\n") out[k] = " ";
      isCode[k] = code;
    }
  };
  scanCode(text, 0, text.length, { blank });
  return { masked: out.join(""), isCode };
}

/**
 * Blank the comments in `text` to whitespace, preserving offsets and
 * newlines, while the interiors of string, template and regex literals stay.
 * A comment is whitespace inside a statement, so a comment between the tokens
 * of a capture does not hide it (`const wf = fs.writeFileSync // note` binds,
 * and so does the same capture with a comment before the `=`, after it, or
 * between a bracket key's `[` and its quoted name), and only quoted text (a
 * module specifier, a bracket key) has to stay in place.
 */
export function blankComments(text) {
  const out = text.split("");
  scanCode(text, 0, text.length, {
    onComment: (from, to) => {
      for (let k = Math.max(0, from); k < Math.min(to, text.length); k++) {
        if (out[k] !== "\n") out[k] = " ";
      }
    },
  });
  return out.join("");
}

/**
 * The source with its comments deleted, and the map from the offsets of that
 * code back into the original. Deleting a comment is what makes a name it
 * split read whole (`fs.write` ⟪comment⟫ `FileSync` is the member chain
 * `fs.writeFileSync`, and a capture's own tokens join the same way); keeping
 * the newlines keeps every statement on its own line. Only comment text is
 * removed, so the quotes and slashes of a literal stay where they were.
 */
function joinComments(text) {
  const out = [];
  const map = [];
  const copy = (from, to) => {
    for (let k = from; k < to; k++) {
      out.push(text[k]);
      map.push(k);
    }
  };
  let cursor = 0;
  scanCode(text, 0, text.length, {
    onComment: (from, to) => {
      copy(cursor, from);
      for (let k = from; k < to; k++) {
        if (text[k] === "\n") {
          out.push("\n");
          map.push(k);
        }
      }
      cursor = to;
    },
  });
  copy(cursor, text.length);
  return { code: out.join(""), map };
}

/**
 * The scan view of a file: the joined code, its mask (comments gone, the
 * interiors of string, template and regex literals blanked) and the offset
 * map back into the original, so a site is reported on its own line.
 */
export function fileView(text) {
  const { code, map } = joinComments(text);
  const { masked, isCode } = maskNonCode(code);
  return { code, masked, isCode, map };
}
