/**
 * Discoverability dedup state: the shown-bundle and shown-signal Sets, the
 * derived per-project disk index, and the branch-durable shown-signal map
 * rebuilt at session_start from `braid_shown_signal` entries. Every value
 * lives on globalThis so it survives /reload and the src/dist split.
 * Re-exported by ./global-state.ts.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { shownSignalsFilePath } from "../config/braid-paths.js";

// The discoverability handler in enforcement runs on every session_start and
// emits a bundled whisper with prior-session hints. On /reload, the extension
// module IS re-evaluated (so module-level `let` in the handler doesn't persist).
// _This_ module is also in the extension import tree, so a module-level `let`
// here would also be lost on reload. We use `globalThis` instead, which is the
// Node.js process global and survives any module re-evaluation.
//
// Key: process-global (not module-global). A fresh `pi` process starts with
// an empty Set (everything is "new"). Within the same process, the Set persists
// across any number of /reload calls.
//
// Two layers:
//   1. Bundle-text dedup: `_GLOBAL_KEY` (`__braid_discoverability_shown`).
//      Old approach. Fragile: dynamic content changes (openPlans
//      count, goal slice) cause the bundle string to vary, missing the Set.has.
//   2. Per-signal dedup: `_GLOBAL_SIGNAL_KEY` (`__braid_shown_signal_types`).
//      Added. Stable across content variations. Each signal TYPE
//      is a semantic key; content changes don't affect dedup.
//
// The SUPPRESSION TRUTH is now the session branch (`_GLOBAL_BRANCH_SIGNAL_KEY`
// below, rebuilt from `braid_shown_signal` entries at session_start). The
// per-project disk file is a derived write-through index, kept for
// cross-session readers and never consulted for dedup - see the branch-durable
// section below for why (a rewound branch must not inherit a project's history).

const _GLOBAL_KEY = "__braid_discoverability_shown";

/**
 * Get the shared discoverability dedup set. Created lazily on first access.
 * The Set is stored in `globalThis` (process-global) so it survives module
 * re-evaluation on /reload.
 */
export function getShownDiscoveryBundles(): Set<string> {
  if (!(globalThis as any)[_GLOBAL_KEY]) {
    (globalThis as any)[_GLOBAL_KEY] = new Set<string>();
  }
  return (globalThis as any)[_GLOBAL_KEY];
}

/** Reset the dedup set. Test helper. */
export function resetShownDiscoveryBundles(): void {
  delete (globalThis as any)[_GLOBAL_KEY];
}

// Bundle-text dedup misses when ANY dynamic content in the bundle changes
// (openPlans count, goal slice, tag list, etc.). Per-signal dedup tracks
// individual signal TYPES (semantic keys), so the same signal type is
// skipped on re-emission even if its content varies.
// Used by register-session-start-discoverability.ts.

const _GLOBAL_SIGNAL_KEY = "__braid_shown_signal_types";

/** Signal type identifiers used by the discoverability handler.
 *  These are the dedup keys — keep them stable across releases. */
export type DiscoverySignalType =
  | "scratchpad_prior"
  | "memory_prior"
  | "sessions_prior"
  | "resume"
  | "tags_prior"
  | "journal_prior"
  | "context_hygiene_tip";

/** Get the shared shown-signal-types set (process-global, survives /reload). */
export function getShownSignals(): Set<DiscoverySignalType> {
  if (!(globalThis as any)[_GLOBAL_SIGNAL_KEY]) {
    (globalThis as any)[_GLOBAL_SIGNAL_KEY] = new Set<DiscoverySignalType>();
  }
  return (globalThis as any)[_GLOBAL_SIGNAL_KEY];
}

/** Reset the shown-signal set. Test helper. */
export function resetShownSignals(): void {
  delete (globalThis as any)[_GLOBAL_SIGNAL_KEY];
}

/** Check if a signal type has been shown in this process. */
export function isSignalShown(t: DiscoverySignalType): boolean {
  return getShownSignals().has(t);
}

/** Mark a signal type as shown in this process. */
export function markSignalShown(t: DiscoverySignalType): void {
  getShownSignals().add(t);
}

// The on-disk file at <braid>/shown-signals.json is a derived index of every
// signal mark this project has ever written. Suppression decisions do NOT
// read it: the ACTIVE BRANCH decides what this session has already shown
// (see the branch-durable section below). The file is kept as a cross-session
// index for readers that ask "has this project ever shown X" - it is written
// through on every mark and can over-report after a rewind by design.
//
// History: this layer was added for session-resume flooding, before the
// branch entries existed. The branch covers resume natively, so the file
// stopped being consulted for dedup; keeping it as an index preserves the
// accumulated project history without letting it override the branch.

const _GLOBAL_PROJECT_SIGNAL_KEY = "__braid_project_shown_signals";

/**
 * Get the per-project shown-signals map from disk.
 * Internal cache keyed by project slug. The on-disk file is a flat JSON
 * object: `{ "<project-slug>": ["signal_type1", ...] }`.
 */
function loadProjectShownSignalsFromDisk(): Record<string, DiscoverySignalType[]> {
  try {
    const file = shownSignalsFilePath();
    if (existsSync(file)) {
      const raw = readFileSync(file, "utf-8");
      return JSON.parse(raw);
    }
  } catch {
    // File corrupt or missing — start fresh
  }
  return {};
}

function persistProjectShownSignalsToDisk(data: Record<string, DiscoverySignalType[]>): void {
  try {
    const file = shownSignalsFilePath();
    const dir = dirname(file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify(data), "utf-8");
  } catch {
    // Non-fatal — persistence is a best-effort optimization
  }
}

