/**
 * Worker registry storage: per-project registry files read and written
 * atomically, legacy-key merge on read, and worker row lookup across the
 * project registries.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  getWorkersFilePath,
  lexicalProjectKeyForCwd,
  projectKeyForCwd,
  projectStoreFile,
  projectsDir,
  resolveProjectKey,
} from "../../config/braid-paths.js";
import { createLogger } from "../../core/logger.js";
import { withOwnerLockSync } from "../../utils/owner-lock.js";
import type {
  WorkerCheckpoint,
  WorkerClosedBy,
  WorkerEntry,
  WorkerRegistry,
} from "./worker-types.js";
import { normalizeDependsOn, WORKER_REGISTRY_VERSION } from "./worker-vocabulary.js";

const log = createLogger("orchestrator:workers");

const REGISTRY_MUTEX_TIMEOUT_MS = 10_000;
const REGISTRY_MUTEX_STALE_MS = 10_000;

// ── Registry mutation lock ─────────────────────────────────────────────────

/** Sidecar mutex guarding read-modify-write cycles on one registry file. */
export function registryMutexPath(file: string): string {
  return `${file}.mutex`;
}

/** Run `fn` under the cross-process mutation lock for one registry file. */
export function withRegistryLock<T>(file: string, fn: () => T): T {
  return withOwnerLockSync(registryMutexPath(file), fn, {
    timeoutMs: REGISTRY_MUTEX_TIMEOUT_MS,
    staleMs: REGISTRY_MUTEX_STALE_MS,
    label: "registry mutation",
  });
}

/** Lock several registry files in path order so nested holders cannot deadlock. */
export function withRegistryLocks<T>(files: readonly string[], fn: () => T): T {
  const unique = [...new Set(files)].sort();
  const run = (index: number): T => {
    if (index >= unique.length) return fn();
    return withRegistryLock(unique[index], () => run(index + 1));
  };
  return run(0);
}

// ── Registry I/O ───────────────────────────────────────────────────────────

function emptyRegistry(): WorkerRegistry {
  return { version: WORKER_REGISTRY_VERSION, workers: {} };
}

/**
 * Fill in what a row written before these fields existed lacks. The read path
 * writes nothing back: an entry with no request id or checkpoint reports null
 * for both and keeps every other fact it has, so reading a legacy registry
 * migrates nothing.
 */
function normalizeEntry(raw: WorkerEntry): WorkerEntry {
  const requestId =
    typeof raw.requestId === "string" && raw.requestId.length > 0 ? raw.requestId : null;
  return {
    ...raw,
    requestId,
    checkpoint: isCheckpoint(raw.checkpoint) ? raw.checkpoint : null,
    closedBy: normalizeClosedBy(raw.closedBy),
    admissionRefusals: Array.isArray(raw.admissionRefusals) ? raw.admissionRefusals : [],
    // A row admitted before the queue facts existed is unranked and waits for
    // nothing, which is exactly what the absent fields mean.
    priority:
      typeof raw.priority === "number" && Number.isFinite(raw.priority) ? raw.priority : null,
    dependsOn: normalizeDependsOn(raw.dependsOn),
  };
}

/** Validate a recorded closer; a row written before the field existed has null. */
function normalizeClosedBy(raw: unknown): WorkerClosedBy | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as { kind?: unknown; session?: unknown; at?: unknown; forced?: unknown };
  if (value.kind !== "seat" && value.kind !== "worker" && value.kind !== "unknown") return null;
  if (typeof value.at !== "string") return null;
  return {
    kind: value.kind,
    session: typeof value.session === "string" ? value.session : null,
    at: value.at,
    ...(value.forced === true ? { forced: true as const } : {}),
  };
}

function isCheckpoint(raw: unknown): raw is WorkerCheckpoint {
  if (!raw || typeof raw !== "object") return false;
  const value = raw as { phase?: unknown; step?: unknown; at?: unknown };
  return (
    typeof value.phase === "string" &&
    value.phase.length > 0 &&
    typeof value.step === "string" &&
    value.step.length > 0 &&
    typeof value.at === "string"
  );
}

