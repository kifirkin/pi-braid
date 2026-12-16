/**
 * Versioned on-disk stores: one rule, two readers.
 *
 * A store that carries no version is a file whose reader has to guess. The
 * guess is never written down, so it cannot be reviewed, and the day the format
 * changes the reader that defaulted a missing field and the reader that threw
 * on an old row are both behaving exactly as they were written. This module is
 * the alternative: every store states the version of its contents, a reader
 * states the versions it can read, and a mismatch is a refusal that names the
 * file, the version found and the versions supported.
 *
 * Two shapes, one rule:
 *
 *   readVersionedJson      one document with a top-level `version`
 *   readVersionedJsonl     one record per line, versioned by declaration
 *
 * A JSON document can carry its own version, so an unknown one stops the read.
 * A JSONL file cannot (a header would have to be invented, and every existing
 * row would have to be rewritten to add it), so the caller declares the row
 * version it expects and each row may declare its own. The file-level rule
 * still applies to that declaration: a caller that declares a row version this
 * reader does not support is refused before a byte is read, because that is a
 * wiring error rather than a data problem.
 *
 * Within that rule, a malformed row is a count, never an exception. A file is
 * read for what it holds, and one torn line from a crash must not cost the
 * caller the other nine hundred. So a line that does not parse, a row missing a
 * declared required field, a row at a version this reader does not support, and
 * a row missing a declared optional field are four counted classes, each with
 * its line number. The four counts plus the rows returned add up to the file's
 * line count; that identity is the guarantee that nothing was skipped in
 * silence.
 *
 * A versionless file is refused unless the caller declares a tolerance. The
 * declaration carries the version such a file is read as and the reason it is
 * tolerated, and the reason travels back in the summary, so a tolerance is a
 * fact a caller can print rather than a decision nobody can find. A tolerance
 * declared with no reason is refused: that is the silent path this module
 * exists to remove, spelled one level up.
 *
 * Migration is a table of steps, keyed by the version each step starts from and
 * applied in order up to the highest supported version. A step this reader
 * claims to support but does not carry is a refusal, not a quiet pass-through:
 * a half-migrated document is worse than an unread one.
 *
 * Nothing here knows what a store means. A document is opaque, a row is a bag
 * of declared field names, and the migration steps belong to the store's own
 * module.
 *
 * Split into parts under `./versioned/`: `types.ts` (refusal, options and
 * summary shapes), `shared.ts` (problem cap and shared helpers), `json.ts`
 * (the JSON document reader), `jsonl.ts` (the JSONL row reader), `describe.ts`
 * (summary lines) and `index.ts` (the public re-export surface). The export
 * surface of this path is unchanged.
 */
export * from "./versioned/index.js";
