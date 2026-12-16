/**
 * What the board-run's generation and check halves share: the record and page
 * names, the variant slug, the staged-variant shape, screenshot reading, the
 * render loop and the package version stamped into a record.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { capturePage } from "../adapter.js";
import type { BoardVariantSource } from "../board.js";
import type { MeasuredVariant } from "./types.js";

const MANIFEST_NAME = "board.json";
const PAGE_NAME = "board.html";

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

interface StagedVariant {
  source: BoardVariantSource;
  target: string;
  slug: string;
}

function readPng(path: string | null): string | null {
  if (path === null) return null;
  // The capture just wrote this file; a read failure here is a real error,
  // not a variant without a picture, and a placeholder would hide it.
  return readFileSync(path).toString("base64");
}

/** Render every staged variant at every width, keeping the screenshots inline. */
async function renderVariants(
  staged: StagedVariant[],
  widths: number[],
  screenshotRoot: string | null,
  timeoutMs?: number,
): Promise<MeasuredVariant[]> {
  const measured: MeasuredVariant[] = [];
  for (const variant of staged) {
    const screenshotDir =
      screenshotRoot === null ? null : join(screenshotRoot, variant.slug);
    const captured = await capturePage(variant.target, {
      widths,
      screenshotDir,
      timeoutMs,
    });
    measured.push({
      source: variant.source,
      snapshots: captured.widths.map((width) => width.snapshot),
      shots: captured.widths.map((width) => ({
        name: variant.source.name,
        width: width.snapshot.viewportWidth,
        data: readPng(width.screenshot?.path ?? null),
        height: width.screenshot?.height ?? null,
      })),
    });
  }
  return measured;
}

/** The package version, recorded so a check can say what wrote the record. */
function toolVersion(): string {
  try {
    const text = readFileSync(
      new URL("../../package.json", import.meta.url),
      "utf8",
    );
    const parsed = JSON.parse(text) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "unknown";
  } catch {
    return "unknown";
  }
}

export {
  MANIFEST_NAME,
  PAGE_NAME,
  readPng,
  renderVariants,
  slugify,
  toolVersion,
  type StagedVariant,
};