export function loadRegistryFile(file: string): WorkerRegistry {
  try {
    if (!existsSync(file)) return emptyRegistry();
    const raw = readFileSync(file, "utf-8").trim();
    if (!raw) return emptyRegistry();
    const parsed = JSON.parse(raw) as WorkerRegistry;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !parsed.workers ||
      typeof parsed.workers !== "object"
    ) {
      return emptyRegistry();
    }
    const workers: Record<string, WorkerEntry> = {};
    for (const [id, entry] of Object.entries(parsed.workers)) {
      if (entry && typeof entry === "object") workers[id] = normalizeEntry(entry);
    }
    return {
      version: typeof parsed.version === "number" ? parsed.version : WORKER_REGISTRY_VERSION,
      workers,
    };
  } catch {
    return emptyRegistry();
  }
}

/** Warned once per process about a registry key that could not be canonicalized. */
let _warnedUnresolvedRegistryKey = false;

/**
 * The path a registry key is resolved from: the real path when it resolves,
 * else the lexical one, stated once. A key written under the lexical spelling
 * is a second store for one directory, so the fallback is never silent.
 */
function registryCwd(cwd: string): string {
  const resolved = resolveProjectKey(cwd);
  if (!resolved.canonical && !_warnedUnresolvedRegistryKey) {
    _warnedUnresolvedRegistryKey = true;
    log.warn(
      `worker registry key: ${resolved.cwd} does not resolve on disk; keying on its lexical ` +
        "path, which the directory's real path will not share once it exists",
    );
  }
  return resolved.cwd;
}

/** One registry file a project read touched, with the rows it holds. */
export interface ProjectRegistryFile {
  file: string;
  registry: WorkerRegistry;
  /** True for the canonical key's file; false for a legacy spelling. */
  canonical: boolean;
}

/**
 * Every registry file one project may hold rows in, canonical key first.
 *
 * A row written while the directory was not on disk sits under the lexical
 * spelling, while the same directory now resolves to another key. Reads see
 * both files; writes go back to the file a row was read from, so an old row
 * keeps its key and is never copied into a second file.
 */
export function projectRegistryFiles(cwd: string): ProjectRegistryFile[] {
  const canonicalFile = getWorkersFilePath(registryCwd(cwd));
  const files: ProjectRegistryFile[] = [
    { file: canonicalFile, registry: loadRegistryFile(canonicalFile), canonical: true },
  ];
  const legacyFile = projectStoreFile(lexicalProjectKeyForCwd(cwd), "workers.json");
  if (legacyFile !== canonicalFile) {
    files.push({ file: legacyFile, registry: loadRegistryFile(legacyFile), canonical: false });
  }
  return files;
}

/** Every file's rows in one registry, the canonical spelling winning a duplicated id. */
export function mergedRegistry(files: ProjectRegistryFile[]): WorkerRegistry {
  const workers: Record<string, WorkerEntry> = {};
  // Legacy files are assigned first so the canonical file overwrites them.
  for (let i = files.length - 1; i >= 0; i--) Object.assign(workers, files[i].registry.workers);
  return { version: WORKER_REGISTRY_VERSION, workers };
}

/** Read the registry for a project cwd (defaults to process.cwd()). */
export function readWorkers(cwd?: string): WorkerRegistry {
  if (cwd === undefined) return loadRegistryFile(getWorkersFilePath());
  return mergedRegistry(projectRegistryFiles(cwd));
}

/**
 * Persist a registry file atomically: temp file in the same directory, then
 * rename. Writes fail loudly (unlike lock writes) — a registry that
 * silently drops admissions is worse than a visible error. Callers that
 * already hold the mutation lock use this unlocked form inside one critical
 * section.
 */
export function writeRegistryAtUnlocked(registry: WorkerRegistry, file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmp, JSON.stringify(registry, null, 2), { encoding: "utf-8", mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } finally {
    if (existsSync(tmp)) rmSync(tmp, { force: true });
  }
}

