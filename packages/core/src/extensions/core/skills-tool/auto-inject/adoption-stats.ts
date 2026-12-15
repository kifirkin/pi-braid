/**
 * Skills auto-inject — adoption counters: the session counters and the durable
 * cross-session usage store.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../../lib/core/logger.js";
import { getExtensionState } from "../../../../lib/state/extension-state.js";
import { getSkillsUsageFilePath } from "../../../../lib/config/braid-paths.js";
import { recordSessionSkillLoad } from "../session-records.js";

const log = createLogger("skills-auto-inject");

// Adoption counters

/** Per-skill usage counters, session-scoped (a durable cross-session copy is mirrored below). */
export interface SkillStats {
  /** Times this skill was suggested via the auto-inject whisper. */
  suggested: number;
  /** Total loads: probe claims plus detected SKILL.md reads. */
  loaded: number;
  /** Loads claimed verbally via the LOADED probe reply (honor system). */
  claimed: number;
  /** Loads detected by the read tool (SKILL.md read via tool_result). */
  actual: number;
  /** Whispers that carried this skill's body first-class (whole or capped). */
  fullBody: number;
  /** Bodies of this skill a compaction took out of the transcript (see stepCompactionReload). */
  reloads: number;
  /** Bodies this harness put back after a compaction dropped them, rather than
   *  asking for a re-read. The pair (returned, reloads) is the two outcomes of
   *  the same loss. */
  returned: number;
}

/** A zeroed session counter row: one literal, so a new counter cannot land in
 *  one write path and be missed in another. */
function emptySkillStats(): SkillStats {
  return { suggested: 0, loaded: 0, claimed: 0, actual: 0, fullBody: 0, reloads: 0, returned: 0 };
}

const STATS_KEY = "skills-usage-stats";

function getStats(ctx: ExtensionContext): Record<string, SkillStats> {
  return getExtensionState(ctx, STATS_KEY, () => ({}));
}

/** Read the session's per-skill usage counters (for the skill_stats tool). */
export function getSkillStats(ctx: ExtensionContext): Record<string, SkillStats> {
  return getStats(ctx);
}

/** Increment `suggested` for each skill name — called only AFTER a whisper
 *  was accepted for delivery, so the counter measures arrivals. */
export function recordSkillSuggestion(ctx: ExtensionContext, names: string[]): void {
  const stats = getStats(ctx);
  for (const name of names) {
    const s = (stats[name] ??= emptySkillStats());
    s.suggested++;
    recordDurable(name, "suggested");
  }
}

/**
 * Record a DETECTED load (SKILL.md read via the read tool) — the primary,
 * verified load signal. Increments `loaded` + `actual`, and flips the
 * session's durable adoption record to hadSkillLoad (the monthly rollup
 * numerator; claims never set it).
 */
export function recordSkillLoad(ctx: ExtensionContext, name: string): void {
  if (!name) return;
  const stats = getStats(ctx);
  const s = (stats[name] ??= emptySkillStats());
  s.loaded++;
  s.actual++;
  recordDurable(name, "actual");
  recordSessionSkillLoad(ctx);
}

/**
 * Record a CLAIMED load (a verbal "LOADED <name>" reply — the honor-system
 * signal). The suggestion whisper does not solicit the reply, so this has no
 * production caller; the export exists to keep `claimed` monotone in the
 * durable store's published series. Increments `loaded` + `claimed`.
 */
export function recordSkillClaim(ctx: ExtensionContext, name: string): void {
  if (!name) return;
  const stats = getStats(ctx);
  const s = (stats[name] ??= emptySkillStats());
  s.loaded++;
  s.claimed++;
  recordDurable(name, "claim");
}

/**
 * Record a FIRST-CLASS BODY delivery: the whisper carried this skill's body as
 * its payload rather than a bounded excerpt.
 *
 * `suggested` moved for the same message, so the pair reads "of the
 * suggestions delivered, how many arrived whole" without a second channel to
 * instrument later. Only a body that actually landed in a delivered message is
 * recorded: a suppressed whisper moves neither counter, and an unreadable file
 * leaves the message on the pointer tier.
 */
