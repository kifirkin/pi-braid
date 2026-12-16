/**
 * What the adapter accepts as a target, and the project token file beside
 * it: an http(s) URL, a file URL or a local path, refused before a browser
 * is touched when no renderer can take it.
 */

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

interface Target {
  url: string;
  /** The local file behind a `file:` target, for DESIGN.md discovery. */
  localPath: string | null;
}

/**
 * Accept an http(s) URL, a file URL, or a path. A scheme this audit cannot
 * render is refused before a browser is touched, so a typo is not a
 * navigation error forty seconds later.
 */
export function resolveTarget(target: string): Target {
  const text = target.trim();
  if (text === "") throw new Error("target is empty");
  if (/^https?:\/\//i.test(text)) return { url: text, localPath: null };
  if (/^file:\/\//i.test(text)) {
    const localPath = fileURLToPath(text);
    if (!existsSync(localPath)) {
      throw new Error(`local file not found: ${localPath}`);
    }
    return { url: text, localPath };
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) {
    throw new Error(
      `unsupported target scheme (only http, https and file are rendered): ${text}`,
    );
  }
  const localPath = resolve(text);
  if (!existsSync(localPath)) {
    throw new Error(`local file not found: ${localPath}`);
  }
  return { url: pathToFileURL(localPath).href, localPath };
}

/** The project token file: beside the page, then one directory above it. */
export function findDesignFile(localPath: string | null): string | null {
  if (localPath === null) return null;
  const directory = dirname(localPath);
  for (const candidate of [
    join(directory, "DESIGN.md"),
    join(dirname(directory), "DESIGN.md"),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}
