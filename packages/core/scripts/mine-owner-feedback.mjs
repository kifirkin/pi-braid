#!/usr/bin/env node
/**
 * Read-only session feedback miner.
 *
 * Scans session JSONL transcripts for repeated owner corrections and writes
 * proposed evidence clusters to a chosen JSONL output path. Without --out, or
 * with --dry-run, it writes nothing and prints a JSON summary.
 *
 * Self-review integration flags:
 *   --self-review-store <dir>  writes <dir>/feedback-candidates.jsonl and keeps
 *                              incremental watermarks in <dir>/feedback-miner-state.json
 *   --state <file>             explicit incremental watermark state file
 *   --max-age-hours <n>        only scan session files modified within the window
 *   --limit-sessions <n>       cap selected session files (newest first)
 *   --max-runtime-ms <n>       bounded run budget for automatic triggers
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  globSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  extractCandidates,
  mergeSessionCandidates,
  mineOwnerFeedbackFromCandidates,
  planIncrementalRead,
  toCandidateRecord,
} from "./lib/owner-feedback-miner.mjs";

const MAX_BYTES_PER_FILE = 2 * 1024 * 1024;
const MAX_CANDIDATE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_CANDIDATE_FILE_LINES = 5000;
const KEEP_LINES_ON_ROTATE = 1000;

function usage() {
  return (
    "usage: node packages/core/scripts/mine-owner-feedback.mjs " +
    "[--sessions <dir-or-glob>] [--session <file> ...] [--out <proposals.jsonl>] " +
    "[--self-review-store <dir>] [--state <watermark.json>] [--max-age-hours <n>] " +
    "[--limit-sessions <n>] [--max-runtime-ms <n>] [--dry-run]"
  );
}

function parsePositiveNumber(value, flag, { integer = false } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || (integer && !Number.isInteger(n))) {
    throw new Error(`${flag} requires a non-negative ${integer ? "integer" : "number"}`);
  }
  return n;
}

export function parseArgs(argv) {
  const args = {
    sessions: undefined,
    sessionFiles: [],
    out: undefined,
    dryRun: false,
    selfReviewStore: undefined,
    state: undefined,
    maxAgeHours: undefined,
    limitSessions: undefined,
    maxRuntimeMs: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--sessions") args.sessions = argv[++i];
    else if (arg.startsWith("--sessions=")) args.sessions = arg.slice("--sessions=".length);
    else if (arg === "--session") args.sessionFiles.push(argv[++i]);
    else if (arg.startsWith("--session=")) args.sessionFiles.push(arg.slice("--session=".length));
    else if (arg === "--out") args.out = argv[++i];
    else if (arg.startsWith("--out=")) args.out = arg.slice("--out=".length);
    else if (arg === "--self-review-store") args.selfReviewStore = argv[++i];
    else if (arg.startsWith("--self-review-store=")) args.selfReviewStore = arg.slice("--self-review-store=".length);
    else if (arg === "--state") args.state = argv[++i];
    else if (arg.startsWith("--state=")) args.state = arg.slice("--state=".length);
    else if (arg === "--max-age-hours") args.maxAgeHours = parsePositiveNumber(argv[++i], "--max-age-hours");
    else if (arg.startsWith("--max-age-hours=")) {
      args.maxAgeHours = parsePositiveNumber(arg.slice("--max-age-hours=".length), "--max-age-hours");
    } else if (arg === "--limit-sessions") {
      args.limitSessions = parsePositiveNumber(argv[++i], "--limit-sessions", { integer: true });
    } else if (arg.startsWith("--limit-sessions=")) {
      args.limitSessions = parsePositiveNumber(arg.slice("--limit-sessions=".length), "--limit-sessions", {
        integer: true,
      });
    } else if (arg === "--max-runtime-ms") {
      args.maxRuntimeMs = parsePositiveNumber(argv[++i], "--max-runtime-ms", { integer: true });
    } else if (arg.startsWith("--max-runtime-ms=")) {
      args.maxRuntimeMs = parsePositiveNumber(arg.slice("--max-runtime-ms=".length), "--max-runtime-ms", {
        integer: true,
      });
    } else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--help" || arg === "-h") return { help: true };
    else throw new Error(`unknown argument ${JSON.stringify(arg)}`);
  }
  if (args.sessionFiles.some((value) => !value)) throw new Error("--session requires a file path");
  if (args.out !== undefined && !args.out) throw new Error("--out requires a path");
  if (args.sessions !== undefined && !args.sessions) throw new Error("--sessions requires a path");
  if (args.selfReviewStore !== undefined && !args.selfReviewStore) {
    throw new Error("--self-review-store requires a directory path");
  }
  if (args.state !== undefined && !args.state) throw new Error("--state requires a path");
  if (args.selfReviewStore && !args.out) {
    args.out = join(args.selfReviewStore, "feedback-candidates.jsonl");
    if (!args.state) args.state = join(args.selfReviewStore, "feedback-miner-state.json");
  }
  if (args.maxAgeHours === undefined && args.selfReviewStore) args.maxAgeHours = 72;
  if (args.limitSessions === undefined && args.selfReviewStore) args.limitSessions = 120;
  if (args.sessionFiles.length === 0 && !args.sessions) throw new Error("--sessions or --session is required");
  return args;
}

function jsonlFilesInDir(dir) {
  const out = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
    }
  };
  walk(dir);
  return out;
}

export function discoverSessionFiles(args) {
  const files = [...args.sessionFiles];
  if (args.sessions) {
    const source = args.sessions;
    if (existsSync(source) && statSync(source).isDirectory()) {
      files.push(...jsonlFilesInDir(source));
    } else if (existsSync(source) && statSync(source).isFile()) {
      files.push(source);
    } else if (/[*?[\]]/.test(source)) {
      const matches = globSync(source).filter((file) => file.endsWith(".jsonl")).sort();
      files.push(...matches);
    } else {
      throw new Error(`session source not found: ${source}`);
    }
  }
  return [...new Set(files)];
}

export function readSessionEntries(file) {
  const text = readFileSync(file, "utf8");
  const lines = text.split(/\r?\n/);
  return lines.map((line) => {
    if (!line.trim()) return null;
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  });
}

function selectSessionFiles(files, args, now = Date.now()) {
  const withStats = [];
  for (const file of files) {
    let stat;
    try {
      stat = statSync(file);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (args.maxAgeHours !== undefined && args.maxAgeHours > 0) {
      const cutoff = now - args.maxAgeHours * 60 * 60 * 1000;
      if (stat.mtimeMs < cutoff) continue;
    }
    withStats.push({ file, stat });
  }
  if (args.maxAgeHours !== undefined) {
    withStats.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || a.file.localeCompare(b.file));
  }
  const limited =
    args.limitSessions !== undefined && args.limitSessions > 0
      ? withStats.slice(0, args.limitSessions)
      : withStats;
  return limited;
}

function readState(statePath) {
  const empty = { schema: 1, lastRunAt: null, lastMinedAt: null, sessions: {}, emitted: {} };
  if (!statePath || !existsSync(statePath)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8"));
    if (!parsed || typeof parsed !== "object") return empty;
    return {
      schema: 1,
      lastRunAt: typeof parsed.lastRunAt === "string" ? parsed.lastRunAt : null,
      lastMinedAt: typeof parsed.lastMinedAt === "string" ? parsed.lastMinedAt : null,
      sessions: parsed.sessions && typeof parsed.sessions === "object" ? parsed.sessions : {},
      emitted: parsed.emitted && typeof parsed.emitted === "object" ? parsed.emitted : {},
    };
  } catch {
    return empty;
  }
}

function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
}

function countNewlinesBefore(file, byteOffset) {
  if (byteOffset <= 0) return 1;
  const fd = openSync(file, "r");
  let count = 1;
  try {
    const scanBuf = Buffer.allocUnsafe(65536);
    let scanOff = 0;
    while (scanOff < byteOffset) {
      const n = readSync(fd, scanBuf, 0, Math.min(scanBuf.length, byteOffset - scanOff), scanOff);
      if (n <= 0) break;
      for (let k = 0; k < n; k += 1) if (scanBuf[k] === 0x0a) count += 1;
      scanOff += n;
    }
  } finally {
    closeSync(fd);
  }
  return count;
}

function readChunk(file, startOffset, endOffset, maxBytes) {
  const length = Math.min(Math.max(0, maxBytes), Math.max(0, endOffset - startOffset));
  if (length === 0) return { entries: [], nextOffset: startOffset, truncated: false };
  const position = endOffset - length;
  const fd = openSync(file, "r");
  let bytesRead;
  const buffer = Buffer.allocUnsafe(length);
  try {
    bytesRead = readSync(fd, buffer, 0, length, position);
  } finally {
    closeSync(fd);
  }
  const slice = buffer.subarray(0, bytesRead);
  let begin = 0;
  // A tail read or capped incremental read can start inside a JSON line.
  if (position > 0) {
    const firstNewline = slice.indexOf(0x0a);
    if (firstNewline === -1) return { entries: [], nextOffset: position, truncated: true };
    begin = firstNewline + 1;
  }
  const lastNewline = slice.lastIndexOf(0x0a);
  if (lastNewline < begin) return { entries: [], nextOffset: position + begin, truncated: true };
  const complete = slice.subarray(begin, lastNewline + 1);
  const startLine = countNewlinesBefore(file, position + begin);
  const rawLines = complete.toString("utf8").split("\n");
  const entries = [];
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const line = rawLines[idx].replace(/\r$/, "");
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") {
        Object.defineProperty(parsed, "__line", {
          value: startLine + idx,
          enumerable: false,
        });
      }
      entries.push(parsed);
    } catch {
      // Skip malformed transcript lines.
    }
  }
  return { entries, nextOffset: position + lastNewline + 1, truncated: length < endOffset - startOffset };
}

function rotateCandidateFile(outPath) {
  if (!existsSync(outPath)) return;
  let stat;
  try {
    stat = statSync(outPath);
  } catch {
    return;
  }
  if (stat.size <= MAX_CANDIDATE_FILE_BYTES) return;
  const lines = readFileSync(outPath, "utf8").split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length <= MAX_CANDIDATE_FILE_LINES) return;
  const kept = lines.slice(-KEEP_LINES_ON_ROTATE);
  const tmp = `${outPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${kept.join("\n")}\n`, "utf8");
  renameSync(tmp, outPath);
}

function collectIncremental(args, selected, state) {
  const sessions = [];
  const nextSessions = {};
  const deadline = args.maxRuntimeMs !== undefined ? Date.now() + args.maxRuntimeMs : Number.POSITIVE_INFINITY;
  let deadlineReached = false;
  let processed = 0;
  for (const { file, stat } of selected) {
    if (Date.now() > deadline) {
      deadlineReached = true;
      break;
    }
    const abs = resolve(file);
    const prev = state.sessions[abs];
    const plan = planIncrementalRead(
      prev
        ? { offset: Number(prev.offset) || 0, size: Number(prev.size) || 0, mtimeMs: Number(prev.mtimeMs) || 0 }
        : undefined,
      { size: stat.size, mtimeMs: stat.mtimeMs },
      MAX_BYTES_PER_FILE,
    );
    let candidates = prev && Array.isArray(prev.candidates) && !plan.reset ? prev.candidates : [];
    let offset = prev && !plan.reset ? Number(prev.offset) || 0 : plan.startOffset;
    if (!plan.unchanged) {
      const chunk = readChunk(file, plan.startOffset, plan.endOffset, MAX_BYTES_PER_FILE);
      const extracted = extractCandidates(chunk.entries, abs);
      candidates = mergeSessionCandidates(candidates, extracted);
      offset = chunk.nextOffset;
    }
    nextSessions[abs] = {
      offset,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      candidates,
    };
    sessions.push({ sessionFile: abs, candidates });
    processed += 1;
  }
  return { sessions, nextSessions, processed, deadlineReached };
}

export function runCli(argv = process.argv.slice(2), io = process.stdout, now = Date.now()) {
  const startedAt = Date.now();
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`mine-owner-feedback: ${error.message}\n${usage()}\n`);
    return 2;
  }
  if (args.help) {
    io.write(`${usage()}\n`);
    return 0;
  }
  let files;
  try {
    files = discoverSessionFiles(args);
  } catch (error) {
    process.stderr.write(`mine-owner-feedback: ${error.message}\n`);
    return 2;
  }

  const incremental = Boolean(args.state);
  let result;
  let state = incremental ? readState(args.state) : null;
  let nextSessions = null;
  let collectedSessions = null;
  let processed;
  let deadlineReached = false;

  if (incremental) {
    const selected = selectSessionFiles(files, args, now);
    const collected = collectIncremental(args, selected, state);
    result = mineOwnerFeedbackFromCandidates(collected.sessions);
    nextSessions = collected.nextSessions;
    collectedSessions = collected.sessions;
    processed = collected.processed;
    deadlineReached = collected.deadlineReached;
  } else {
    const selected = selectSessionFiles(files, args, now);
    const sessions = selected.map(({ file }) => ({
      sessionFile: file,
      entries: readSessionEntries(file),
    }));
    result = mineOwnerFeedbackFromCandidates(sessions);
    processed = selected.length;
  }

  const dryRun = args.dryRun || !args.out;
  const minedAt = new Date(now).toISOString();
  let outWritten = false;
  let appended = 0;
  let skipped = 0;
  const outPath = args.out ? resolve(args.out) : null;
  const statePath = args.state ? resolve(args.state) : null;

  if (!dryRun && outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    if (incremental) {
      // Export theme clusters down to single-session support for digest metrics;
      // self-review.mjs still gates proposal-ledger emission on >=3 sessions.
      const digestClusters = mineOwnerFeedbackFromCandidates(collectedSessions || [], 1).proposals;
      const records = digestClusters.map((proposal) => toCandidateRecord(proposal, minedAt));
      if (args.selfReviewStore) rotateCandidateFile(outPath);
      const emitted = { ...(state?.emitted || {}) };
      const toAppend = [];
      for (const record of records) {
        const prev = emitted[record.signature];
        const evidenceCount = record.evidence.length;
        if (prev && Number(prev.sessions) >= record.sessions && Number(prev.evidenceCount) >= evidenceCount) {
          skipped += 1;
          continue;
        }
        toAppend.push(record);
        emitted[record.signature] = { sessions: record.sessions, evidenceCount, minedAt };
      }
      if (!existsSync(outPath)) writeFileSync(outPath, "", "utf8");
      if (toAppend.length > 0) {
        appendFileSync(outPath, `${toAppend.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
        appended = toAppend.length;
      }
      outWritten = true;
      const nextState = {
        schema: 1,
        lastRunAt: minedAt,
        lastMinedAt: minedAt,
        sessions: nextSessions || state?.sessions || {},
        emitted,
      };
      writeJsonAtomic(statePath, nextState);
    } else {
      const body = result.proposals.map((proposal) => JSON.stringify(proposal)).join("\n");
      writeFileSync(outPath, body.length > 0 ? `${body}\n` : "", "utf8");
      appended = result.proposals.length;
      outWritten = true;
    }
  }

  io.write(
    `${JSON.stringify({
      dryRun,
      sessions: processed,
      candidates: result.candidates,
      proposals: result.proposals.length,
      observations: result.observations,
      outWritten,
      outPath: outWritten ? outPath : null,
      appended,
      skipped,
      statePath: incremental && !dryRun ? statePath : null,
      lastMinedAt: minedAt,
      deadlineReached,
      durationMs: Date.now() - startedAt,
    })}\n`,
  );
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  process.exitCode = runCli();
}
