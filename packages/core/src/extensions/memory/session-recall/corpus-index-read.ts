/**
 * Session corpus index - the fail-closed reader and the freshness check.
 *
 * Owns reading shards whole or refusing them with the defect named
 * (`readShard`, `loadCorpusIndex`), the drift measure against the session
 * files (`corpusIndexFreshness`), and the mutable drift bound
 * `ASK_STALE_REFUSAL_FILES`, changed only through `setAskStaleRefusalFiles`.
 */

import { readFile, readdir, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { corpusIndexDir } from "../../../lib/config/braid-paths.js";
import { projectFromPath, walkJsonlFiles } from "./search.js";
import {
  ARCHIVE_SEGMENT,
  CORPUS_INDEX_FORMAT,
  CorpusShardError,
  type CorpusLoad,
  type CorpusShardFile,
  type CorpusShardManifest,
  type CorpusTurn,
  type LoadedShard,
} from "./corpus-index-format.js";

function parseManifest(line: string, shard: string): CorpusShardManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new CorpusShardError(shard, "first line is not JSON (truncated or foreign file)");
  }
  const manifest = parsed as Partial<CorpusShardManifest> | null;
  if (!manifest || typeof manifest !== "object") {
    throw new CorpusShardError(shard, "first line is not an object");
  }
  if (manifest.kind !== "manifest") {
    throw new CorpusShardError(shard, "first line is not a manifest");
  }
  if (manifest.format !== CORPUS_INDEX_FORMAT) {
    throw new CorpusShardError(
      shard,
      `format ${String(manifest.format)} is not the supported format ${CORPUS_INDEX_FORMAT}`,
    );
  }
  if (typeof manifest.project !== "string" || !manifest.project) {
    throw new CorpusShardError(shard, "manifest carries no project");
  }
  if (typeof manifest.built_at !== "string" || Number.isNaN(Date.parse(manifest.built_at))) {
    throw new CorpusShardError(shard, "manifest carries no readable built_at");
  }
  if (typeof manifest.turns !== "number" || !Number.isFinite(manifest.turns)) {
    throw new CorpusShardError(shard, "manifest carries no turn count");
  }
  if (!Array.isArray(manifest.files)) {
    throw new CorpusShardError(shard, "manifest carries no file list");
  }
  return manifest as CorpusShardManifest;
}

function parseRow(line: string, shard: string, manifest: CorpusShardManifest): CorpusTurn {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new CorpusShardError(shard, "a row is not JSON (partial write?)");
  }
  const row = parsed as Partial<CorpusTurn> | null;
  if (!row || typeof row !== "object") {
    throw new CorpusShardError(shard, "a row is not an object");
  }
  if (typeof row.session !== "string" || !isAbsolute(row.session)) {
    throw new CorpusShardError(shard, "a row names no absolute session path");
  }
  if (typeof row.project !== "string" || row.project !== manifest.project) {
    throw new CorpusShardError(shard, "a row names a project the manifest does not");
  }
  if (typeof row.session_id !== "string" || !row.session_id) {
    throw new CorpusShardError(shard, "a row carries no session id");
  }
  if (typeof row.ts !== "string" || Number.isNaN(Date.parse(row.ts))) {
    throw new CorpusShardError(shard, "a row carries no readable timestamp");
  }
  if (typeof row.line !== "number" || !Number.isInteger(row.line) || row.line < 1) {
    throw new CorpusShardError(shard, "a row carries no line number");
  }
  if (typeof row.text !== "string" || !row.text.trim()) {
    throw new CorpusShardError(shard, "a row carries no text");
  }
  return row as CorpusTurn;
}

/** Read and validate one shard. Whole or nothing - see CorpusShardError. */
export async function readShard(shard: string): Promise<LoadedShard> {
  let raw: string;
  try {
    raw = await readFile(shard, "utf-8");
  } catch (err) {
    throw new CorpusShardError(shard, `unreadable: ${(err as Error).message}`);
  }
  const lines = raw.split("\n").filter((line) => line.trim() !== "");
  if (lines.length === 0) {
    throw new CorpusShardError(shard, "empty file (no manifest)");
  }
  const manifest = parseManifest(lines[0] as string, shard);
  const turns: CorpusTurn[] = [];
  for (let i = 1; i < lines.length; i++) {
    turns.push(parseRow(lines[i] as string, shard, manifest));
  }
  if (turns.length !== manifest.turns) {
    throw new CorpusShardError(
      shard,
      `${turns.length} rows but the manifest records ${manifest.turns} (partial write?)`,
    );
  }
  return { path: shard, manifest, turns };
}

/**
 * Load every shard under the corpus index directory, or refuse.
 *
 * Refusal is the point: a caller that cannot read its evidence must say so.
 * `reason` names the first unreadable shard and its defect; `shards` lists
 * every shard path the directory held, so a refusal can show its population.
 * A `project` filter narrows which shards are read, and a filter that matches
 * nothing is still a refusal - an empty population cannot answer either.
 */
