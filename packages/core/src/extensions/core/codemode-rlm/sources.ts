/**
 * The host side of the `rlm` sandbox's reads: the root every path must stay
 * inside, the source list a call exposes, byte paging, and the literal search.
 *
 * The VM has no file system, so a script reads only what these functions hand
 * it, and they hand it nothing outside `realpath(base_dir)`. Every path is
 * resolved and its real target checked: an absolute path outside the root, a
 * `..` escape, and a symlink whose target leaves the root each get their own
 * refusal naming the path and where it resolved. A refusal is an Error thrown
 * into the script; nothing outside the root is readable, searchable or pageable.
 *
 * Paging is by byte offset over UTF-8 text. A page never ends inside a
 * multi-byte sequence and `next_offset` is the byte just past the text it
 * returned, so a script that follows `next_offset` from 0 rebuilds the file
 * byte for byte. An offset that lands inside a character starts the page at the
 * next character boundary rather than returning half a character.
 */

import {
  closeSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import type { Dirent } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { BINARY_PROBE_BYTES, MAX_SOURCES, describeValue } from "./limits.js";

/** One file a call exposes as a source: its path relative to the root, its real path, its size. */
export interface RlmSource {
  path: string;
  abs: string;
  bytes: number;
}

/** A path the call did not expose, with why. Never dropped without a reason. */
export interface RlmSkipped {
  path: string;
  reason: string;
}

export interface RlmSourceSet {
  /** The real path of the root. */
  baseDir: string;
  /** Sorted by `path`. */
  sources: RlmSource[];
  skipped: RlmSkipped[];
  /** The 20,000-source cap stopped the walk. */
  truncated: boolean;
}

export type CollectResult = { ok: true; set: RlmSourceSet } | { ok: false; refusal: string };

export type BaseDirResult = { ok: true; baseDir: string } | { ok: false; refusal: string };

export type RootPathResult =
  | { ok: true; abs: string; rel: string }
  | { ok: false; refusal: string };

/** `a/b` regardless of the host separator, so a source path is stable across platforms. */
export function toPosix(path: string): string {
  return sep === "/" ? path : path.split(sep).join("/");
}

/** True when `path` is `root` itself or anywhere under it. Both must be resolved paths. */
export function insideRoot(root: string, path: string): boolean {
  if (path === root) return true;
  return path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/** Resolve a `base_dir` argument (or the fallback) to the root's real directory. */
export function resolveBaseDir(raw: unknown, fallback: string): BaseDirResult {
  const requested = raw === undefined || raw === null ? fallback : raw;
  if (typeof requested !== "string" || requested.trim() === "") {
    return { ok: false, refusal: `base_dir must be a directory path, got ${describeValue(raw)}` };
  }
  const abs = resolve(requested);
  let real: string;
  try {
    real = realpathSync(abs);
  } catch {
    return { ok: false, refusal: `base_dir ${abs} does not exist` };
  }
  let directory: boolean;
  try {
    directory = statSync(real).isDirectory();
  } catch {
    directory = false;
  }
  if (!directory) return { ok: false, refusal: `base_dir ${abs} is not a directory` };
  return { ok: true, baseDir: real };
}

/**
 * Resolve one path argument against the root, or refuse it by name.
 *
 * The lexical check comes first so `../x` is reported as the escape it is even
 * when nothing is there, and the realpath check second so a symlink pointing
 * out of the root is refused for what it resolves to rather than silently read
 * from the outside.
 */
export function resolveRootPath(
  baseDir: string,
  requested: unknown,
  what = "path",
): RootPathResult {
  if (typeof requested !== "string" || requested.trim() === "") {
    return {
      ok: false,
      refusal: `${what} must be a non-empty string, got ${describeValue(requested)}`,
    };
  }
  const lexical = resolve(baseDir, requested);
  if (!insideRoot(baseDir, lexical)) {
    const viaParent = !isAbsolute(requested) && requested.split(/[\\/]/).includes("..");
    return {
      ok: false,
      refusal: viaParent
        ? `${JSON.stringify(requested)} escapes the root ${baseDir} through ".." (it resolves to ${lexical})`
        : `${JSON.stringify(requested)} is outside the root ${baseDir} (it resolves to ${lexical})`,
    };
  }
  let real: string;
  try {
    real = realpathSync(lexical);
  } catch {
    return { ok: false, refusal: `${JSON.stringify(requested)} does not exist under ${baseDir}` };
  }
  if (!insideRoot(baseDir, real)) {
    return {
      ok: false,
      refusal: `${JSON.stringify(requested)} is a symlink to ${real}, outside the root ${baseDir}`,
    };
  }
  const rel = toPosix(relative(baseDir, lexical)) || ".";
  return { ok: true, abs: real, rel };
}

/** Read at most `bytes` from the start of a file. */
function readHead(abs: string, bytes: number): Buffer {
  const fd = openSync(abs, "r");
  try {
    const buffer = Buffer.allocUnsafe(bytes);
    const read = readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

/**
 * The sources a call exposes: every requested path, with a directory walked
 * recursively in name order.
 *
 * A file is a source when its first 8 KiB hold no NUL byte; a file that does
 * is listed as skipped with that reason, and so is a symlink whose target
 * leaves the root, a symlink to a directory (not walked, so a loop cannot
 * form), and anything that is not a regular file. A walk that reaches the
 * source cap (20,000 unless a caller lowers it) stops and reports `truncated`.
 */
export function collectSources(
  baseDir: string,
  paths: readonly string[],
  maxSources: number = MAX_SOURCES,
): CollectResult {
  const found = new Map<string, RlmSource>();
  const skipped = new Map<string, string>();
  let truncated = false;
  let capped = false;

  const addFile = (rel: string, abs: string) => {
    if (found.has(rel) || skipped.has(rel)) return;
    if (found.size >= maxSources) {
      truncated = true;
      capped = true;
      return;
    }
    let probe: Buffer;
    try {
      probe = readHead(abs, BINARY_PROBE_BYTES);
    } catch (error) {
      skipped.set(rel, `not a source: its head could not be read (${messageOf(error)})`);
      return;
    }
    if (probe.includes(0)) {
      skipped.set(rel, "not a source: a NUL byte in its first 8 KiB");
      return;
    }
    let bytes: number;
    try {
      bytes = statSync(abs).size;
    } catch (error) {
      skipped.set(rel, `not a source: its size could not be read (${messageOf(error)})`);
      return;
    }
    found.set(rel, { path: rel, abs, bytes });
  };

  const walk = (dirAbs: string, dirRel: string) => {
    if (capped) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch (error) {
      skipped.set(dirRel, `not walked: it could not be listed (${messageOf(error)})`);
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (capped) return;
      const rel = dirRel === "." ? entry.name : `${dirRel}/${entry.name}`;
      const abs = join(dirAbs, entry.name);
      if (entry.isSymbolicLink()) {
        let real: string;
        try {
          real = realpathSync(abs);
        } catch {
          skipped.set(rel, "not a source: the symlink's target does not exist");
          continue;
        }
        if (!insideRoot(baseDir, real)) {
          skipped.set(rel, `not a source: a symlink to ${real}, outside the root`);
          continue;
        }
        let target: ReturnType<typeof statSync> | undefined;
        try {
          target = statSync(real);
        } catch (error) {
          skipped.set(
            rel,
            `not a source: the symlink's target cannot be read (${messageOf(error)})`,
          );
          continue;
        }
        if (target.isDirectory()) {
          skipped.set(rel, "not walked: a symlink to a directory");
          continue;
        }
        if (!target.isFile()) {
          skipped.set(rel, "not a source: not a regular file");
          continue;
        }
        addFile(rel, real);
        continue;
      }
      if (entry.isDirectory()) {
        walk(abs, rel);
        continue;
      }
      if (entry.isFile()) addFile(rel, abs);
      else skipped.set(rel, "not a source: not a regular file");
    }
  };

  for (const requested of paths) {
    const target = resolveRootPath(baseDir, requested, "paths entry");
    if (!target.ok) return { ok: false, refusal: target.refusal };
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(target.abs);
    } catch (error) {
      return {
        ok: false,
        refusal: `paths entry ${JSON.stringify(requested)} cannot be read (${messageOf(error)})`,
      };
    }
    if (stat.isDirectory()) walk(target.abs, target.rel);
    else addFile(target.rel, target.abs);
  }

  const sources = [...found.values()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const skippedRows = [...skipped.entries()]
    .map(([path, reason]) => ({ path, reason }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { ok: true, set: { baseDir, sources, skipped: skippedRows, truncated } };
}

/** One byte page of a file. */
export interface RlmPage {
  path: string;
  offset: number;
  text: string;
  bytes: number;
  next_offset: number;
  eof: boolean;
}

/**
 * How many bytes the UTF-8 character starting at `buf[i]` takes. A byte that
 * cannot start a sequence counts as one, so an invalid byte never makes the
 * page end look like a truncated character.
 */
function sequenceLength(lead: number): number {
  if (lead < 0x80) return 1;
  if (lead >= 0xf0 && lead <= 0xf7) return 4;
  if (lead >= 0xe0 && lead <= 0xef) return 3;
  if (lead >= 0xc2 && lead <= 0xdf) return 2;
  return 1;
}

/**
 * The end of the last complete character in `buf` from `from` on: the slice
 * length when the last byte finishes a character, else the index of the
 * character that runs past the slice.
 */
function completeUtf8End(buf: Buffer, from: number): number {
  const len = buf.length;
  if (len === 0) return 0;
  let at = len - 1;
  let steps = 0;
  while (at >= from && steps < 3 && (buf[at] & 0xc0) === 0x80) {
    at -= 1;
    steps += 1;
  }
  if (at < from) return len;
  return len - at < sequenceLength(buf[at]) ? at : len;
}

/**
 * Read one page of `abs` from byte `offset`, at most `limit` bytes.
 *
 * `bytes` counts the bytes of the returned text, and `next_offset` is the byte
 * just past it, so `pages(offset = 0)`, then `offset = next_offset`, ... rebuilds
 * the file's text exactly. `eof` is true once `next_offset` reaches the file's
 * size; an offset at or past the end returns an empty page with `eof` true.
 */
export function readPage(abs: string, rel: string, offset: number, limit: number): RlmPage {
  const fd = openSync(abs, "r");
  try {
    const size = fstatSync(fd).size;
    if (offset >= size) {
      return { path: rel, offset, text: "", bytes: 0, next_offset: offset, eof: true };
    }
    const span = Math.min(limit, size - offset);
    const buffer = Buffer.allocUnsafe(span);
    const read = readSync(fd, buffer, 0, span, offset);
    const slice = buffer.subarray(0, read);
    // An offset that lands inside a character starts the page at the next one.
    let start = 0;
    while (start < slice.length && (slice[start] & 0xc0) === 0x80) start += 1;
    let end = completeUtf8End(slice, start);
    if (end <= start) end = slice.length;
    const text = slice.subarray(start, end).toString("utf8");
    const nextOffset = offset + end;
    return {
      path: rel,
      offset,
      text,
      bytes: end - start,
      next_offset: nextOffset,
      eof: nextOffset >= size,
    };
  } finally {
    closeSync(fd);
  }
}

/** One literal hit: where the window starts, the line the hit is on, and the window. */
export interface RlmSearchHit {
  path: string;
  line: number;
  offset: number;
  text: string;
}

export interface RlmSearchResult {
  hits: RlmSearchHit[];
  scanned_bytes: number;
  truncated: boolean;
  unscanned: string[];
}

export interface RlmSearchOptions {
  limit: number;
  window: number;
  caseInsensitive: boolean;
  maxScanBytes: number;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A literal substring scan over `files` in path order.
 *
 * Each hit carries the file, the 1-based line the hit starts on, the byte
 * offset of the window's first byte, and the window: at most `window`
 * characters holding the hit with its surrounding context, centred on the hit
 * (the hit alone when it is longer than the window). Matches may overlap.
 *
 * A source whose size does not fit the remaining scan budget, one the hit
 * limit stopped, and every source after them are named in `unscanned` with
 * `truncated` true: a scan that stopped early says which files it did not read
 * to the end, and nothing is dropped without a name.
 */
export function searchSources(
  files: readonly RlmSource[],
  query: string,
  options: RlmSearchOptions,
): RlmSearchResult {
  const hits: RlmSearchHit[] = [];
  const unscanned: string[] = [];
  let scanned = 0;
  let truncated = false;
  let remaining = options.maxScanBytes;
  const pattern = new RegExp(escapeRegExp(query), options.caseInsensitive ? "giu" : "gu");

  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    if (file === undefined) continue;
    if (hits.length >= options.limit) {
      truncated = true;
      for (const rest of files.slice(index)) unscanned.push(rest.path);
      break;
    }
    if (file.bytes > remaining) {
      truncated = true;
      unscanned.push(file.path);
      continue;
    }
    let text: string;
    try {
      text = readFileSync(file.abs, "utf8");
    } catch {
      truncated = true;
      unscanned.push(file.path);
      continue;
    }
    remaining -= file.bytes;
    scanned += file.bytes;

    let newlineCount = 0;
    let newlinePos = 0;
    let byteCursor = 0;
    let byteValue = 0;
    const byteAt = (charIndex: number): number => {
      if (charIndex >= byteCursor) {
        byteValue += Buffer.byteLength(text.slice(byteCursor, charIndex), "utf8");
        byteCursor = charIndex;
        return byteValue;
      }
      return Buffer.byteLength(text.slice(0, charIndex), "utf8");
    };

    pattern.lastIndex = 0;
    let stopped = false;
    for (;;) {
      const match = pattern.exec(text);
      if (match === null) break;
      const at = match.index;
      const length = match[0].length;
      let newline = text.indexOf("\n", newlinePos);
      while (newline !== -1 && newline < at) {
        newlineCount += 1;
        newlinePos = newline + 1;
        newline = text.indexOf("\n", newlinePos);
      }
      const pad = Math.max(0, options.window - length);
      const before = Math.floor(pad / 2);
      const sliceStart = Math.max(0, at - before);
      const sliceEnd = Math.min(text.length, at + length + (pad - before));
      hits.push({
        path: file.path,
        line: newlineCount + 1,
        offset: byteAt(sliceStart),
        text: text.slice(sliceStart, sliceEnd),
      });
      if (hits.length >= options.limit) {
        stopped = true;
        break;
      }
      pattern.lastIndex = at + 1;
    }
    if (stopped) {
      truncated = true;
      for (const rest of files.slice(index)) unscanned.push(rest.path);
      break;
    }
  }

  return { hits, scanned_bytes: scanned, truncated, unscanned };
}

/** A thrown value as one line of text. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
