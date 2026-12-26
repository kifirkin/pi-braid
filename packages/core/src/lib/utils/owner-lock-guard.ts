/**
 * Short-lived guard directory mutex for owner-lock mutations.
 *
 * Every owner-lock mutation (acquire, stale reclaim, release, heartbeat) runs
 * inside a `<lockPath>.guard` directory created by atomic `mkdir`. A guard hold
 * is a few milliseconds of local syscalls: no network or caller code runs in
 * it. A guard whose holder pid died on this host is evicted immediately; a
 * guard with no readable owner record is evicted only past `GUARD_STALE_MS`,
 * so a guard creator that has just run `mkdir` is never evicted before it can
 * write `owner.json`.
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

const THIS_HOST = hostname();

const GUARD_STALE_MS = 10_000;
export const GUARD_WAIT_MS = 2_000;
const GUARD_POLL_MS = 5;

type GuardInfo = { pid: number; host: string; token: string; startedAtMs: number };
type GuardState =
  | { state: "gone" }
  | { state: "invalid"; ageMs: number; why: string }
  | { state: "held"; record: GuardInfo; ageMs: number };

export interface HeldGuard {
  guard: string;
  token: string;
}

export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code !== "ESRCH";
  }
}

function formatAge(ms: number): string {
  return `${Math.max(0, Math.round(ms))}ms`;
}

function existsDir(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

function guardAge(guardPath: string): number {
  try {
    return Math.max(0, Date.now() - statSync(guardPath).mtimeMs);
  } catch {
    return 0;
  }
}

function readGuard(guardPath: string): GuardState {
  let text: string;
  try {
    text = readFileSync(join(guardPath, "owner.json"), "utf-8");
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ENOENT" && !existsDir(guardPath)) return { state: "gone" };
    return { state: "invalid", ageMs: guardAge(guardPath), why: code ?? "unreadable" };
  }
  let record: Partial<GuardInfo> | null;
  try {
    record = JSON.parse(text) as Partial<GuardInfo>;
  } catch {
    record = null;
  }
  if (!record || typeof record !== "object" || typeof record.pid !== "number") {
    return { state: "invalid", ageMs: guardAge(guardPath), why: "not a guard record" };
  }
  const startedAtMs = Number(record.startedAtMs);
  return {
    state: "held",
    record: {
      pid: record.pid,
      host: typeof record.host === "string" ? record.host : "",
      token: typeof record.token === "string" ? record.token : "",
      startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : 0,
    },
    ageMs: Number.isFinite(startedAtMs)
      ? Math.max(0, Date.now() - startedAtMs)
      : guardAge(guardPath),
  };
}

function guardStaleReason(held: GuardState): string | null {
  if (held.state === "gone") return "guard is gone";
  if (held.state === "invalid") {
    return held.ageMs > GUARD_STALE_MS
      ? `guard record unreadable for ${formatAge(held.ageMs)}`
      : null;
  }
  if (held.record.host === THIS_HOST && !processIsAlive(held.record.pid)) {
    return `guard holder pid ${held.record.pid} is gone`;
  }
  if (held.ageMs > GUARD_STALE_MS) {
    return `guard held for ${formatAge(held.ageMs)} past ${formatAge(GUARD_STALE_MS)} ceiling`;
  }
  return null;
}

/** Move a stale guard aside; put a live one back so its holder never loses exclusion. */
function evictGuard(guardPath: string): boolean {
  const aside = `${guardPath}.evict-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    renameSync(guardPath, aside);
  } catch {
    return true;
  }
  const moved = readGuard(aside);
  if (moved.state === "held" && guardStaleReason(moved) === null) {
    try {
      renameSync(aside, guardPath);
      return false;
    } catch {
      // Another guard took the name in the gap; retry from the top next tick.
    }
  }
  try {
    rmSync(aside, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup; aside names never block future guards.
  }
  return true;
}

function initGuardDir(guardPath: string, token: string): HeldGuard {
  const owner: GuardInfo = {
    pid: process.pid,
    host: THIS_HOST,
    token,
    startedAtMs: Date.now(),
  };
  try {
    writeFileSync(join(guardPath, "owner.json"), JSON.stringify(owner), { mode: 0o600 });
  } catch {
    // Directory age still bounds a guard whose owner file could not be written.
  }
  return { guard: guardPath, token };
}

export function dropGuard(held: HeldGuard): void {
  const current = readGuard(held.guard);
  if (current.state === "held" && current.record.token !== held.token) return;
  try {
    rmSync(held.guard, { recursive: true, force: true });
  } catch {
    // A leftover guard is judged stale by age or pid on the next acquire.
  }
}

export function takeGuardSync(lockPath: string, deadlineMs: number): HeldGuard | null {
  const guardPath = `${lockPath}.guard`;
  for (;;) {
    try {
      mkdirSync(guardPath);
      return initGuardDir(
        guardPath,
        `${process.pid}-${Date.now().toString(36)}-${randomBytes(8).toString("hex")}`,
      );
    } catch (err) {
      if ((err as { code?: string }).code !== "EEXIST") return null;
    }
    const held = readGuard(guardPath);
    if (held.state === "gone") continue;
    if (guardStaleReason(held) !== null && evictGuard(guardPath)) continue;
    if (Date.now() >= deadlineMs) return null;
    sleepSync(GUARD_POLL_MS);
  }
}

export async function takeGuardAsync(
  lockPath: string,
  deadlineMs: number,
): Promise<HeldGuard | null> {
  const guardPath = `${lockPath}.guard`;
  for (;;) {
    try {
      mkdirSync(guardPath);
      return initGuardDir(
        guardPath,
        `${process.pid}-${Date.now().toString(36)}-${randomBytes(8).toString("hex")}`,
      );
    } catch (err) {
      if ((err as { code?: string }).code !== "EEXIST") return null;
    }
    const held = readGuard(guardPath);
    if (held.state === "gone") continue;
    if (guardStaleReason(held) !== null && evictGuard(guardPath)) continue;
    if (Date.now() >= deadlineMs) return null;
    await sleep(GUARD_POLL_MS);
  }
}
