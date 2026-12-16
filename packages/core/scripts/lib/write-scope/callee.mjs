/**
 * callee.mjs — write-family callee resolution for the write-scope scan: the
 * write-family names and fs module spellings, each file's binding table
 * (fsBindings), the canonical name a callee resolves to (resolveCallee) and
 * the call shape (CALL_RE).
 */

import { blankComments } from "./masking.mjs";

/** Write-family call names. Longest first so `rm` never shadows `rmSync`. */
const WRITE_CALLS = [
  "createWriteStream",
  "writeFileSync",
  "appendFileSync",
  "mkdirSync",
  "renameSync",
  "unlinkSync",
  "copyFileSync",
  "copyFile",
  "writeFile",
  "appendFile",
  "rename",
  "unlink",
  "mkdir",
  "rmSync",
  "openSync",
  "cpSync",
  "cp",
  "rm",
  "open",
];

/** Modules whose imports can resolve a write-family callee. */
const FS_MODULES = new Set(["node:fs", "fs", "node:fs/promises", "fs/promises"]);

/** `open`/`openSync` are writes only when the mode is not a read mode. */
export const OPEN_CALLS = new Set(["open", "openSync"]);
export const READ_MODES = new Set(["r", "rs", "sr"]);

// ── Callee resolution ───────────────────────────────────────────────────────

/**
 * The file's fs binding table: local names bound to an fs module (namespace
 * or default import) and local names bound to a write-family function.
 * Imports, `require` calls and local captures are all read; captures are
 * resolved to a fixpoint (bounded) so `const a = fs; const wf = a.mkdir`
 * still lands. The regexes run over `bare` — the source with comments blanked
 * to whitespace, or the joined code of a caller that already has it — so a
 * comment between the tokens of a binding does not hide it.
 */
