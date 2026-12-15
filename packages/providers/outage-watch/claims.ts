/**
 * Machine-global notify floor: the claim file that lets a fleet sharing one
 * host emit one owner message per route transition.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

// Machine-global notify floor

interface ClaimFile {
  [providerId: string]: { status: string; at: number; pid: number };
}

function readClaims(path: string): ClaimFile {
  try {
    if (!existsSync(path)) return {};
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return {};
    return parsed as ClaimFile;
  } catch {
    return {};
  }
}

function writeClaims(path: string, claims: ClaimFile, now: number): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}-${now}`;
    writeFileSync(tmp, JSON.stringify(claims), "utf-8");
    renameSync(tmp, path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Claim the right to send one transition for a route. Returns false when a
 * record for the same route+status is younger than the floor (some process
 * on this host already told the owner). The write is a same-directory
 * temp+rename; a failed write still returns true (an owner alert outranks a
 * dedupe record that cannot be written).
 */
export function claimNotify(
  path: string,
  providerId: string,
  status: "down" | "up" | "stall",
  at: number,
  floorMs: number,
): boolean {
  const claims = readClaims(path);
  const prev = claims[providerId];
  if (prev && prev.status === status && at - prev.at < floorMs) return false;
  claims[providerId] = { status, at, pid: process.pid };
  writeClaims(path, claims, at);
  return true;
}

/** Release a claim this process just made (a failed send must not silence peers). */
export function releaseNotifyClaim(
  path: string,
  providerId: string,
  at: number,
): void {
  const claims = readClaims(path);
  const prev = claims[providerId];
  if (!prev || prev.at !== at) return;
  delete claims[providerId];
  writeClaims(path, claims, at);
}
