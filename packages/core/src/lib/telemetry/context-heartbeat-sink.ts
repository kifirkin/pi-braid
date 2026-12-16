/**
 * Context Heartbeat sink - scalar-only JSONL append for the heartbeat sink.
 *
 * Sink path resolution goes through braid-paths on every call so BRAID_HOME
 * is honored. Every value is sanitized at the boundary and every failure is
 * non-fatal.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createLogger } from "../core/logger.js";
import { telemetryDir } from "../config/braid-paths.js";

const log = createLogger("context-heartbeat");

/** Sink directory (created on first append; see header note). */
export function heartbeatTelemetryDir(): string {
  return telemetryDir();
}

/** Sink file for the heartbeat JSONL (see header note). */
export function contextHeartbeatFilePath(): string {
  return path.join(heartbeatTelemetryDir(), "context-heartbeat.jsonl");
}

/** Strings above this length inside an entry are truncated — bounded lines. */
export const MAX_STRING_CHARS = 128;

/** Scalar whitelist at the sink boundary: number (finite), short string,
 *  boolean, null. Everything else (objects, arrays, undefined, NaN, long
 *  strings) is DROPPED — never serialized (the OOM signature). */
function sanitizeScalarValue(val: unknown): number | string | boolean | null | undefined {
  if (val === null) return null;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "string") {
    return val.length <= MAX_STRING_CHARS ? val : val.slice(0, MAX_STRING_CHARS);
  }
  if (typeof val === "boolean") return val;
  return undefined;
}

/**
 * Append one JSONL line to the sink. Scalar-only defense at the boundary;
 * directory created on demand; every failure path returns false without
 * throwing (callers must never break the tick/check on telemetry).
 *
 * @param entry flat record; non-scalar values are silently dropped
 * @param file  optional override (tests); defaults to contextHeartbeatFilePath()
 * @returns true when the line was appended
 */
export function appendContextHeartbeatLine(
  entry: Record<string, unknown>,
  file: string = contextHeartbeatFilePath(),
): boolean {
  try {
    const clean: Record<string, number | string | boolean | null> = {};
    for (const key of Object.keys(entry)) {
      const v = sanitizeScalarValue(entry[key]);
      if (v !== undefined) clean[key] = v;
    }
    try {
      fs.appendFileSync(file, `${JSON.stringify(clean)}\n`, "utf-8");
      return true;
    } catch (err) {
      // ENOENT (first write in a fresh install) → create the dir once, retry.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, `${JSON.stringify(clean)}\n`, "utf-8");
        return true;
      }
      throw err;
    }
  } catch (err) {
    log.warn(`[context-heartbeat] sink append failed (non-fatal): ${(err as Error).message}`);
    return false;
  }
}
