#!/usr/bin/env node
/**
 * gen-braid-schema.mjs — derive the braid.* settings surface from its readers.
 *
 * The braid.* settings keys are read across a fixed set of reader files (the
 * allowlist below). This script emits packages/core/schema/braid.schema.json,
 * a JSON Schema (draft 2020-12) mirroring the key paths, so the documented
 * surface is machine-checkable instead of hand-maintained.
 *
 * Derivation has two arms, mirroring check-doc-drift.mjs's SOURCE_CLAIMS
 * discipline (every pattern must match, every match must equal the
 * recomputed value):
 *
 *   mechanical — the default is not stated here. The row names a defaults
 *     constant (DEFAULTS-style object literal or scalar `export const`) that
 *     lives in one of the reader files; the literal is extracted from that
 *     source text at generation time. Edit the code default, regenerate, and
 *     the artifact follows — the generator never restates a code value.
 *
 *   overlay — keys whose default is not a mechanically extractable literal
 *     (derived precedence, "unset" semantics, built-in paths). Each overlay
 *     row carries path, type, default, and a source `file:line` plus the
 *     exact evidence text that line must contain; a row that cannot prove
 *     its key exists in source fails the generator.
 *
 * Reader allowlist is explicit (not a directory walk): a new reader file
 * must be added here on purpose, the same way SOURCE_CLAIMS rows are added.
 *
 * Output is byte-stable: sorted keys, 2-space indent, trailing newline.
 * `additionalProperties` is left unconstrained — the schema documents the
 * surface, it does not police pi's settings document.
 *
 * Usage: node scripts/gen-braid-schema.mjs   (writes the artifact, prints
 * the coverage line, exit 0; any validation failure exits 1 loudly)
 */

import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { READER_FILES } from "./gen-braid-schema-readers.mjs";
import { braidRowPaths } from "./gen-braid-schema-overlay-rows.mjs";
import { extractConstDefault, resolveRowDefault } from "./gen-braid-schema-extract.mjs";
import {
  buildSchemaTree,
  generateSchema,
  loadReaderTexts,
  renderSchema,
} from "./gen-braid-schema-build.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "..", "..", "..");

export {
  READER_FILES,
  braidRowPaths,
  extractConstDefault,
  resolveRowDefault,
  buildSchemaTree,
  renderSchema,
  loadReaderTexts,
  generateSchema,
};

// ── CLI ─────────────────────────────────────────────────────────────────────

function main() {
  const artifactPath = join(REPO_ROOT, "packages/core/schema/braid.schema.json");
  const { text, counts } = generateSchema();
  mkdirSync(dirname(artifactPath), { recursive: true });
  writeFileSync(artifactPath, text, "utf8");
  console.log(
    `braid.* schema: ${counts.total} keys (${counts.mechanical} mechanical, ${counts.overlay} overlay) → packages/core/schema/braid.schema.json`,
  );
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    main();
  } catch (e) {
    console.error(`gen-braid-schema: ${e.message}`);
    process.exit(1);
  }
}
