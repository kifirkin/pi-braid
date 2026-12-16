/**
 * allowlist.mjs — sanctioned production write shapes for the write-scope
 * gate: one entry per approved file, resolved callee and expanded first
 * argument, with the reason the write is safe.
 */

/**
 * Allowlisted write shapes: file + resolved callee + the canonical form of
 * the expanded first argument + reason, one entry per sanctioned call. The
 * argument is matched WHOLE, never as a substring, so a write with a
 * different file, callee or argument matches no entry and is a finding even
 * when its target names the same artifact, while a duplicate of a sanctioned
 * shape matches the entry. Whitespace runs are collapsed first, so reindenting
 * a sanctioned call does not change its key; the key is the expanded argument,
 * so the same target spelled at a different expansion depth does not match.
 */
export const ALLOWLIST = [
  {
    file: "packages/core/scripts/gen-braid-schema.mjs",
    callee: "mkdirSync",
    firstArg:
      'dirname(join(resolve(__dirname, "..", "..", ".."), "packages/core/schema/braid.schema.json"))',
    reason:
      "creates the directory of the generated braid schema artifact, which check-braid-schema.mjs owns and pins",
  },
  {
    file: "packages/core/scripts/gen-braid-schema.mjs",
    callee: "writeFileSync",
    firstArg:
      'join(resolve(__dirname, "..", "..", ".."), "packages/core/schema/braid.schema.json")',
    reason:
      "writes the generated braid schema artifact, which check-braid-schema.mjs owns and pins",
  },
  {
    file: "packages/core/src/lib/orchestrator/workers.ts",
    callee: "mkdirSync",
    firstArg: "dirname(getWorkersFilePath(cwd ?? process.cwd()))",
    reason:
      "creates the parent directory of the workers registry: getWorkersFilePath resolves under the braid root (projects/<slug>/workers.json), never the cwd — the cwd is only a slug input",
  },
];
