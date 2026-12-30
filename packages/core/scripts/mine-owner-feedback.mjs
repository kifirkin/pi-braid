#!/usr/bin/env node
/**
 * Read-only session feedback miner.
 *
 * Scans session JSONL transcripts for repeated owner corrections and writes
 * proposed evidence clusters to a chosen JSONL output path. Without --out, or
 * with --dry-run, it writes nothing and prints a JSON summary.
 */
import { existsSync, globSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { mineOwnerFeedback } from "./lib/owner-feedback-miner.mjs";

function usage() {
  return (
    "usage: node packages/core/scripts/mine-owner-feedback.mjs " +
    "[--sessions <dir-or-glob>] [--session <file> ...] [--out <proposals.jsonl>] [--dry-run]"
  );
}

export function parseArgs(argv) {
  const args = { sessions: undefined, sessionFiles: [], out: undefined, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--sessions") args.sessions = argv[++i];
    else if (arg.startsWith("--sessions=")) args.sessions = arg.slice("--sessions=".length);
    else if (arg === "--session") args.sessionFiles.push(argv[++i]);
    else if (arg.startsWith("--session=")) args.sessionFiles.push(arg.slice("--session=".length));
    else if (arg === "--out") args.out = argv[++i];
    else if (arg.startsWith("--out=")) args.out = arg.slice("--out=".length);
    else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--help" || arg === "-h") return { help: true };
    else throw new Error(`unknown argument ${JSON.stringify(arg)}`);
  }
  if (args.sessionFiles.some((value) => !value)) throw new Error("--session requires a file path");
  if (args.out !== undefined && !args.out) throw new Error("--out requires a path");
  if (args.sessions !== undefined && !args.sessions) throw new Error("--sessions requires a path");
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

export function runCli(argv = process.argv.slice(2), io = process.stdout) {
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
  const sessions = files.map((sessionFile) => ({
    sessionFile,
    entries: readSessionEntries(sessionFile),
  }));
  const result = mineOwnerFeedback(sessions);
  const dryRun = args.dryRun || !args.out;
  let outWritten = false;
  if (!dryRun && args.out) {
    const outPath = resolve(args.out);
    mkdirSync(dirname(outPath), { recursive: true });
    const body = result.proposals.map((proposal) => JSON.stringify(proposal)).join("\n");
    writeFileSync(outPath, body.length > 0 ? `${body}\n` : "", "utf8");
    outWritten = true;
  }
  io.write(
    `${JSON.stringify({
      dryRun,
      sessions: files.length,
      candidates: result.candidates,
      proposals: result.proposals.length,
      observations: result.observations,
      outWritten,
      outPath: outWritten ? resolve(args.out) : null,
    })}\n`,
  );
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  process.exitCode = runCli();
}
