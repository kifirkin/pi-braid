/**
 * The board's I/O half: stage the variant sources, render them, write the page
 * and the record, and check a recorded board against a fresh render.
 *
 * A board's inputs are either a path or the page's own HTML. Inline HTML is
 * written into the board directory, so a record carries the exact document it
 * measured instead of a path into whatever checkout produced it; a path stays
 * a path, and `--check` resolves it beside the manifest, so re-running the
 * check in another directory does not silently measure a different file.
 *
 * `--check` is the release-ledger shape at the size of one screen: the page
 * and the manifest must agree before anything is measured (no browser
 * needed), then the variants are rendered again and every number the record
 * carries is compared. A number that moved is a failure, and it names the
 * variant and the metric, because "the board is stale" is not something a
 * reader can act on.
 *
 * The implementation lives in the sibling `board-run/*.ts` modules:
 * `types.ts` owns the public types; `shared.ts` owns what the two halves
 * share (record and page names, the variant slug, the staged-variant shape,
 * screenshot reading, the render loop, the package version); `generate.ts`
 * owns `runDesignBoard`; `check.ts` owns `checkBoard` and the record tests.
 * This file is the entry point re-exporting the module's public surface and
 * the `--check` command-line entry.
 */

import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkBoard } from "./board-run/check.js";
import { MANIFEST_NAME } from "./board-run/shared.js";

export { checkBoard } from "./board-run/check.js";
export { runDesignBoard } from "./board-run/generate.js";
export type {
  BoardCheckOptions,
  BoardCheckResult,
  BoardMeasureContext,
  BoardRunInput,
  BoardRunResult,
  BoardVariantRequest,
  MeasuredVariant,
} from "./board-run/types.js";

function usage(): string {
  return [
    "design_board --check <board.json | board directory>",
    "",
    "Re-renders the variants a record names and compares every number it",
    "carries. Exit 0: nothing moved. Exit 1: drift. Exit 2: the record could",
    "not be read.",
  ].join("\n");
}

async function main(argv: string[]): Promise<void> {
  const checkAt = argv.indexOf("--check");
  if (checkAt === -1) {
    process.stderr.write(`${usage()}\n`);
    process.exitCode = 2;
    return;
  }
  const target = argv[checkAt + 1];
  if (target === undefined || target.startsWith("--")) {
    process.stderr.write(`${usage()}\n`);
    process.exitCode = 2;
    return;
  }
  let manifestPath = resolve(target);
  if (existsSync(manifestPath) && statSync(manifestPath).isDirectory()) {
    manifestPath = join(manifestPath, MANIFEST_NAME);
  }
  const result = await checkBoard(manifestPath);
  process.stdout.write(`${result.text}\n`);
  process.exitCode = result.exitCode;
}

function isEntryPoint(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return resolve(entry) === fileURLToPath(metaUrl);
  } catch {
    return false;
  }
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(
      `design_board --check: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 2;
  });
}