export function recordSkillFullDelivery(ctx: ExtensionContext, name: string): void {
  if (!name) return;
  const stats = getStats(ctx);
  const s = (stats[name] ??= emptySkillStats());
  s.fullBody++;
  recordDurable(name, "fullBody");
}

/**
 * Record a reload line: the session had this skill's body, and a compaction
 * left it out of the context the model now reads.
 *
 * The counter is the store's answer to "how often does this house lose a body
 * it read" without opening a transcript, so it moves only where the line did:
 * a suppressed send counts nothing and tells the agent nothing.
 */
export function recordSkillReload(ctx: ExtensionContext, name: string): void {
  if (!name) return;
  const stats = getStats(ctx);
  const s = (stats[name] ??= emptySkillStats());
  s.reloads++;
  recordDurable(name, "reload");
}

/**
 * Record a body the harness put BACK after a compaction dropped it.
 *
 * The other outcome of the same loss: `reloads` means the agent was sent back to
 * the file, `returned` means the bytes arrived in the transcript without a turn
 * spent. Both move only on an accepted send, so neither can claim a delivery the
 * agent never saw.
 *
 * Session-scoped on purpose: the durable store's schema, its gate and its
 * documented reply are a wider change than this counter needs, and a rescue is a
 * property of one session's compaction rather than of the skill's adoption.
 */
export function recordSkillReturned(ctx: ExtensionContext, name: string): void {
  if (!name) return;
  const stats = getStats(ctx);
  const s = (stats[name] ??= emptySkillStats());
  s.returned++;
}

// Durable adoption counters (cross-session)

/**
 * Which counting regime produced an entry's `suggested` number:
 *   "delivered" — every increment counted a whisper ACCEPTED for delivery
 *                 (the only regime current code writes).
 *   "mixed"     — the row predates the epoch split and may contain
 *                 increments counted before delivery acceptance (inflated).
 * A mixed row stays mixed when new increments land on it: the inflation
 * cannot be split out of the counter, so the epoch never silently improves.
 */
export type SuggestedEpoch = "delivered" | "mixed";

/**
 * Per-skill durable counters, persisted to getSkillsUsageFilePath() so the
 * adoption baseline survives process restart. Unlike the session-scoped state
 * above, this is process-global BY DESIGN (cross-session telemetry, disk-backed)
 * — the same exception class as `_skillsCache` above: the value must be
 * reachable from whisper-path code with no ctx threading, and the file is the
 * source of truth, not the cache.
 */
export interface DurableSkillStats {
  /** All-time suggestion count (see `epoch` for which regime it mixes). */
  suggested: number;
  /** All-time load count (claims + detected reads). */
  loaded: number;
  /** All-time count of verbally claimed loads (LOADED probe reply). */
  claimed: number;
  /** All-time count of detected loads (SKILL.md read via the read tool). */
  actual: number;
  /** All-time count of first-class body deliveries (see recordSkillFullDelivery). */
  fullBody: number;
  /** All-time count of reload lines: bodies a compaction took out of the transcript. */
  reloads: number;
  /** ISO timestamp of the most recent recorded event. */
  lastAt: string;
  /** Which counting regime `suggested` mixes (see SuggestedEpoch). */
  epoch: SuggestedEpoch;
}

let _durableStore: Record<string, DurableSkillStats> | undefined;

