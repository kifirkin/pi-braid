/**
 * Tool-argument aliases and the shared `prepareArguments` pipeline.
 *
 * A model that sends `file_path` where the schema says `path`, or `cmd` where
 * it says `command`, gets a validation failure naming the schema's key and not
 * the spelling it tried. These maps translate the spellings a model reasonably
 * emits into the canonical keys the schema declares, before pi validates the
 * call.
 *
 * Two spellings of one value never get a guess: when the alias and the
 * canonical key are both present with different values, the call is refused
 * with both names and the canonical key to keep.
 *
 * `withAliases` is the whole seat pi calls before validation: aliases,
 * numeric-string coercion, the tool's own hook when it has one, then the
 * argument report that names every declared parameter.
 */

import { checkArgumentValues } from "./argument-report.js";

export type AliasMap = Record<string, string>;

export const PATH_ALIASES: AliasMap = {
  file_path: "path",
  filePath: "path",
  filename: "path",
  file: "path",
  absolute_path: "path",
};

export const READ_ALIASES: AliasMap = {
  ...PATH_ALIASES,
  start_line: "offset",
  line: "offset",
  lines: "limit",
  max_lines: "limit",
};

export const EDIT_ALIASES: AliasMap = {
  ...PATH_ALIASES,
  old_string: "oldText",
  old_str: "oldText",
  old: "oldText",
  new_string: "newText",
  new_str: "newText",
  new: "newText",
};

export const WRITE_ALIASES: AliasMap = {
  ...PATH_ALIASES,
  contents: "content",
  text: "content",
  data: "content",
};

export const BASH_ALIASES: AliasMap = {
  cmd: "command",
  script: "command",
  timeout_seconds: "timeout",
  timeoutSeconds: "timeout",
  timeout_sec: "timeout",
  working_directory: "cwd",
  workingDirectory: "cwd",
};

export const RUN_ALIASES: AliasMap = {
  timeoutMs: "timeout_ms",
  maxOutputBytes: "max_output_bytes",
};

/**
 * Keys a numeric string may be coerced on. `run` is deliberately absent from
 * the seconds spellings and the list keeps milliseconds: no alias changes a
 * unit.
 */
const NUMERIC_KEYS = new Set(["timeout", "offset", "limit", "timeout_ms", "max_output_bytes"]);

/** A digits-only string, with an optional decimal part, becomes a number. */
export function toNumber(value: unknown): unknown {
  if (typeof value !== "string") return value;
  return /^\d+(\.\d+)?$/.test(value) ? Number(value) : value;
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (typeof a !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => jsonEqual(item, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every(
    (key) => Object.prototype.hasOwnProperty.call(right, key) && jsonEqual(left[key], right[key]),
  );
}

function renameAliases(
  toolName: string,
  target: Record<string, unknown>,
  map: AliasMap,
): Record<string, unknown> {
  for (const [alias, canonical] of Object.entries(map)) {
    if (!Object.prototype.hasOwnProperty.call(target, alias)) continue;
    if (!Object.prototype.hasOwnProperty.call(target, canonical)) {
      target[canonical] = target[alias];
      delete target[alias];
      continue;
    }
    if (jsonEqual(target[alias], target[canonical])) {
      delete target[alias];
      continue;
    }
    throw new Error(
      `${toolName}: both ${alias} and ${canonical} were given with different values; pass only ${canonical}`,
    );
  }
  return target;
}

/**
 * Rename alias keys to their canonical keys on a copy of `args`; a non-object
 * passes through untouched. The copy is what keeps the caller's object safe:
 * nothing here mutates it.
 *
 * When `args.edits` is an array, the same map applies to each object in it,
 * where an edit call carries a second pair of old/new spellings.
 */
export function applyAliases(toolName: string, args: unknown, map: AliasMap): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const copy: Record<string, unknown> = { ...(args as Record<string, unknown>) };
  renameAliases(toolName, copy, map);
  if (Array.isArray(copy.edits)) {
    copy.edits = copy.edits.map((edit) =>
      edit && typeof edit === "object" && !Array.isArray(edit)
        ? renameAliases(toolName, { ...(edit as Record<string, unknown>) }, map)
        : edit,
    );
  }
  return copy;
}

function coerceNumericKeys(args: unknown): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const record = args as Record<string, unknown>;
  for (const key of NUMERIC_KEYS) {
    if (typeof record[key] === "string") record[key] = toNumber(record[key]);
  }
  return record;
}

/**
 * Build a `prepareArguments` hook: aliases, numeric-string coercion, the
 * tool's own hook when it has one, then the argument report. `schema` is the
 * tool's declared parameters, read by the report to name every parameter.
 */
export function withAliases(
  toolName: string,
  map: AliasMap,
  schema: unknown,
  next?: (args: unknown) => unknown,
): (args: unknown) => unknown {
  return (args: unknown) => {
    const aliased = coerceNumericKeys(applyAliases(toolName, args, map));
    const prepared = next ? next(aliased) : aliased;
    checkArgumentValues(toolName, schema, prepared);
    return prepared;
  };
}
