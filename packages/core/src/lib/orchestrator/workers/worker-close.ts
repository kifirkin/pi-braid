/**
 * Close path: the shape check close-time gate evidence must pass, and
 * closeWorker itself with closer attribution, gate reads, lock release and the
 * terminal row stamp.
 */

import { getCloseGateWellFormedness } from "../../config/braid-settings.js";
import { releaseLock } from "../locks.js";
import { resolveCloserKind } from "./worker-close-provenance.js";
import {
  findGateRowViolation,
  logCloseGateRefusal,
  parseGateRowExpectation,
} from "./worker-gate-rows.js";
import {
  productionWriteRefusalDetail,
  readProductionWriteClass,
  readProductionWrites,
} from "./worker-production-writes.js";
import {
  loadRegistryFile,
  locateWorker,
  withRegistryLock,
  writeRegistryAtUnlocked,
} from "./worker-store.js";
import { GATE_ROW_EXPECTATIONS } from "./worker-types.js";
import type {
  GateRowExpectation,
  WorkerCloseCaller,
  WorkerEntry,
  WorkerOutcome,
} from "./worker-types.js";
import { parseWorkerOutcome } from "./worker-vocabulary.js";

/**
 * Refuse close-time gate evidence that cannot describe a real run: a
 * completed close with nothing recorded, a non-array value, or an entry whose
 * `cmd` is not a non-empty string or whose `exit` is not a number. Throws on
 * the first violation, before the caller writes anything.
 */
function assertGateEvidence(
  workerId: string,
  outcome: WorkerOutcome,
  gates:
    | Array<{ cmd: string; exit: number; stamp?: string; expect?: GateRowExpectation }>
    | undefined,
): void {
  if (gates !== undefined && !Array.isArray(gates)) {
    throw new Error(
      `closeWorker: gates must be an array of { cmd, exit } entries (worker ${workerId})`,
    );
  }
  if (outcome === "completed" && (!gates || gates.length === 0)) {
    throw new Error(
      `closeWorker: a completed close requires non-empty gate evidence (worker ${workerId})`,
    );
  }
  if (!gates) return;
  for (let i = 0; i < gates.length; i++) {
    const gate: unknown = gates[i];
    if (!gate || typeof gate !== "object" || Array.isArray(gate)) {
      throw new Error(
        `closeWorker: gates[${i}] must be an object carrying cmd and exit (worker ${workerId})`,
      );
    }
    const {
      cmd,
      exit,
      stamp,
      expect: expected,
    } = gate as {
      cmd?: unknown;
      exit?: unknown;
      stamp?: unknown;
      expect?: unknown;
    };
    if (typeof cmd !== "string" || cmd.trim() === "") {
      throw new Error(
        `closeWorker: gates[${i}].cmd must be a non-empty string (worker ${workerId})`,
      );
    }
    if (typeof exit !== "number" || !Number.isFinite(exit)) {
      throw new Error(`closeWorker: gates[${i}].exit must be a number (worker ${workerId})`);
    }
    // Only the field's type is decided here: whether a stamp is the contract's
    // shape, or is missing from a gate that scanned a population, is the
    // readers' business (the result validator warns; the merge path compares).
    // A non-string stamp cannot be read by either, so it is a shape refusal.
    if (stamp !== undefined && typeof stamp !== "string") {
      throw new Error(`closeWorker: gates[${i}].stamp must be a string (worker ${workerId})`);
    }
    // The expectation is read by the (d) predicate and printed by the close
    // report. A value neither reader can classify is a shape refusal, for the
    // same reason an unreadable stamp is: it would silently fall back to
    // `pass` and record a falsifier as a gate that failed.
    if (expected !== undefined && parseGateRowExpectation(expected) === null) {
      throw new Error(
        `closeWorker: gates[${i}].expect must be "${GATE_ROW_EXPECTATIONS.join('" or "')}" ` +
          `(worker ${workerId})`,
      );
    }
  }
}

/**
 * Close an entry with a terminal outcome and optional gate evidence.
 * Already-closed entries are left untouched (first close wins); the checks
 * below run only on a close that would actually stamp the row, so a retried
 * close stays a silent no-op and an unknown worker still returns null.
 *
 * A completed close carries evidence: the reporter contract requires a
 * non-empty `gate_evidence` block, and a probe measured this path storing a
 * bare `completed` with no gates at all. That contradiction is refused now,
 * and each provided gate is shape-checked (non-empty `cmd`, numeric `exit`,
 * string `stamp` when present) before any write — a violation leaves the row
 * and the lock table untouched. A valid `stamp` is stored verbatim, so the
 * merge path can read the recorded population off the row.
 *
 * Every provided row is then read for well-formedness: its `cmd` must parse
 * under `sh -n`, resolve its first token, and name the command alone, and a
 * completed close's exits must be 0. The mode is settings-driven
 * (`braid.orchestrator.closeGateWellFormedness`): "shadow" (default) records
 * a refusal line and proceeds, "enforce" refuses before any write or lock
 * release, "off" skips the read. No gate is re-run; replay stays the
 * sampler's sampled job.
 *
 * Every row is also read against the seat's production-write class: a row the
 * class marks as a write is refused unless the close records every named
 * preflight piece (identity, registry, dry-run) somewhere in its rows. The
 * class lives in the seat's data file; when it is absent the class is empty and
 * nothing is refused.
 *
 * Releases the worker's file locks: close is terminal, and a lock that
 * survives it blocks the next spawn on the same files. The release runs with
 * the entry's own project key so the lock table read is the same one
 * `acquireLock` wrote; `release-locks` stays the explicit override.
 *
 * A close also records who performed it. The caller's handler resolves the
 * evidence (the caller's session against the row's `workerSession`, the
 * launch-time role marker) and this function classifies it, refuses a caller
 * that resolves as the row's worker, and stamps `closedBy` on the accepted
 * close. A caller that supplies no identity at all is recorded `unknown`: that
 * is what a direct library call is, and the tool always supplies one.
 */
