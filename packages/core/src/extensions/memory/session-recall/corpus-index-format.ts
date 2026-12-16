/**
 * Session corpus index - the shard format.
 *
 * Owns what a shard is made of: the format version, the archive-directory
 * filter, the row and manifest types, shard naming (`shardSlug`, `shardPath`,
 * `sessionIdFromPath`) and the extraction that turns one session body into
 * its user turns. No I/O and no clock here.
 */

import { createHash } from "node:crypto";
import { basename, join } from "node:path";

/** Shard layout version. A shard written by another format is unreadable, not
 *  migrated: the build regenerates it from the sessions. */
export const CORPUS_INDEX_FORMAT = 1;

/** Directory-name segment that holds compaction envelopes, never session bodies. */
export const ARCHIVE_SEGMENT = /(^|[/\\])archives[/\\]/;

/** One user turn. */
export interface CorpusTurn {
  /** Absolute path of the session file the turn was read from. */
  session: string;
  /** pi's session id, taken from the file name; the short cite handle. */
  session_id: string;
  /** Project label the session ran in (`projectFromPath`). */
  project: string;
  /** Entry timestamp, ISO-8601 (the file's date at midnight when absent). */
  ts: string;
  /** 1-based line number inside the session file. */
  line: number;
  /** The user's words, verbatim. */
  text: string;
}

/** One source session file as the shard's manifest records it. */
export interface CorpusShardFile {
  path: string;
  /** Source mtime in ms; with `size`, the incremental key. */
  mtimeMs: number;
  size: number;
  turns: number;
}

/** The shard's first line. Everything the reader needs to accept or refuse it. */
export interface CorpusShardManifest {
  kind: "manifest";
  format: number;
  project: string;
  built_at: string;
  /** Source session files the shard covers. */
  sessions: number;
  /** Rows written; row count must equal this. */
  turns: number;
  /** Summed UTF-8 bytes of the row texts. */
  bytes: number;
  files: CorpusShardFile[];
}

export interface LoadedShard {
  path: string;
  manifest: CorpusShardManifest;
  turns: CorpusTurn[];
}

export type CorpusLoad =
  | { ok: true; dir: string; shards: LoadedShard[] }
  | { ok: false; dir: string; reason: string; shards: string[] };

export interface BuildOptions {
  sessionsDir: string;
  indexDir?: string;
  now?: () => Date;
  /** Ignore existing shards and re-parse every session file. */
  rebuild?: boolean;
  /** Structural sink for `scripts/build-corpus-index.mjs --verbose`. */
  progress?: (line: string) => void;
}

export interface BuildReport {
  index_dir: string;
  projects: number;
  shards: number;
  sessions: number;
  turns: number;
  bytes: number;
  /** Session files parsed this run. */
  parsed_files: number;
  /** Session files whose rows were carried over from an unchanged shard. */
  reused_files: number;
  /** Session files the shard dropped because they are gone from disk. */
  removed_files: number;
  /** Unreadable session files, by path. */
  skipped: string[];
  elapsed_ms: number;
}

/** Thrown by the shard reader; the message names the shard and the defect. */
export class CorpusShardError extends Error {
  constructor(
    readonly shardPath: string,
    readonly defect: string,
  ) {
    super(`${shardPath}: ${defect}`);
    this.name = "CorpusShardError";
  }
}

/** pi's session file name is `<iso-ts>_<session-id>.jsonl`; a shard cites the id. */
const SESSION_ID_IN_NAME = /_([0-9a-z][0-9a-z-]{7,})\.jsonl$/i;

/**
 * File-name stem for one project's shard.
 *
 * The project label is decoded from an encoded directory name, which is lossy
 * (`-` is both a separator and a legal character inside a name), so two
 * different projects can decode to one label and two labels can sanitize to one
 * stem. The digest of the label keeps one shard per project; the readable
 * prefix keeps the directory browsable. Every reader goes through here, so a
 * writer and a reader cannot name different files.
 */
export function shardSlug(project: string): string {
  const safe =
    project
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/-{2,}/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "")
      .slice(0, 80) || "project";
  const digest = createHash("sha256").update(project).digest("hex").slice(0, 8);
  return `${safe}-${digest}`;
}

/** Absolute path of one project's shard. */
export function shardPath(indexDir: string, project: string): string {
  return join(indexDir, `${shardSlug(project)}.jsonl`);
}

/** The session id a session file name carries, or the file's stem when it carries none. */
export function sessionIdFromPath(sessionPath: string): string {
  const name = basename(sessionPath);
  const match = SESSION_ID_IN_NAME.exec(name);
  return match?.[1] ?? name.replace(/\.jsonl$/, "");
}

/** The `YYYY-MM-DD` date a session file name starts with, or null. */
export function dateFromName(sessionPath: string): string | null {
  const match = basename(sessionPath).match(/^(\d{4}-\d{2}-\d{2})T/);
  return match?.[1] ?? null;
}

/** Text of a message's content: a string, or the text blocks joined. */
function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (block): block is { type?: unknown; text?: unknown } => !!block && typeof block === "object",
    )
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join(" ");
}

export interface ExtractOptions {
  session: string;
  project: string;
  /** Fallback timestamp for entries that carry none. */
  fileDate: string | null;
}

/**
 * Every user turn in one session body, in file order.
 *
 * A turn is a `message` entry whose role is `user` and whose content carries
 * text. The role alone is not enough: a tool result is delivered as a
 * user-role message with `tool_result` blocks and no text, and a thought or a
 * blank paste carries no words worth indexing. Blank text is dropped here so
 * the corpus holds only what the human actually typed.
 */
export function extractUserTurns(content: string, opts: ExtractOptions): CorpusTurn[] {
  const sessionId = sessionIdFromPath(opts.session);
  const fallbackTs = opts.fileDate ? `${opts.fileDate}T00:00:00.000Z` : "";
  const turns: CorpusTurn[] = [];
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.includes('"user"')) continue;
    let entry: {
      type?: unknown;
      timestamp?: unknown;
      message?: { role?: unknown; content?: unknown };
    };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type !== "message") continue;
    if (entry.message?.role !== "user") continue;
    const text = textOfContent(entry.message.content);
    if (!text.trim()) continue;
    turns.push({
      session: opts.session,
      session_id: sessionId,
      project: opts.project,
      ts: typeof entry.timestamp === "string" ? entry.timestamp : fallbackTs,
      line: i + 1,
      text,
    });
  }
  return turns;
}
