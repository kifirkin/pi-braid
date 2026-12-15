/**
 * Live-update tracker state: status texts, defaults, the persisted tracked
 * record, the per-chat holder map, the process holder id and the
 * cross-process send claim.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { defaultLiveUpdateFilePath } from "../../state-paths.js";
import { isIdentityLine } from "../../identity.js";
import type { LiveUpdateHolder, LiveUpdateState } from "./types.js";

// Defaults

export const DEFAULT_LIVE_UPDATE_MAX_PER_MIN = 4;
export const DEFAULT_LIVE_UPDATE_WINDOW_MS = 60_000;

/**
 * Age past which a holder stops counting toward the shared record. A process
 * that dies mid-turn leaves its count behind; without a bound the message
 * would stay "Working…" in the owner's chat forever. Ten minutes covers a
 * slow turn between two touches of the record (begin, edits, end).
 */
export const LIVE_UPDATE_HOLDER_STALE_MS = 10 * 60_000;

/** A send claim older than this belonged to a process that died mid-send. */
export const LIVE_UPDATE_CLAIM_STALE_MS = 30_000;

/** How long a second holder waits for the first holder's message id. */
export const LIVE_UPDATE_CLAIM_WAIT_MS = 300;
export const CLAIM_POLL_MS = 50;

/** Status line shown in the tracked message immediately on inbound. */
export const TRACKED_START_TEXT = "⚙️ Working… received your message";

/**
 * The tracked line when more than one holder shares the chat. One message, a
 * visible count of the work behind it — never a second message per seat.
 */
export function trackedStartText(activeCount: number): string {
  if (!Number.isFinite(activeCount) || activeCount <= 1)
    return TRACKED_START_TEXT;
  return `${TRACKED_START_TEXT} · ${Math.floor(activeCount)} tasks`;
}

/** Status line the tracked message is edited to when the turn completes. */
export const TRACKED_DONE_TEXT = "✅ Done — full report below.";

/** Done-edit variant when the agent ALREADY delivered its own report via
 *  telegram_send during the turn — finish() suppresses its separate summary
 *  (no duplicate message), so the honest pointer is "above", not "below". */
export const TRACKED_DONE_TEXT_REPORT_SENT = "✅ Done — report above.";

/** Status line the tracked message is edited to when a turn ends WITHOUT a
 *  report (abort/error). Honest, distinct from TRACKED_DONE_TEXT. */
export const TRACKED_TERMINAL_TEXT = "⏹️ Turn ended without a report";

/** Live-update state file path (mirrors inbound-poller state-file conventions).
 *  Null when no absolute braid root resolves; the caller refuses the tracker. */
export function defaultLiveUpdateStateFile(): string | null {
  return defaultLiveUpdateFilePath();
}

// State persistence (mirrors inbound-poller loadState/saveState)