/**
 * Persist a registry file atomically under the registry mutation lock. Direct
 * callers that replace a whole registry take the lock here; read-modify-write
 * paths hold `withRegistryLock` around the read and call the unlocked write.
 */
export function writeRegistryAt(registry: WorkerRegistry, file: string): void {
  withRegistryLock(file, () => writeRegistryAtUnlocked(registry, file));
}

/** Persist the registry for a project cwd (defaults to process.cwd()). */
export function writeWorkers(registry: WorkerRegistry, cwd?: string): void {
  writeRegistryAt(registry, getWorkersFilePath(cwd === undefined ? undefined : registryCwd(cwd)));
}

// ── Worker lookup ──────────────────────────────────────────────────────────

/** A located row: the file holding it, and a cwd for the lock table reads. */
export interface LocatedWorker {
  /** The rows of the one registry file the entry was read from. */
  registry: WorkerRegistry;
  /** That file: every write goes back here, never beside it. */
  file: string;
  /** A cwd whose project key is that file's, so locks resolve to the same store. */
  key: string;
}

/**
 * A cwd that maps to the registry file's own project key, from the candidates
 * a caller has (its own cwd, the row's recorded cwd). Falls back to the caller's
 * own answer when no candidate maps: the lock table is then read at the
 * spelling that answered the lookup, which is the best a caller can do.
 */
function cwdMatching(
  file: string,
  candidates: Array<string | undefined>,
  fallback: string,
): string {
  const key = basename(dirname(file));
  for (const candidate of candidates) {
    if (candidate && projectKeyForCwd(candidate) === key) return candidate;
  }
  return fallback;
}

/**
 * Locate a worker entry. With an explicit cwd the lookup is scoped to that
 * project. Without one, the process cwd is tried first, then every project
 * registry under ~/.pi/agent/braid/projects — the parent often runs in its
 * own workspace while the worker's registry lives under the target repo.
 *
 * An explicit cwd must name an existing directory. A key resolved from a path
 * that is not there is the lexical spelling of a store the directory will not
 * resolve to, so an id-addressed action would read - and close - a different
 * registry while reporting the one it was asked about. It is refused, naming
 * the path.
 *
 * The row is looked for under both spellings of the project key, and the
 * registry returned is the file the row was read from: a close writes the row
 * it found, not a copy under the caller's spelling.
 */
export function locateWorker(workerId: string, cwd?: string): LocatedWorker | null {
  if (cwd !== undefined && !isDirectory(cwd)) {
    throw new Error(
      `worker registry: cwd ${cwd} is not an existing directory; refusing to resolve a ` +
        "registry for it (a key derived from it would name a different store than the directory's)",
    );
  }
  const requested = cwd ?? process.cwd();
  const files = projectRegistryFiles(requested);
  for (const candidate of files) {
    const entry = candidate.registry.workers[workerId];
    if (entry) {
      return {
        registry: candidate.registry,
        file: candidate.file,
        key: cwdMatching(candidate.file, [cwd, entry.cwd], requested),
      };
    }
  }

  // A miss in the caller's own project is not proof the worker is unknown. A
  // project can be named differently by different callers while being one
  // directory, and an id-addressed action (check/update/close) that answered
  // "unknown" for a live row would leave it stranded. Walk every project
  // registry first; the caller's own key still wins when it has the row.
  const projectsRoot = projectsDir();
  try {
    for (const dirent of readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      const file = join(projectsRoot, dirent.name, "workers.json");
      if (files.some((candidate) => candidate.file === file)) continue;
      const other = loadRegistryFile(file);
      const entry = other.workers[workerId];
      if (entry)
        return { registry: other, file, key: cwdMatching(file, [cwd, entry.cwd], entry.cwd) };
    }
  } catch {
    /* no projects dir yet */
  }
  return null;
}

/** True when the path is an existing directory. */
export function isDirectory(path: string | undefined): path is string {
  if (typeof path !== "string" || path === "") return false;
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
