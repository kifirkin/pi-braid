/**
 * Worker registry for multi-agent orchestration.
 *
 * Admission, lifecycle, and result-location records for agent workers.
 * The parent registers a worker before spawning it, updates the handle as
 * pane/session facts arrive, and closes the entry with an outcome and gate
 * evidence. `checkWorker` computes a verdict from evidence (output file,
 * session growth, branch commits, result schema) — never from the worker's
 * own claim alone.
 *
 * Each row also carries its queue rank and the worker ids it waits for, so the
 * order workers may run in is read from the registry: `orderWorkerRows`
 * prints it, and a verdict says `blocked` while a dependency has not been
 * delivered. Both facts are the registry's own; no caller has to remember
 * which piece of work lands first.
 *
 * Registry file location: ~/.pi/agent/braid/projects/<sanitized-cwd>/workers.json
 * (per-CWD, beside locks.json, shared across all agents on the same project).
 *
 * A terminal completion is also judged for effect evidence — a deliverable
 * written during the run, a branch advance or recorded merge, or a gate that
 * exited 0. A completed close with none of the three is flagged, not refused:
 * the flag travels on the close result and the check verdict.
 *
 * Writes are atomic (temp file + rename) with mode 0600. Reads tolerate a
 * missing or corrupt file by returning an empty registry, like locks.ts.
 */

export * from "./workers/index.js";