export async function loadLiveState(
  stateFile: string,
): Promise<LiveUpdateState | undefined> {
  try {
    const raw = await readFile(stateFile, "utf8");
    const parsed = JSON.parse(raw) as Partial<LiveUpdateState>;
    const messageId = Number(parsed?.messageId);
    if (!Number.isInteger(messageId) || messageId <= 0) return undefined;
    const chatId = parsed?.chatId;
    if (chatId == null) return undefined;
    const startedAt = Number(parsed?.startedAt) || 0;
    const holders = readHolders(parsed?.holders);
    const text = typeof parsed?.text === "string" ? parsed.text : undefined;
    // A stored label is only trusted when it IS one: a hand-edited or legacy
    // record must not put arbitrary text on the owner's first line.
    const identity =
      typeof parsed?.identity === "string" && isIdentityLine(parsed.identity)
        ? parsed.identity.trim()
        : undefined;
    return {
      messageId,
      chatId,
      startedAt,
      ...(text ? { text } : {}),
      ...(identity ? { identity } : {}),
      ...(holders ? { holders } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * Coerce a persisted `holders` map. A malformed row is dropped rather than
 * trusted: a bad count would either pin the message forever or resolve it
 * under a live holder, and both are silent.
 */
function readHolders(
  raw: unknown,
): Record<string, LiveUpdateHolder> | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const out: Record<string, LiveUpdateHolder> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) continue;
    const row = value as { count?: unknown; seenAt?: unknown };
    const count = Number(row.count);
    const seenAt = Number(row.seenAt);
    if (!Number.isFinite(count) || count <= 0) continue;
    if (!Number.isFinite(seenAt) || seenAt <= 0) continue;
    out[id] = { count: Math.floor(count), seenAt: Math.floor(seenAt) };
  }
  return out;
}

/** Two chat ids address the same chat (ids arrive as number or string). */
export function sameChat(
  a: number | string | undefined,
  b: number | string | undefined,
): boolean {
  if (a === undefined || b === undefined) return false;
  return String(a) === String(b);
}

/** Process-wide holder id: a reload keeps it, a second process does not. */
const HOLDER_ID_KEY = "__braid_tg_live_holder";

export function processHolderId(): string {
  const slot = globalThis as Record<string, unknown>;
  const existing = slot[HOLDER_ID_KEY];
  if (typeof existing === "string" && existing) return existing;
  const id = randomUUID();
  slot[HOLDER_ID_KEY] = id;
  return id;
}

/** Drop holders that stopped touching the record; returns the kept map. */
export function pruneHolders(
  holders: Record<string, LiveUpdateHolder> | undefined,
  nowMs: number,
  staleMs: number = LIVE_UPDATE_HOLDER_STALE_MS,
): { kept: Record<string, LiveUpdateHolder>; dropped: string[] } {
  const kept: Record<string, LiveUpdateHolder> = {};
  const dropped: string[] = [];
  if (!holders) return { kept, dropped };
  for (const [id, row] of Object.entries(holders)) {
    if (nowMs - row.seenAt > staleMs) dropped.push(id);
    else kept[id] = row;
  }
  return { kept, dropped };
}

/** Total in-flight work units behind a chat's tracked message. */
export function totalHeld(
  holders: Record<string, LiveUpdateHolder> | undefined,
): number {
  if (!holders) return 0;
  return Object.values(holders).reduce((sum, row) => sum + row.count, 0);
}

export async function saveLiveState(
  stateFile: string,
  state: LiveUpdateState,
): Promise<void> {
  const dir = dirname(stateFile);
  try {
    await mkdir(dir, { recursive: true });
  } catch {
    // parent may already exist; write will surface real errors
  }
  await writeLiveStateAtomic(stateFile, state);
}

/**
 * Persist one state document ATOMICALLY (write-temp-rename, same rationale as
 * saveInboundQueue and savePauseState). A plain `writeFile` opens with O_TRUNC
 * and writes afterwards, so a reader parsing the file inside that window — or
 * a second saver completing its own truncate-then-write in between — observes
 * a state that was never written: an empty file, or one document followed by
 * the tail of a longer one. The cost is a parse error in the RESUMER (a
 * persisted tracked message is then abandoned as "no tracked message") and in
 * every concurrent reader of the file. The temp name is unique per write: a
 * shared temp made concurrent savers fail each other's rename (ENOENT), while
 * unique temps all land and the last rename wins with a whole snapshot.
 */
async function writeLiveStateAtomic(
  stateFile: string,
  state: LiveUpdateState,
): Promise<void> {
  const tmp = `${stateFile}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
  await rename(tmp, stateFile);
}

/** Remove the state file (called after finish — the tracked message is done). */
export async function clearLiveState(stateFile: string): Promise<void> {
  try {
    await writeLiveStateAtomic(stateFile, {
      messageId: 0,
      chatId: 0,
      startedAt: 0,
    });
  } catch {
    // best-effort; stale state is harmless (loadLiveState ignores messageId 0)
  }
}

export function clipText(text: string, maxLen: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return trimmed.slice(0, maxLen - 1).trimEnd() + "…";
}

// Send claim (the cross-process half of "one message per chat")

/**
 * Claim path beside the state file. `start()` writes it with the exclusive
 * flag before it sends, so two processes that begin in the same instant cannot
 * both send: the loser waits (bounded) for the winner's message id and reuses
 * it. The file is removed after the record is written; a claim left behind by
 * a process that died mid-send is displaced once it is older than
 * `LIVE_UPDATE_CLAIM_STALE_MS`.
 */
export function liveClaimPath(stateFile: string): string {
  return `${stateFile}.claim`;
}

export interface SendClaim {
  holderId: string;
  at: number;
}

export function readClaim(path: string): SendClaim | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<SendClaim>;
    if (typeof parsed?.holderId !== "string" || !parsed.holderId)
      return undefined;
    const at = Number(parsed?.at);
    if (!Number.isFinite(at) || at <= 0) return undefined;
    return { holderId: parsed.holderId, at };
  } catch {
    return undefined;
  }
}
