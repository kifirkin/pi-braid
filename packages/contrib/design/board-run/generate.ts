/**
 * The board's generation half: resolve the output directory, stage and render
 * the variants, and write the page and the record. A `check` input delegates
 * to `./check.js` instead of re-rendering.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { resolveTarget } from "../adapter.js";
import { normaliseWidths } from "../audit.js";
import {
  composeBoard,
  renderBoardSummary,
  type BoardDecision,
  type BoardManifest,
} from "../board.js";
import { braidDir } from "../../state-paths.js";
import { checkBoard } from "./check.js";
import {
  MANIFEST_NAME,
  PAGE_NAME,
  renderVariants,
  slugify,
  toolVersion,
  type StagedVariant,
} from "./shared.js";
import type {
  BoardRunInput,
  BoardRunResult,
  BoardVariantRequest,
} from "./types.js";

/** A board input string is HTML when it carries a tag; a path never does. */
const LOOKS_LIKE_HTML = /<[a-z!/][^>]*>/i;

/** The board directory: the caller's, or the braid state root's own shelf. */
function resolveBoardDir(given: string | undefined): string {
  if (typeof given === "string" && given.trim() !== "") {
    return resolve(given.trim());
  }
  const root = braidDir();
  if (root === null) {
    throw new Error(
      "no out_dir was named and the braid state root is underivable; refusing to write a board beside the cwd",
    );
  }
  return join(root, "design", "boards");
}

/** One file name per variant, unique and derived from the names alone. */
function slugsFor(names: string[]): string[] {
  const used = new Set<string>();
  const out: string[] = [];
  for (const [index, name] of names.entries()) {
    const base = slugify(name) || `variant-${index + 1}`;
    let candidate = base;
    let at = 2;
    while (used.has(candidate)) {
      candidate = `${base}-${at}`;
      at += 1;
    }
    used.add(candidate);
    out.push(candidate);
  }
  return out;
}

function stageVariants(
  requests: BoardVariantRequest[],
  outDir: string,
): StagedVariant[] {
  if (requests.length === 0) {
    throw new Error("a board needs at least one variant");
  }
  const names = requests.map((request) => request.name.trim());
  const slugs = slugsFor(names);
  return requests.map((request, index) => {
    const name = names[index];
    const text = (request.path_or_html ?? "").trim();
    if (name === "") throw new Error("every variant needs a name");
    if (text === "") {
      throw new Error(`variant "${name}" carries neither HTML nor a path`);
    }
    if (LOOKS_LIKE_HTML.test(text)) {
      const file = join(outDir, "variants", `${slugs[index]}.html`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text.endsWith("\n") ? text : `${text}\n`);
      return {
        source: {
          name,
          source: relative(outDir, file),
          sourceKind: "file" as const,
        },
        target: file,
        slug: slugs[index],
      };
    }
    const resolved = resolveTarget(text);
    return {
      source: {
        name,
        source: text,
        sourceKind: resolved.localPath === null ? "url" : "file",
      },
      target: text,
      slug: slugs[index],
    };
  });
}

function readDecision(outDir: string): BoardDecision | null {
  const path = join(outDir, MANIFEST_NAME);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as {
      decision?: BoardDecision | null;
    };
    return parsed.decision ?? null;
  } catch {
    // A record that cannot be read is about to be replaced; a stale decision
    // read from garbage would be worse than no decision at all.
    return null;
  }
}

function summaryText(input: {
  manifest: BoardManifest;
  pagePath: string;
  manifestPath: string;
}): string {
  return [
    renderBoardSummary(input.manifest),
    "",
    `Page: ${input.pagePath}`,
    `Record: ${input.manifestPath}`,
    input.manifest.decision === null
      ? "Next: open the page, fill the verdict column, then either record a decision or leave the board undecided."
      : "Next: open the page; the decision is printed at the top and the numbers behind it are the table.",
  ].join("\n");
}

/** Generate a board, or re-check the one a directory already holds. */
export async function runDesignBoard(
  input: BoardRunInput,
): Promise<BoardRunResult> {
  const outDir = resolveBoardDir(input.out_dir);
  const widths = normaliseWidths(input.widths, "board");

  if (input.check === true) {
    const checked = await checkBoard(join(outDir, MANIFEST_NAME), {
      timeoutMs: input.timeout_ms,
    });
    let manifest: BoardManifest | null = null;
    if (checked.exitCode !== 2) {
      manifest = JSON.parse(
        readFileSync(checked.manifestPath, "utf8"),
      ) as BoardManifest;
    }
    return {
      outDir,
      pagePath: checked.pagePath,
      manifestPath: checked.manifestPath,
      manifest,
      drift: checked.drift,
      exitCode: checked.exitCode,
      text: checked.text,
    };
  }

  if (!Array.isArray(input.variants) || input.variants.length === 0) {
    throw new Error("a board needs at least one variant");
  }
  mkdirSync(outDir, { recursive: true });
  const staged = stageVariants(input.variants, outDir);
  const measured = await renderVariants(
    staged,
    widths,
    join(outDir, "screenshots"),
    input.timeout_ms,
  );

  // An explicit decision wins; otherwise a regenerated board keeps the one its
  // record already carries, so a content edit does not quietly reopen the
  // choice. A carried decision that names a vanished variant is refused by
  // composeBoard rather than dropped.
  const decision = input.decision ?? readDecision(outDir);

  const composed = composeBoard({
    variants: measured.map((variant) => ({
      ...variant.source,
      snapshots: variant.snapshots,
    })),
    widths,
    decision,
    toolVersion: toolVersion(),
    title: input.title,
    shots: measured.flatMap((variant) => variant.shots),
  });

  const pagePath = join(outDir, PAGE_NAME);
  const manifestPath = join(outDir, MANIFEST_NAME);
  writeFileSync(
    manifestPath,
    `${JSON.stringify(composed.manifest, null, 2)}\n`,
  );
  writeFileSync(pagePath, composed.html);

  return {
    outDir,
    pagePath,
    manifestPath,
    manifest: composed.manifest,
    drift: [],
    exitCode: 0,
    text: summaryText({ manifest: composed.manifest, pagePath, manifestPath }),
  };
}
