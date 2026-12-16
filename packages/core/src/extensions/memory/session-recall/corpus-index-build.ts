/**
 * Session corpus index - the incremental writer.
 *
 * Walks the session files once (`buildCorpusIndex`), groups them by project,
 * carries the rows of unchanged files over from the previous shard without
 * parsing them, and writes one shard per project atomically.
 */

import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { corpusIndexDir } from "../../../lib/config/braid-paths.js";
import { projectFromPath, walkJsonlFiles } from "./search.js";
import {
  ARCHIVE_SEGMENT,
  CORPUS_INDEX_FORMAT,
  dateFromName,
  extractUserTurns,
  shardPath,
  type BuildOptions,
  type BuildReport,
  type CorpusShardFile,
  type CorpusShardManifest,
  type CorpusTurn,
  type LoadedShard,
} from "./corpus-index-format.js";
import { readShard } from "./corpus-index-read.js";

interface SourceFile {
  path: string;
  mtimeMs: number;
  size: number;
}

/** Group the session bodies by project label. */
async function groupByProject(sessionsDir: string): Promise<Map<string, SourceFile[]>> {
  const grouped = new Map<string, SourceFile[]>();
  for (const path of await walkJsonlFiles(sessionsDir)) {
    if (ARCHIVE_SEGMENT.test(path)) continue;
    let info: { mtimeMs: number; size: number };
    try {
      info = await stat(path);
    } catch {
      continue;
    }
    const project = projectFromPath(path);
    const list = grouped.get(project);
    const entry = { path, mtimeMs: info.mtimeMs, size: info.size };
    if (list) list.push(entry);
    else grouped.set(project, [entry]);
  }
  return grouped;
}

function manifestLine(manifest: CorpusShardManifest): string {
  return JSON.stringify(manifest);
}

/** Row text bytes, the figure the shard's manifest records. */
function textBytes(turns: CorpusTurn[]): number {
  let bytes = 0;
  for (const turn of turns) bytes += Buffer.byteLength(turn.text, "utf8");
  return bytes;
}

/**
 * Walk the session files once and write one shard per project.
 *
 * Incremental by (mtime, size): a session file whose stamp still matches its
 * manifest entry contributes its previous rows without being parsed, so a
 * daily refresh costs what changed rather than the corpus. A shard that cannot
 * be read is not repaired in place - it is rebuilt from its session files,
 * which is the only authority for derived data.
 */
export async function buildCorpusIndex(opts: BuildOptions): Promise<BuildReport> {
  const started = Date.now();
  const dir = opts.indexDir ?? corpusIndexDir();
  const now = opts.now ?? (() => new Date());
  await mkdir(dir, { recursive: true });
  const grouped = await groupByProject(opts.sessionsDir);

  const report: BuildReport = {
    index_dir: dir,
    projects: grouped.size,
    shards: 0,
    sessions: 0,
    turns: 0,
    bytes: 0,
    parsed_files: 0,
    reused_files: 0,
    removed_files: 0,
    skipped: [],
    elapsed_ms: 0,
  };

  for (const [project, files] of grouped) {
    const shard = shardPath(dir, project);
    let previous: LoadedShard | null = null;
    if (!opts.rebuild) {
      try {
        previous = await readShard(shard);
      } catch {
        // A corrupt or absent shard costs a rebuild, never a merge: derived
        // data has one authority, the session files.
        previous = null;
      }
    }
    const previousFiles = new Map<string, CorpusShardFile>();
    const previousRows = new Map<string, CorpusTurn[]>();
    if (previous && previous.manifest.project === project) {
      for (const file of previous.manifest.files) previousFiles.set(file.path, file);
      for (const turn of previous.turns) {
        const rows = previousRows.get(turn.session);
        if (rows) rows.push(turn);
        else previousRows.set(turn.session, [turn]);
      }
    }

    const turns: CorpusTurn[] = [];
    const manifestFiles: CorpusShardFile[] = [];
    for (const file of files) {
      const known = previousFiles.get(file.path);
      const carried = previousRows.get(file.path);
      if (known && carried && known.mtimeMs === file.mtimeMs && known.size === file.size) {
        for (const turn of carried) turns.push(turn);
        manifestFiles.push({ ...file, turns: carried.length });
        report.reused_files++;
        continue;
      }
      let content: string;
      try {
        content = await readFile(file.path, "utf-8");
      } catch (err) {
        report.skipped.push(`${file.path}: ${(err as Error).message}`);
        continue;
      }
      const extracted = extractUserTurns(content, {
        session: file.path,
        project,
        fileDate: dateFromName(file.path),
      });
      for (const turn of extracted) turns.push(turn);
      manifestFiles.push({ ...file, turns: extracted.length });
      report.parsed_files++;
    }

    // Files the manifest carried that the walk no longer sees. Counted, not
    // guessed at: a shard that silently kept them would cite a deleted file.
    for (const path of previousFiles.keys()) {
      if (!files.some((file) => file.path === path)) report.removed_files++;
    }

    turns.sort((a, b) => a.session.localeCompare(b.session) || a.line - b.line);
    const manifest: CorpusShardManifest = {
      kind: "manifest",
      format: CORPUS_INDEX_FORMAT,
      project,
      built_at: now().toISOString(),
      sessions: manifestFiles.length,
      turns: turns.length,
      bytes: textBytes(turns),
      files: manifestFiles,
    };
    const body = [manifestLine(manifest), ...turns.map((turn) => JSON.stringify(turn))].join("\n");
    const temp = `${shard}.tmp-${process.pid}`;
    await writeFile(temp, `${body}\n`, "utf-8");
    await rename(temp, shard);

    report.shards++;
    report.sessions += manifestFiles.length;
    report.turns += manifest.turns;
    report.bytes += manifest.bytes;
    opts.progress?.(
      `${project}: ${manifest.turns} turns from ${manifestFiles.length} sessions ` +
        `(${(manifest.bytes / 1_048_576).toFixed(2)} MB)`,
    );
  }

  report.elapsed_ms = Date.now() - started;
  return report;
}
