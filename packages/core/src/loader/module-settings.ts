/**
 * Module-settings store - the two `braid.modules` sources and braid's own
 * module-overrides store that the toggle commands write.
 *
 * Owns the settings paths, the unreadable-file warning, the merge-on-write
 * store, and the stale temp sweep. loader.ts reads and writes through here.
 */

import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createLogger } from "../lib/core/logger.js";
import { getModuleOverridesFilePath } from "../lib/config/braid-paths.js";

const log = createLogger("modules");

// ──── Settings sources ──────────────────────────────────────────────────────

/** Pi's global settings file. Built from homedir() at module load, so a
 *  relocated agent directory (PI_CODING_AGENT_DIR) is not honored on this
 *  read path. */
export const GLOBAL_SETTINGS = join(homedir(), ".pi", "agent", "settings.json");

/** Braid's own `braid.modules` store for the process cwd ("" when the cwd is
 *  unavailable). Durable write state under braidDir(), so BRAID_HOME pinning
 *  moves it; the user's project is never written. */
export function getModuleStorePath(): string {
  try {
    return getModuleOverridesFilePath(process.cwd());
  } catch {
    return "";
  }
}

export const BRAID_KEY = "braid";

export interface BraidSettings {
  modules?: Record<string, boolean>;
  /** The source that decided `modules` (see readBraidSettings). */
  source?: "settings-json" | "store";
}

// ──── Pi settings.json persistence ───────────────────────────────────────────

export function readSettingsFile(path: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch (e) {
    // Missing file = fresh install, silent. Anything else (truncated write,
    // trailing comma, EACCES) silently reverts every braid setting unless it
    // is surfaced.
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") warnUnreadableSettings(path, e);
    return {};
  }
}

/** Warned once per process about an unreadable settings file. */
let _warnedUnreadableSettings = false;

function warnUnreadableSettings(path: string, e: unknown): void {
  if (_warnedUnreadableSettings) return;
  _warnedUnreadableSettings = true;
  log.warn(
    `Cannot read settings file at ${path} - braid settings in it are ignored ` +
      "until the file is fixed.",
    { error: (e as Error).message },
  );
}

/**
 * Read `braid.modules` from every source that may carry it. Sources apply in
 * order, later wins per key:
 *   1. pi's agent-directory settings file (user-owned, always trusted)
 *   2. braid's module-overrides store - what the toggle commands persist
 *
 * The returned `source` names the LAST source that contributed a key, which is
 * the layer whose values survived the merge; it feeds the user-facing
 * `config:` line, so a store-decided state is not reported as a settings-file
 * decision.
 */
export function readBraidSettings(): BraidSettings {
  const global_ = readSettingsFile(GLOBAL_SETTINGS);
  const storePath = getModuleStorePath();
  const store_ = storePath ? readSettingsFile(storePath) : {};

  const merged: Record<string, boolean> = {};
  let source: BraidSettings["source"];
  for (const [label, doc] of [
    ["settings-json", global_],
    ["store", store_],
  ] as const) {
    const modules = (doc[BRAID_KEY] as BraidSettings)?.modules ?? {};
    const entries = Object.entries(modules);
    if (entries.length === 0) continue;
    for (const [k, v] of entries) merged[k] = v;
    source = label;
  }

  return Object.keys(merged).length > 0 ? { modules: merged, source } : { modules: undefined };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Merge `modules` into braid's module-overrides store, destroying nothing:
 * only the `braid.modules` keys being written change; sibling keys in the
 * store and untouched module entries survive. Installed as a same-directory
 * temp file plus rename, so a reader never observes a torn file.
 *
 * An unreadable existing store is never overwritten - content we could not
 * read must not be replaced from a partial view; the write aborts with the
 * once-per-process unreadable-settings warning instead.
 */
function writeBraidSettings(modules: Record<string, boolean>): void {
  const storePath = getModuleStorePath();
  if (!storePath) {
    log.warn("Cannot determine the module-overrides store path");
    return;
  }
  let all: Record<string, unknown>;
  try {
    all = JSON.parse(readFileSync(storePath, "utf-8")) as Record<string, unknown>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
      all = {};
    } else {
      warnUnreadableSettings(storePath, e);
      return;
    }
  }
  const existingBraid = isPlainObject(all[BRAID_KEY]) ? all[BRAID_KEY] : {};
  const existingModules = isPlainObject(existingBraid.modules) ? existingBraid.modules : {};
  all[BRAID_KEY] = { ...existingBraid, modules: { ...existingModules, ...modules } };
  const tmp = `${storePath}.tmp.${process.pid}`;
  try {
    mkdirSync(dirname(storePath), { recursive: true });
    sweepStaleStoreTemps(storePath);
    writeFileSync(tmp, JSON.stringify(all, null, 2), "utf-8");
    renameSync(tmp, storePath);
  } catch (e) {
    // This write's own temp must not outlive it: a failed rename would leave
    // a file nothing collects until the age-gated sweep runs.
    try {
      unlinkSync(tmp);
    } catch {
      /* never created, or already gone */
    }
    log.warn(`Failed to write braid module overrides: ${(e as Error).message}`);
  }
}

/** Age after which a `<store>.tmp.<pid>` left by a crashed write is garbage. */
const STALE_TEMP_MS = 24 * 60 * 60 * 1000;

/**
 * Collect the temp files crashed earlier writes left behind: the rename never
 * ran, so the temp is complete and unowned, and nothing else ever removes it.
 * Only temps older than a day go - a live writer's temp must survive a
 * concurrent sweep, and every write here is a synchronous write-plus-rename.
 */
function sweepStaleStoreTemps(storePath: string): void {
  const dir = dirname(storePath);
  const prefix = `${basename(storePath)}.tmp.`;
  const cutoff = Date.now() - STALE_TEMP_MS;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(prefix)) continue;
    const candidate = join(dir, entry.name);
    try {
      if (statSync(candidate).mtimeMs < cutoff) unlinkSync(candidate);
    } catch {
      /* gone, or a concurrent writer owns it: leave it alone */
    }
  }
}

export function saveModuleOverridesToFile(overrides: Map<string, boolean>): void {
  const modules: Record<string, boolean> = {};
  for (const [name, val] of overrides) {
    modules[name] = val;
  }
  writeBraidSettings(modules);
}