export function fsBindings(text, isCode, bare = blankComments(text)) {
  const namespaces = new Set();
  const writes = new Map();

  const each = (re, fn) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(bare))) {
      if (isCode[m.index]) fn(m);
    }
  };
  const specifiers = (list, separator) => {
    const out = [];
    for (const spec of list.split(",")) {
      const parts = spec
        .trim()
        .split(separator)
        .map((s) => s.trim());
      if (parts[0]) out.push(parts);
    }
    return out;
  };

  each(/\bimport\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*["']([^"']+)["']/g, (m) => {
    if (FS_MODULES.has(m[2])) namespaces.add(m[1]);
  });
  each(/\bimport\s+([A-Za-z_$][\w$]*)\s*(?:,\s*\{[^}]*\})?\s*from\s*["']([^"']+)["']/g, (m) => {
    if (FS_MODULES.has(m[2])) namespaces.add(m[1]);
  });
  each(/\bimport\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g, (m) => {
    if (!FS_MODULES.has(m[2])) return;
    for (const [imported, local] of specifiers(m[1], /\s+as\s+/)) {
      if (imported === "promises") namespaces.add(local ?? "promises");
      else if (WRITE_CALLS.includes(imported)) writes.set(local ?? imported, imported);
    }
  });
  // TypeScript's import-equals form binds the module like a namespace import.
  each(/\bimport\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*["']([^"']+)["']\s*\)/g, (m) => {
    if (FS_MODULES.has(m[2])) namespaces.add(m[1]);
  });
  each(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*["']([^"']+)["']\s*\)/g, (m) => {
    if (FS_MODULES.has(m[2])) namespaces.add(m[1]);
  });
  each(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\s*\(\s*["']([^"']+)["']\s*\)/g, (m) => {
    if (!FS_MODULES.has(m[2])) return;
    for (const [imported, local] of specifiers(m[1], /\s*:\s*/)) {
      if (imported === "promises") namespaces.add(local ?? imported);
      else if (WRITE_CALLS.includes(imported)) writes.set(local ?? imported, imported);
    }
  });

  // Dynamic import, namespace and destructured forms:
  // `const fsp = await import("node:fs/promises")`,
  // `const { writeFile: wf } = await import("node:fs")`.
  const DYNAMIC_IMPORT = `await\\s+import\\s*\\(\\s*["']([^"']+)["']\\s*\\)`;
  each(
    new RegExp(`\\b(?:const|let|var)\\s+\\*\\s+as\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*${DYNAMIC_IMPORT}`, "g"),
    (m) => {
      if (FS_MODULES.has(m[2])) namespaces.add(m[1]);
    },
  );
  each(
    new RegExp(`\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*${DYNAMIC_IMPORT}`, "g"),
    (m) => {
      if (FS_MODULES.has(m[2])) namespaces.add(m[1]);
    },
  );
  each(new RegExp(`\\b(?:const|let|var)\\s*\\{([^}]*)\\}\\s*=\\s*${DYNAMIC_IMPORT}`, "g"), (m) => {
    if (!FS_MODULES.has(m[2])) return;
    for (const [imported, local] of specifiers(m[1], /\s*:\s*/)) {
      if (imported === "promises") namespaces.add(local ?? "promises");
      else if (WRITE_CALLS.includes(imported)) writes.set(local ?? imported, imported);
    }
  });

  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    const add = (set, value) => {
      if (!set.has(value)) {
        set.add(value);
        changed = true;
      }
    };
    /** Bind `local` to whatever the member chain `chainText` resolves to. */
    const bind = (local, chainText) => {
      const chain = chainText.split(/\s*\.\s*/);
      const [obj, prop] = chain;
      if (chain.length === 1) {
        const target = writes.get(obj);
        if (target && !writes.has(local)) {
          writes.set(local, target);
          changed = true;
        }
        if (namespaces.has(obj)) add(namespaces, local);
        return;
      }
      if (chain.length === 2) {
        if (namespaces.has(obj) && prop === "promises") add(namespaces, local);
        if (namespaces.has(obj) && WRITE_CALLS.includes(prop) && !writes.has(local)) {
          writes.set(local, prop);
          changed = true;
        }
        return;
      }
      if (chain.length === 3 && chain[1] === "promises") {
        if (namespaces.has(obj) && WRITE_CALLS.includes(chain[2]) && !writes.has(local)) {
          writes.set(local, chain[2]);
          changed = true;
        }
      }
    };

    // A local name bound to an fs member chain, declared or assigned:
    // `const wf = fs.writeFileSync`, `let wf; wf = fs.writeFileSync`,
    // `const wf = fs.writeFileSync.bind(fs)` and the second declarator of
    // `const wf = fs.writeFileSync, md = fs.mkdirSync` all bind the name.
    // The walk runs over comments blanked to whitespace (see `bare`), so a
    // comment between the tokens does not stop the binding: the statement
    // still ends at `;`, `,`, a newline or the file's end, and
    // `const wf = fs.writeFileSync // note` still binds.
    each(
      /(?<![\w$.])([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*(?:\.\s*bind\s*\([^)]*\))?\s*(?=[;,\n]|\/\/|\/\*|$)/g,
      (m) => bind(m[1], m[2]),
    );
    // The same capture with a type annotation between name and `=`.
    each(
      /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;,\n]*?)?=\s*([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*(?:\.\s*bind\s*\([^)]*\))?\s*(?=[;,\n]|\/\/|\/\*|$)/g,
      (m) => bind(m[1], m[2]),
    );
    // A capture through a plain quoted bracket key reads like the dotted
    // captures above: `const wf = fs["writeFileSync"]`, and through a
    // namespace alias once the pass above has bound it.
    each(
      /(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?::[^=;,\n]*?)?=\s*([A-Za-z_$][\w$]*)\s*\[\s*(["'`])([A-Za-z_$][\w$]*)\3\s*\]\s*(?:\.\s*bind\s*\([^)]*\))?\s*(?=[;,\n]|\/\/|\/\*|$)/g,
      (m) => bind(m[1], `${m[2]}.${m[4]}`),
    );
    // Destructuring from a namespace or from its `promises` member:
    // `const { writeFileSync } = fs`, `const { writeFileSync } = fs.promises`.
    each(
      /\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*(?=[;,\n]|\/\/|\/\*|$)/g,
      (m) => {
        if (!isFsNamespace(m[2], namespaces)) return;
        for (const [prop, local] of specifiers(m[1], /\s*:\s*/)) {
          if (prop === "promises") add(namespaces, local ?? prop);
          else if (WRITE_CALLS.includes(prop) && !writes.has(local ?? prop)) {
            writes.set(local ?? prop, prop);
            changed = true;
          }
        }
      },
    );
    if (!changed) break;
  }
  return { namespaces, writes };
}

/** True when `object` names an fs namespace (or `<ns>.promises`). */
function isFsNamespace(object, namespaces) {
  const o = object.trim();
  if (namespaces.has(o)) return true;
  const m = /^(.*)\.\s*promises$/.exec(o);
  return m !== null && namespaces.has(m[1].trim());
}

/**
 * The canonical write-family name the callee at `chainStart` resolves to, or
 * null. `chain` is the masked callee text; its key is read from `original` at
 * the same offsets (masking preserves them).
 */
export function resolveCallee(chain, chainStart, original, table) {
  const chainText = original
    .slice(chainStart, chainStart + chain.length)
    .replace(/\?\./g, ".");
  const bracket = /^(.*?)\[\s*(["'`])([\s\S]*?)\2\s*\]$/.exec(chainText);
  if (bracket) {
    const object = bracket[1].trim();
    const prop = bracket[3];
    return isFsNamespace(object, table.namespaces) && WRITE_CALLS.includes(prop) ? prop : null;
  }
  const member = /^(.*)\.\s*([A-Za-z_$][\w$]*)$/.exec(chainText);
  if (member) {
    const object = member[1].trim();
    const prop = member[2];
    return isFsNamespace(object, table.namespaces) && WRITE_CALLS.includes(prop) ? prop : null;
  }
  return table.writes.get(chainText.trim()) ?? null;
}

/**
 * Every call in the masked source: a member chain (dots, optional chaining
 * and quoted bracket keys) immediately followed by `(` (itself possibly
 * optional-chained), not preceded by `.` or an identifier character (so a
 * member call is read as a chain, never as its bare tail).
 */
export const CALL_RE =
  /(?<![\w$.])([A-Za-z_$][\w$]*(?:\s*\??\.\s*[A-Za-z_$][\w$]*|\s*\[\s*["'`][^"'`]*["'`]\s*\])*)\s*(?:\?\.)?\s*\(/g;