/** Normalize one raw file entry; undefined when the entry is not usable. */
function normalizeDurableEntry(raw: unknown): DurableSkillStats | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const suggested =
    typeof r.suggested === "number" && Number.isFinite(r.suggested) ? r.suggested : 0;
  const loaded = typeof r.loaded === "number" && Number.isFinite(r.loaded) ? r.loaded : 0;
  const claimed = typeof r.claimed === "number" && Number.isFinite(r.claimed) ? r.claimed : 0;
  // Rows written before the claimed/actual split carry only `loaded`:
  // treat the whole count as actual (claimed 0) — no migration needed.
  const actual =
    typeof r.actual === "number" && Number.isFinite(r.actual)
      ? r.actual
      : Math.max(0, loaded - claimed);
  // Rows written before the body tier carry no fullBody: the count starts at
  // zero for them, the same way a legacy row's claimed starts at zero.
  const fullBody = typeof r.fullBody === "number" && Number.isFinite(r.fullBody) ? r.fullBody : 0;
  // Rows written before the reload line carry no reloads, and none of their
  // bodies was ever announced: zero is the count, not a missing value.
  const reloads = typeof r.reloads === "number" && Number.isFinite(r.reloads) ? r.reloads : 0;
  return {
    suggested,
    loaded,
    claimed,
    actual,
    fullBody,
    reloads,
    lastAt: typeof r.lastAt === "string" ? r.lastAt : "",
    // Rows without an epoch predate the split: their `suggested` may mix
    // pre-delivery-regime increments with delivered ones.
    epoch: r.epoch === "delivered" ? "delivered" : "mixed",
  };
}

/**
 * Read the durable store from disk. Missing OR corrupt file → fresh start
 * ({}). Never throws: the suggestion path depends on this staying safe.
 */
function readDurableStore(): Record<string, DurableSkillStats> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(getSkillsUsageFilePath(), "utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, DurableSkillStats> = {};
    for (const [name, entry] of Object.entries(parsed as Record<string, unknown>)) {
      const normalized = normalizeDurableEntry(entry);
      if (normalized) out[name] = normalized;
    }
    return out;
  } catch {
    return {}; // missing or corrupt → fresh start
  }
}

/** In-memory durable store, lazily loaded once per process. */
function getDurableStore(): Record<string, DurableSkillStats> {
  if (!_durableStore) _durableStore = readDurableStore();
  return _durableStore;
}

/**
 * Best-effort atomic-ish write (temp file + rename) of the durable store.
 * Swallows every error: this runs on the whisper path — a stats failure must
 * NEVER break suggestions. The first refusal in a process still warns (the
 * sink may be refusing because no absolute braid root resolves); later ones
 * stay at debug.
 */
function persistDurableStore(): void {
  try {
    if (!_durableStore) return;
    const file = getSkillsUsageFilePath();
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(_durableStore, null, 2));
    renameSync(tmp, file);
  } catch (err) {
    reportDurableFailure("write", err);
  }
}

/** Warned once per process about a refused durable skills store. */
let _warnedDurableFailure = false;

function reportDurableFailure(action: string, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  if (_warnedDurableFailure) {
    log.debug(`[skills-auto-inject] durable stats ${action} failed (best-effort): ${message}`);
    return;
  }
  _warnedDurableFailure = true;
  log.warn(`[skills-auto-inject] durable stats ${action} failed (best-effort): ${message}`);
}

/** Record one durable event and flush to disk (best-effort). */
function recordDurable(
  name: string,
  kind: "suggested" | "claim" | "actual" | "fullBody" | "reload",
): void {
  try {
    const store = getDurableStore();
    const entry = (store[name] ??= {
      suggested: 0,
      loaded: 0,
      claimed: 0,
      actual: 0,
      fullBody: 0,
      reloads: 0,
      lastAt: "",
      epoch: "delivered",
    });
    if (kind === "suggested") {
      entry.suggested++;
    } else if (kind === "fullBody") {
      entry.fullBody++;
    } else if (kind === "reload") {
      entry.reloads++;
    } else {
      entry.loaded++;
      if (kind === "claim") entry.claimed++;
      else entry.actual++;
    }
    entry.lastAt = new Date().toISOString();
    persistDurableStore();
  } catch (err) {
    reportDurableFailure("update", err);
  }
}

/** Read the durable per-skill counters (for the skill_stats tool). */
export function getDurableSkillStats(): Record<string, DurableSkillStats> {
  return getDurableStore();
}
