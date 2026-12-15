/**
 * Offset state persistence across restarts.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { defaultStateFilePath } from "../state-paths.js";
import type { PollerState } from "./types.js";

// State file (offset persistence across restarts)

/** Default state file. Null when no absolute braid root resolves: a poller
 *  without offset persistence would re-deliver, so createInboundPoller
 *  refuses to build on it. */
export function defaultStateFile(): string | null {
  return defaultStateFilePath();
}

export async function loadState(stateFile: string): Promise<PollerState> {
  try {
    const raw = await readFile(stateFile, "utf8");
    const parsed = JSON.parse(raw) as Partial<PollerState>;
    const offset = Number(parsed?.offset);
    return { offset: Number.isFinite(offset) && offset >= 0 ? offset : 0 };
  } catch {
    return { offset: 0 };
  }
}

/**
 * Persist the offset ATOMICALLY (write-temp-rename, same rationale as
 * saveInboundQueue/savePauseState). `loadState` below falls back to offset 0 on
 * anything it cannot parse, and offset 0 means the WHOLE backlog is redelivered
 * — so a truncate-then-write window (a crash inside it, a reader sampling it)
 * silently destroys exactly the guarantee this file exists to provide. The temp
 * name is unique per write: a shared temp made concurrent savers fail each
 * other's rename (ENOENT), while unique temps all land and the last rename wins
 * with a whole snapshot. Two code paths save this file — the poll loop and the
 * `telegram_inbox` tool — so overlapping savers are reachable.
 */
export async function saveState(
  stateFile: string,
  state: PollerState,
): Promise<void> {
  const dir = dirname(stateFile);
  try {
    await mkdir(dir, { recursive: true });
  } catch {
    // parent may already exist and be non-writable-required; write will surface real errors
  }
  const tmp = `${stateFile}.${randomUUID()}.tmp`;
  await writeFile(
    tmp,
    JSON.stringify({ offset: state.offset }, null, 2) + "\n",
    "utf8",
  );
  await rename(tmp, stateFile);
}
