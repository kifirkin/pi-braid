// Append-only JSONL audit log for the controller executor. Each run writes
// <dir>/<runId>.jsonl; the directory is created 0700 and the file 0600. Typed
// text is redacted by default, password-like field labels always redact to
// [redacted], and a size cap rotates the previous file to .1.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export const AUDIT_ENTRY_TYPES = [
  "decision",
  "execute",
  "refused",
  "confirm",
  "verify",
  "guidance",
  "pause",
];

export const DEFAULT_AUDIT_MAX_BYTES = 4 * 1024 * 1024;

export const PASSWORD_LABEL_PATTERN = /password|пароль|pin|secret/i;

const REDACTED_VALUE = "[redacted]";
const REDACTED_TEXT_SHAPE = /^\[text:\d+\]$/;

/** Redact one typed string: a password-like label always wins over the
 *  auditTypedText switch, otherwise auditTypedText keeps the text. */
export function redactText(
  text,
  { auditTypedText = false, label = null } = {},
) {
  const value = String(text ?? "");
  if (PASSWORD_LABEL_PATTERN.test(String(label ?? ""))) return REDACTED_VALUE;
  if (auditTypedText === true) return value;
  return `[text:${value.length}]`;
}

function isAlreadyRedacted(text) {
  return text === REDACTED_VALUE || REDACTED_TEXT_SHAPE.test(text);
}

/** Redacted copy of an intent's params for the ledger or audit trail. */
export function redactParams(
  kind,
  params,
  { auditTypedText = false, label = null } = {},
) {
  if (!params || typeof params !== "object") return params;
  const copy = { ...params };
  if (kind === "type_text" && typeof copy.text === "string") {
    if (!isAlreadyRedacted(copy.text)) {
      copy.text = redactText(copy.text, {
        auditTypedText,
        label: label ?? copy.label ?? null,
      });
    }
  }
  return copy;
}

function sanitizeEntry(entry, { auditTypedText, redact }) {
  const out = { ...entry };
  if (
    typeof out.kind === "string" &&
    out.params &&
    typeof out.params === "object"
  ) {
    out.params = redactParams(out.kind, out.params, {
      auditTypedText,
      label: out.label ?? out.params.label ?? null,
    });
  }
  if (typeof redact === "function") {
    const replacement = redact(out);
    return replacement === undefined ? out : replacement;
  }
  return out;
}

/**
 * Create an audit log over a directory. `append(entry)` adds one JSONL line;
 * `at` defaults to the injected clock (virtual in tests) or Date.now().
 * `redact` is an optional hook `(entry) => entry` applied after the built-in
 * typed-text redaction. `maxBytes` rotates an existing file to `<file>.1`
 * before a write that would exceed the cap.
 */
export function createAuditLog({
  dir,
  runId = "run",
  redact = null,
  auditTypedText = false,
  maxBytes = DEFAULT_AUDIT_MAX_BYTES,
  clock = null,
} = {}) {
  if (typeof dir !== "string" || !dir.trim()) {
    throw new Error("audit: dir must be a non-empty string");
  }
  if (
    typeof runId !== "string" ||
    !runId.trim() ||
    /[\\/]/.test(runId) ||
    runId.includes("..")
  ) {
    throw new Error(
      `audit: runId must be a plain file name (got ${JSON.stringify(runId)})`,
    );
  }
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new Error("audit: maxBytes must be a positive integer");
  }
  const now = () =>
    clock && typeof clock.now === "function" ? clock.now() : Date.now();
  const file = join(dir, `${runId}.jsonl`);
  const rotatedPath = `${file}.1`;
  const written = [];

  function append(entry) {
    if (!entry || typeof entry !== "object") {
      throw new Error("audit: entry must be an object");
    }
    if (!AUDIT_ENTRY_TYPES.includes(entry.type)) {
      throw new Error(
        `audit: unknown entry type ${JSON.stringify(entry.type)}`,
      );
    }
    const record = sanitizeEntry(entry, { auditTypedText, redact });
    if (record.at === undefined) record.at = now();
    const line = `${JSON.stringify(record)}\n`;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const bytes = Buffer.byteLength(line);
    if (existsSync(file) && statSync(file).size + bytes > maxBytes) {
      renameSync(file, rotatedPath);
    }
    writeFileSync(file, line, { flag: "a", mode: 0o600 });
    chmodSync(file, 0o600);
    written.push(record);
    return record;
  }

  return {
    dir,
    runId,
    path: file,
    rotatedPath,
    append,
    entries: () => [...written],
  };
}
