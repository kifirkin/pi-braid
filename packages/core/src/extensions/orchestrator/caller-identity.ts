/**
 * Orchestrator extension — caller identity for close and check: the
 * launch-time role marker, the session a close is attributed to, and the
 * sessions root read for a row that predates the closer stamp.
 */

import { basename, dirname } from "node:path";

/** The launch-time role marker the orchestrator exports into a worker's pane. */
export const ENV_SESSION_ROLE = "BRAID_SESSION_ROLE";

/**
 * What the calling process can say about itself. The session file is the
 * identity a row can be compared against; the role marker is the one
 * launch-time fact a seat does not carry. A context whose session manager
 * exists but cannot name its session is `unattributed`: a close from it would
 * record a terminal outcome no session can be asked about.
 */
export function readCallerIdentity(ctx: unknown): {
  session: string | null;
  workerRole: boolean;
  unattributed: boolean;
} {
  // A call that carries no context is a library call: its closer cannot be
  // attributed to a session, so it is recorded unknown even when this process
  // carries the worker marker. The tool always passes a context.
  if (!ctx || typeof ctx !== "object") {
    return { session: null, workerRole: false, unattributed: false };
  }
  const workerRole = process.env[ENV_SESSION_ROLE]?.trim().toLowerCase() === "worker";
  let manager: unknown;
  try {
    manager = (ctx as { sessionManager?: unknown }).sessionManager;
  } catch {
    return { session: null, workerRole, unattributed: false };
  }
  if (!manager || typeof manager !== "object") {
    return { session: null, workerRole, unattributed: false };
  }
  try {
    const sm = manager as { getSessionFile?(): unknown; getSessionId?(): unknown };
    const file = sm.getSessionFile?.() ?? sm.getSessionId?.();
    if (typeof file === "string" && file.length > 0) {
      return { session: file, workerRole, unattributed: false };
    }
    return { session: null, workerRole, unattributed: true };
  } catch {
    // A stale context getter throws; that is a missing identity, not an
    // identity that was refused, so the close is recorded unknown.
    return { session: null, workerRole, unattributed: false };
  }
}

/**
 * The sessions root this session belongs to, or undefined when the context
 * cannot name one. Only a closed row that predates the closer stamp reads it.
 */
export function callerSessionsRoot(ctx: unknown): string | undefined {
  if (!ctx || typeof ctx !== "object") return undefined;
  try {
    const dir = (
      ctx as { sessionManager?: { getSessionDir?(): unknown } }
    ).sessionManager?.getSessionDir?.();
    if (typeof dir !== "string" || dir.length === 0) return undefined;
    return /^--.*--$/.test(basename(dir)) ? dirname(dir) : dir;
  } catch {
    return undefined;
  }
}