/**
 * Get the process-global cache of per-project shown signals (derived index).
 * Lazily loaded from disk on first access.
 * Structure: { "<slug>": Set<signal_type> }
 */
function getProjectShownSignalsCache(): Map<string, Set<DiscoverySignalType>> {
  if (!(globalThis as any)[_GLOBAL_PROJECT_SIGNAL_KEY]) {
    const fromDisk = loadProjectShownSignalsFromDisk();
    const map = new Map<string, Set<DiscoverySignalType>>();
    for (const [slug, types] of Object.entries(fromDisk)) {
      map.set(slug, new Set(types));
    }
    (globalThis as any)[_GLOBAL_PROJECT_SIGNAL_KEY] = map;
  }
  return (globalThis as any)[_GLOBAL_PROJECT_SIGNAL_KEY];
}

// Session-scoped state must follow the active branch: each mark appends a
// durable custom entry (`SHOWN_SIGNAL_ENTRY_TYPE`), and session_start rebuilds
// the shown set from `ctx.sessionManager.getBranch()`. Without this, a signal
// the rewound branch never saw stayed suppressed by the project-level file -
// the file records project history, the branch records this conversation.

/** Custom entry type for durable shown-signal records. Stable across releases. */
export const SHOWN_SIGNAL_ENTRY_TYPE = "braid_shown_signal";

/** Structural appendEntry seam (same shape as compaction-trace's EntryAppender). */
export interface ShownSignalEntryAppender {
  appendEntry<T = unknown>(customType: string, data?: T): void;
}

const _GLOBAL_BRANCH_SIGNAL_KEY = "__braid_branch_shown_signals";

/**
 * Collect shown signals from branch entries into a slug -> types map.
 * Malformed payloads are skipped rather than trusted. Only the ACTIVE branch
 * is passed in (getBranch returns the leaf path), so abandoned-branch entries
 * are never replayed.
 */
export function readShownSignalsFromBranch(
  entries: readonly unknown[],
): Map<string, Set<DiscoverySignalType>> {
  const map = new Map<string, Set<DiscoverySignalType>>();
  for (const raw of entries) {
    const entry = raw as { type?: string; customType?: string; data?: unknown } | null;
    if (entry?.type !== "custom" || entry.customType !== SHOWN_SIGNAL_ENTRY_TYPE) continue;
    const data = entry.data as { slug?: unknown; type?: unknown } | null | undefined;
    if (!data || typeof data !== "object") continue;
    if (typeof data.slug !== "string" || typeof data.type !== "string") continue;
    let set = map.get(data.slug);
    if (!set) {
      set = new Set<DiscoverySignalType>();
      map.set(data.slug, set);
    }
    set.add(data.type as DiscoverySignalType);
  }
  return map;
}

/**
 * Replace the branch-reconstructed shown-signal map. Called at session_start
 * (before the discoverability handler filters its signals); replacement, not
 * merge: the branch is the source of truth.
 */
export function reconstructShownSignalsFromBranch(entries: readonly unknown[]): void {
  (globalThis as any)[_GLOBAL_BRANCH_SIGNAL_KEY] = readShownSignalsFromBranch(entries);
}

function getBranchShownSignals(): Map<string, Set<DiscoverySignalType>> {
  if (!(globalThis as any)[_GLOBAL_BRANCH_SIGNAL_KEY]) {
    (globalThis as any)[_GLOBAL_BRANCH_SIGNAL_KEY] = new Map<string, Set<DiscoverySignalType>>();
  }
  return (globalThis as any)[_GLOBAL_BRANCH_SIGNAL_KEY];
}

/**
 * Check if a signal type has been shown for a project slug ON THE ACTIVE
 * BRANCH. The branch decides: a rewound branch that never saw the signal
 * answers false, so the signal is shown again for that branch.
 */
export function isProjectSignalShown(slug: string, t: DiscoverySignalType): boolean {
  const projectSet = getBranchShownSignals().get(slug);
  return projectSet ? projectSet.has(t) : false;
}

/**
 * Mark a signal type as shown for a project slug: update the branch map (fast
 * path), append the durable entry through the extension API's appendEntry
 * seam, and write through to the derived disk index (cross-session readers;
 * never consulted for suppression). Both side effects are best-effort - the
 * in-memory map already suppresses the current session.
 */
export function markProjectSignalShown(
  slug: string,
  t: DiscoverySignalType,
  appender?: ShownSignalEntryAppender,
): void {
  const map = getBranchShownSignals();
  let projectSet = map.get(slug);
  if (!projectSet) {
    projectSet = new Set<DiscoverySignalType>();
    map.set(slug, projectSet);
  }
  projectSet.add(t);

  if (appender) {
    try {
      appender.appendEntry(SHOWN_SIGNAL_ENTRY_TYPE, {
        slug,
        type: t,
        timestamp: Date.now(),
      });
    } catch {
      // Non-fatal — the in-memory branch map still suppresses this session.
    }
  }

  // Write-through derived index: accumulate into the disk cache and persist.
  const cache = getProjectShownSignalsCache();
  let cacheSet = cache.get(slug);
  if (!cacheSet) {
    cacheSet = new Set<DiscoverySignalType>();
    cache.set(slug, cacheSet);
  }
  cacheSet.add(t);

  const data: Record<string, DiscoverySignalType[]> = {};
  for (const [s, set] of cache) {
    data[s] = Array.from(set);
  }
  persistProjectShownSignalsToDisk(data);
}