export async function loadCorpusIndex(
  opts: {
    indexDir?: string;
    project?: string | null;
  } = {},
): Promise<CorpusLoad> {
  const dir = opts.indexDir ?? corpusIndexDir();
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith(".jsonl")).sort();
  } catch {
    return { ok: false, dir, reason: `no index directory at ${dir}`, shards: [] };
  }
  if (names.length === 0) {
    return { ok: false, dir, reason: `no shards in ${dir}`, shards: [] };
  }
  const paths = names.map((name) => join(dir, name));
  const shards: LoadedShard[] = [];
  for (const path of paths) {
    let shard: LoadedShard;
    try {
      shard = await readShard(path);
    } catch (err) {
      // The reader's contract is a refusal, never a throw: a caller that has to
      // catch to learn "cannot answer" is a caller that will answer anyway.
      const detail = err instanceof CorpusShardError ? err.defect : (err as Error).message;
      return { ok: false, dir, reason: `${path}: ${detail}`, shards: paths };
    }
    const wanted = opts.project ?? null;
    if (wanted && shard.manifest.project !== wanted) continue;
    shards.push(shard);
  }
  if (shards.length === 0) {
    return {
      ok: false,
      dir,
      reason: `no shard matches project "${opts.project}" (shards: ${names.length})`,
      shards: paths,
    };
  }
  return { ok: true, dir, shards };
}

/**
 * How far the index has drifted from the session files.
 *
 * A shard is derived data, so an answer built from it is only as new as the
 * last build. The check is one walk plus one stat per file in the population:
 * cheap next to the answer, and it lets the result carry its own freshness
 * instead of presenting a stale population as current.
 */
export interface CorpusFreshness {
  /** Session files the index covers. */
  indexed: number;
  /** Indexed files whose mtime or size moved since the build. */
  changed: number;
  /** Session files present on disk that no shard covers. */
  added: number;
  /** Indexed files that are gone from disk. */
  removed: number;
  /** `changed + added`: the files the index does not reflect. */
  drift: number;
  /** Newest source mtime seen among changed and added files, ISO-8601. */
  newest_change: string | null;
}

/**
 * Session files the index may be behind before `ask` refuses to answer from it.
 *
 * Counted in session files because that is the unit a shard's manifest records.
 * What it bounds is the refresh rhythm: the corpus this index was measured over
 * gained about 130 session files a day (3,946 files over the 30 days before a
 * rebuild, against 4,221 indexed), so 100 sits under one refresh cycle - an
 * index that missed a day refuses instead of ranking a corpus it does not have,
 * while the filings of a working hour (the caller's own session is always newer
 * than the build) still answer with the drift named first.
 *
 * What would move this number is a measurement, not taste: recall@k over
 * questions whose answering turn is newer than the build, scored against drift.
 */
export let ASK_STALE_REFUSAL_FILES = 100;

/**
 * Move the drift bound, returning the value now in force.
 *
 * The refusal compares against `ASK_STALE_REFUSAL_FILES` itself, so setting it
 * here moves the refusal everywhere; a bound copied into the comparison would
 * be one no single edit could flip, and a test that sets it here proves the
 * comparison reads it here.
 */
export function setAskStaleRefusalFiles(files: number): number {
  if (!Number.isFinite(files) || files < 0) {
    throw new Error(`session ask: the drift bound is a file count, got ${String(files)}`);
  }
  ASK_STALE_REFUSAL_FILES = files;
  return ASK_STALE_REFUSAL_FILES;
}

/**
 * How far the index has drifted from the session files it claims.
 *
 * The population is the corpus the loaded shards cover, which is the question
 * `buildCorpusIndex` answers when it writes them: `project` narrows the walk to
 * the files that would land in that project's shard, and without it every
 * session file on disk counts, because an answer that reads every shard claims
 * every project. Counting the whole tree for a one-project load reported every
 * other project's sessions as drift, so a shard built seconds earlier read as
 * thousands of files stale.
 */
export async function corpusIndexFreshness(
  shards: LoadedShard[],
  sessionsDir: string,
  opts: { project?: string | null } = {},
): Promise<CorpusFreshness> {
  const indexed = new Map<string, CorpusShardFile>();
  for (const shard of shards) {
    for (const file of shard.manifest.files) indexed.set(file.path, file);
  }
  // The same exact label the load filtered on and the build grouped by: a
  // substring match would fold a project and its sibling whose label starts
  // the same way into one population, and report one's sessions as the other's
  // drift.
  const scope = opts.project ?? null;
  const onDisk = (await walkJsonlFiles(sessionsDir)).filter(
    (path) => !ARCHIVE_SEGMENT.test(path) && (scope === null || projectFromPath(path) === scope),
  );
  let changed = 0;
  let added = 0;
  let newest = 0;
  const seen = new Set<string>();
  for (const path of onDisk) {
    seen.add(path);
    const known = indexed.get(path);
    if (!known) {
      added++;
      try {
        newest = Math.max(newest, (await stat(path)).mtimeMs);
      } catch {
        /* vanished between walk and stat */
      }
      continue;
    }
    let info: { mtimeMs: number; size: number };
    try {
      info = await stat(path);
    } catch {
      continue;
    }
    if (info.mtimeMs !== known.mtimeMs || info.size !== known.size) {
      changed++;
      newest = Math.max(newest, info.mtimeMs);
    }
  }
  let removed = 0;
  for (const path of indexed.keys()) if (!seen.has(path)) removed++;
  return {
    indexed: indexed.size,
    changed,
    added,
    removed,
    drift: changed + added,
    newest_change: newest > 0 ? new Date(newest).toISOString() : null,
  };
}