export function closeWorker(
  workerId: string,
  outcome: WorkerOutcome,
  gates?: Array<{ cmd: string; exit: number; stamp?: string; expect?: GateRowExpectation }>,
  cwd?: string,
  caller?: WorkerCloseCaller,
): WorkerEntry | null {
  const parsed = parseWorkerOutcome(outcome);
  const located = locateWorker(workerId, cwd);
  if (!located) return null;
  return withRegistryLock(located.file, () => {
    const registry = loadRegistryFile(located.file);
    const entry = registry.workers[workerId];
    if (!entry) return null;
    if (entry.closedAt) return entry;

    const closer = caller ?? { session: null, workerRole: false };
    // An unattributed close is refused before anything else: the row is the
    // artifact a later reader trusts, and a terminal row with no closer is the
    // state this rule exists to end.
    if (closer.unattributed && !closer.session && !closer.workerRole) {
      throw new Error(
        `closeWorker: the close of worker ${workerId} is unattributed. The caller's session context ` +
          "carries a session manager but no session identity and no role marker, so the row would " +
          "record a terminal outcome no session can be asked about. Run the close from the seat's session.",
      );
    }
    const kind = resolveCloserKind(entry, closer);
    if (kind === "worker" && !closer.forced) {
      throw new Error(
        `closeWorker: worker ${workerId} may not close its own row - ${
          closer.workerRole
            ? "the caller runs with the worker role marker"
            : `the caller session is the row's worker session (${closer.session})`
        }. A worker signals completion by ending its turn with a result block; the seat checks the ` +
          "result, re-runs the gates and closes the row with orchestrate action=close-worker.",
      );
    }

    assertGateEvidence(workerId, parsed, gates);

    const wellFormedness = getCloseGateWellFormedness();
    if (wellFormedness.mode !== "off" && gates && gates.length > 0) {
      for (let i = 0; i < gates.length; i++) {
        // The row's own directory, not the seat's: a worker's `./binary` is valid
        // in the worktree it ran in, and resolving it anywhere else refuses a
        // command that ran exactly as written.
        const violation = findGateRowViolation(gates[i].cmd, gates[i].exit, parsed, {
          expect: gates[i].expect,
          cwd: entry.cwd,
        });
        if (!violation) continue;
        logCloseGateRefusal({
          at: new Date().toISOString(),
          workerId,
          row: i,
          predicate: violation.predicate,
          cmd: gates[i].cmd,
          mode: wellFormedness.mode,
          outcome: parsed,
          detail: violation.detail,
        });
        if (wellFormedness.mode === "enforce") {
          throw new Error(
            `closeWorker: gates[${i}] fails predicate (${violation.predicate}): ${violation.detail}; ` +
              `cmd: ${gates[i].cmd} (worker ${workerId}, outcome ${parsed})`,
          );
        }
      }
    }

    // A recorded production write must carry its preflight evidence. The class
    // table is the seat's data, and an absent one reads as empty (fail-open), so
    // this refuses only what the seat has declared a write without its pieces.
    const productionRefusal = productionWriteRefusalDetail(
      readProductionWrites(gates, readProductionWriteClass()),
    );
    if (productionRefusal) {
      throw new Error(`closeWorker: ${productionRefusal} (worker ${workerId}, outcome ${parsed})`);
    }

    releaseLock(workerId, located.key);

    const nowIso = new Date().toISOString();
    entry.status = parsed;
    entry.closedAt = nowIso;
    entry.closedBy = {
      kind,
      session: closer.session,
      at: nowIso,
      ...(kind === "worker" && closer.forced ? { forced: true as const } : {}),
    };
    entry.lastSeenAt = nowIso;
    if (parsed === "completed" && !entry.resultAt) entry.resultAt = nowIso;
    if (gates && gates.length > 0) {
      for (const gate of gates) {
        entry.gates.push({
          cmd: gate.cmd,
          exit: gate.exit,
          at: nowIso,
          ...(gate.stamp === undefined ? {} : { stamp: gate.stamp }),
          ...(gate.expect === undefined ? {} : { expect: gate.expect }),
        });
      }
    }

    writeRegistryAtUnlocked(registry, located.file);
    return entry;
  });
}
