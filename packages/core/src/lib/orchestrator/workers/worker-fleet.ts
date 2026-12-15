/**
 * Fleet listing: every project registry read together and grouped by registry,
 * with duplicate worker ids kept in `all` and resolved in `rows`.
 */

import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { getWorkersFilePath, projectsDir } from "../../config/braid-paths.js";
import { loadRegistryFile } from "./worker-store.js";
import type { WorkerEntry, WorkerRegistry } from "./worker-types.js";
import { WORKER_REGISTRY_VERSION } from "./worker-vocabulary.js";

/** One project registry, as the fleet read found it. */
export interface FleetRegistryGroup {
  /** The project the group is labelled with: the cwd its rows record, else its key. */
  project: string;
  /** The registry directory under the braid projects root (the registry's identity). */
  key: string;
  /** True for the caller's own project. */
  ownProject: boolean;
  registry: WorkerRegistry;
}

/** One row of the fleet: the entry and the project registry holding it. */
export interface FleetWorkerRow {
  /** The project label the row prints under. */
  project: string;
  /** The registry directory holding the row. */
  key: string;
  ownProject: boolean;
  entry: WorkerEntry;
}

export interface FleetRegistry {
  /** The caller's own registry key, which is read first. */
  ownKey: string;
  /** Every registry that holds at least one row, the caller's own first. */
  groups: FleetRegistryGroup[];
  /** Every row in every group, duplicates included: the population as it stands. */
  all: FleetWorkerRow[];
  /** Rows to print: one per worker id, the caller's own row winning a duplicate. */
  rows: FleetWorkerRow[];
  /** Printed rows as a single registry, for callers that summarize them. */
  registry: WorkerRegistry;
  /** Ids held by more than one registry, with every registry that holds one. */
  collisions: Array<{ workerId: string; projects: string[] }>;
}

/** The label a group prints: the cwd its rows record, else its registry key. */
function projectLabel(registry: WorkerRegistry, fallback: string): string {
  for (const entry of Object.values(registry.workers)) {
    if (typeof entry.cwd === "string" && entry.cwd.length > 0) return entry.cwd;
  }
  return fallback;
}

/**
 * Read every project registry the way `locateWorker` finds one, so a listing
 * can show the workers the caller's own registry does not hold. The caller's
 * registry is read first and wins a duplicate id: an id-addressed action
 * resolves that row first, so the listing prints the row the action would act
 * on. A duplicate is not dropped silently, though: it comes back in
 * `collisions`, and it stays in `all` so a reader can still find the row a
 * collision hid.
 *
 * Read-only. No registry is created, repaired or written, and a machine with no
 * projects root reads as the caller's own registry alone. Groups are ordered by
 * registry directory name so two runs print the same listing.
 */
export function readFleetWorkers(cwd?: string): FleetRegistry {
  const ownKey = cwd ?? process.cwd();
  const ownFile = getWorkersFilePath(ownKey);
  const roots: Array<{ key: string; registry: WorkerRegistry; ownProject: boolean }> = [
    { key: basename(dirname(ownFile)), registry: loadRegistryFile(ownFile), ownProject: true },
  ];

  let names: string[] = [];
  try {
    names = readdirSync(projectsDir(), { withFileTypes: true })
      .filter((dirent) => dirent.isDirectory())
      .map((dirent) => dirent.name)
      .sort();
  } catch {
    /* no projects root yet: the caller's own registry is the whole fleet */
  }
  for (const name of names) {
    const file = join(projectsDir(), name, "workers.json");
    if (file === ownFile || !existsSync(file)) continue;
    roots.push({ key: name, registry: loadRegistryFile(file), ownProject: false });
  }

  const groups: FleetRegistryGroup[] = [];
  const all: FleetWorkerRow[] = [];
  const rows: FleetWorkerRow[] = [];
  const heldBy = new Map<string, string[]>();
  const registry: WorkerRegistry = { version: WORKER_REGISTRY_VERSION, workers: {} };
  for (const root of roots) {
    const project = projectLabel(root.registry, root.key);
    const entries = Object.values(root.registry.workers);
    if (entries.length === 0) continue;
    groups.push({ project, key: root.key, ownProject: root.ownProject, registry: root.registry });
    for (const entry of entries) {
      const row: FleetWorkerRow = { project, key: root.key, ownProject: root.ownProject, entry };
      all.push(row);
      const projects = heldBy.get(entry.workerId);
      if (projects) {
        projects.push(project);
        continue;
      }
      heldBy.set(entry.workerId, [project]);
      rows.push(row);
      registry.workers[entry.workerId] = entry;
    }
  }

  return {
    ownKey,
    groups,
    all,
    rows,
    registry,
    collisions: [...heldBy]
      .filter(([, projects]) => projects.length > 1)
      .map(([workerId, projects]) => ({ workerId, projects })),
  };
}
