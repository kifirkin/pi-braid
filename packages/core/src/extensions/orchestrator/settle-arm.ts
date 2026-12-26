/**
 * Orchestrator extension — settle-time arm.
 *
 * The device that removes a per-turn choice: at the turn end, every live worker
 * this session owns and no pending timer names gets one. The facts it needs are
 * both public — the registry (this module's own) and the scheduling module's
 * timer API — so nothing here reads another module's store, and nothing polls:
 * the failing state (a session settling with an unwatched worker) becomes true
 * at exactly this event.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readSettingsFileOutcome } from "../../lib/config/per-tool-settings.js";
import { getExtensionState, getSessionIdSafe } from "../../lib/state/extension-state.js";
import { getTimerExtensionFactoryState } from "../../lib/state/global-state.js";
import {
  cancelTimer,
  cancelTimersByTag,
  listTimers,
  scheduleTimer,
  type ScheduledTimer,
} from "../scheduling/timer/index.js";
import { readWorkers } from "../../lib/orchestrator/index.js";
import { ENV_SESSION_ROLE } from "./caller-identity.js";

/** The knobs, all read at the turn end so a change lands without a rebuild. */
interface SettleArmConfig {
  /** "off" makes the turn end byte-identical to the pre-device one. */
  mode: "on" | "off";
  /** Delay before the first fire: inside the window a seat checks a dispatch anyway. */
  delayMs: number;
  /**
   * The recurrence the arm carried while it delivered a cadence. A single fire
   * has nothing to repeat, so the value is inert; the field stays because
   * `broker.orchestrator` is a shipped settings block, and dropping a knob is a
   * contract change with its own migration.
   */
  intervalMs: number;
}

/**
 * Code-constant defaults, in the watchdog's shape: the settings block overrides
 * them field by field and an invalid field falls back on its own, so one typo
 * cannot disarm the device or set a zero delay. The delay sits inside the
 * measured gap a seat leaves between a dispatch and its next input; every fire
 * re-derives the uncovered set instead of repeating one.
 */
const SETTLE_ARM_DEFAULTS: SettleArmConfig = {
  mode: "on",
  delayMs: 240_000,
  intervalMs: 300_000,
};

/** Positive finite number or undefined. */
function positiveFinite(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}

/**
 * Read `broker.orchestrator` from settings.json, fresh on every turn end.
 *
 * The block sits in the `broker` namespace the watchdog already established
 * rather than under `braid.*`: those keys are mirrored into a generated schema
 * and a config reference, and a device knob belongs to the module that owns the
 * invariant. Absent or non-object block means defaults.
 *
 * Example:
 *   "broker": { "orchestrator": { "settleArm": "off", "settleDelayMs": 120000 } }
 */
function loadSettleArmConfig(): SettleArmConfig {
  const config: SettleArmConfig = { ...SETTLE_ARM_DEFAULTS };
  try {
    const broker = readSettingsFileOutcome().settings.broker as
      | { orchestrator?: unknown }
      | undefined;
    const block = broker?.orchestrator;
    if (!block || typeof block !== "object" || Array.isArray(block)) return config;
    const b = block as Record<string, unknown>;
    if (b.settleArm === "on" || b.settleArm === "off") config.mode = b.settleArm;
    const delayMs = positiveFinite(b.settleDelayMs);
    const intervalMs = positiveFinite(b.settleIntervalMs);
    if (delayMs !== undefined) config.delayMs = delayMs;
    if (intervalMs !== undefined) config.intervalMs = intervalMs;
  } catch {
    // An unreadable settings file is not a reason to leave the fleet unwatched:
    // the defaults are the device.
  }
  return config;
}

/**
 * Per-session record of the project keys this session has orchestrated in.
 *
 * The registry is keyed by project, and a seat usually runs in its own
 * directory while the rows it writes live under the repositories it works in,
 * so the session's own cwd is not where its fleet is. `Set` of keys rather than
 * one key, because a seat can drive two repositories in one working set.
 */
interface SettleState {
  projectKeys: Set<string>;
  /**
   * Worker ids this session named on its own orchestrate calls. The registry
   * holds who runs a row (pane, workerSession) and who closed it (closedBy,
   * stamped only on a closed row), never who dispatched it, so the session's
   * own statement is the only evidence that a live row belongs to it.
   */
  ownedWorkers: Set<string>;
}

/** The session's settle state, or null when there is no session to key it on. */
function settleState(ctx: unknown): SettleState | null {
  if (!ctx) return null;
  try {
    return getExtensionState<SettleState>(ctx as ExtensionContext, "orchestrator.settle", () => ({
      projectKeys: new Set<string>(),
      ownedWorkers: new Set<string>(),
    }));
  } catch {
    return null;
  }
}

/**
 * Note that this session orchestrated in `key`. Called from every tool call that
 * resolved a project, which is the harness's own statement that the session owns
 * that fleet; armed timers are then scoped to those registries instead of to
 * every registry on the box.
 */
export function noteProjectKey(ctx: unknown, key: string | undefined): void {
  if (!key) return;
  try {
    settleState(ctx)?.projectKeys.add(key);
  } catch {
    // Recording where the session worked is bookkeeping; it never fails a call.
  }
}

/**
 * Note that this session acted on `workerId` through the orchestrate tool
 * (admitted it, updated it, checked it, closed it). Every action naming a
 * worker is the session's own statement that the row is its to watch; a row
 * in the same registry that no call of this session ever named is another
 * session's fleet.
 */
export function noteOwnedWorker(ctx: unknown, workerId: string | undefined): void {
  if (!workerId) return;
  try {
    settleState(ctx)?.ownedWorkers.add(workerId);
  } catch {
    // Recording which rows the session touched is bookkeeping; it never fails a call.
  }
}

/** Tag on every timer this device arms, so a cadence that watches nothing can be withdrawn. */
const BABYSIT_TAG = "orchestrator-babysit";

/**
 * Whether a timer reason names one worker id as a token.
 *
 * The id alphabet is the one the orchestrator's own branch lookup accepts
 * (`[A-Za-z0-9._-]`): an id that carries a dot is a legal worker id, so a split
 * on non-alphanumerics would cut it in half and never match it.
 */
function reasonNamesWorker(reason: string, workerId: string): boolean {
  const escaped = workerId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9._-])${escaped}(?=$|[^A-Za-z0-9._-])`).test(reason);
}

/** The reason a babysit timer carries: every worker it watches is named in it. */
function babysitReason(workerIds: string[]): string {
  return `babysit ${workerIds.join(", ")}: live worker(s) this session owns with no timer naming them`;
}

/**
 * The worker ids a reason of this device's own shape names, or null when the
 * reason is not that shape. The device writes `babysit <id>, <id>: ...`, so the
 * ids are the words between the verb and the colon.
 */
function workersInBabysitReason(reason: string): string[] | null {
  const match = /^babysit\s+([^:]+):/.exec(reason);
  if (!match) return null;
  const ids = match[1]
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return ids.length > 0 ? ids : null;
}

/** The worker ids the registries hold open across `keys`. */
function openWorkerIds(keys: string[]): Set<string> {
  const open = new Set<string>();
  for (const key of keys) {
    for (const entry of Object.values(readWorkers(key).workers)) {
      if (!entry.closedAt) open.add(entry.workerId);
    }
  }
  return open;
}

/**
 * The open workers this session owns: the rows its own orchestrate calls
 * named, plus the workers a standing babysit timer of this session already
 * names.
 *
 * Ownership is decided here, not inherited from the registry: two seats in the
 * same project read one fleet, and a registry that holds a live row says
 * nothing about which session dispatched it. The cadence's own named set stays
 * in scope so the withdrawal below can still see the workers its timer names.
 */
function ownedOpenWorkerIds(state: SettleState, sessionId: string, open: Set<string>): Set<string> {
  const owned = new Set<string>();
  for (const id of open) if (state.ownedWorkers.has(id)) owned.add(id);
  for (const timer of listTimers(sessionId)) {
    if (timer.tag !== BABYSIT_TAG) continue;
    for (const id of workersInBabysitReason(timer.reason) ?? []) {
      if (open.has(id)) owned.add(id);
    }
  }
  return owned;
}

/**
 * The workers of `named` (default: every live worker) that the registries hold
 * open and no standing timer names. `excludeTimerId` is the timer whose own
 * fire is asking, which must not count as the timer that covers it.
 *
 * The settle arm and the fire-time predicate both read coverage here, so the
 * sentence and the fleet cannot disagree about who is unwatched.
 */
function uncoveredOf(
  live: Set<string>,
  standing: ScheduledTimer[],
  named: Iterable<string> = live,
  excludeTimerId?: string,
): string[] {
  return [...named].filter(
    (id) =>
      live.has(id) &&
      !standing.some((timer) => timer.id !== excludeTimerId && reasonNamesWorker(timer.reason, id)),
  );
}

/**
 * Whether a standing cadence still has something to say when it fires, and
 * whether its sentence still names only workers the claim is true of.
 *
 * The arm measures coverage at the turn end and the fire lands minutes later,
 * by which time the seat has usually armed its own timer naming the same
 * worker, or closed the worker altogether. The sentence the timer carries is
 * then partly or wholly false, and delivering it costs a turn about a fleet
 * that no longer exists. This re-derives the same coverage at delivery time:
 *
 *   - nothing left uncovered: withhold the wake;
 *   - every named worker still uncovered: the sentence is accurate, deliver it;
 *   - a proper subset still uncovered: the sentence names workers that have
 *     closed or gained a timer, so it may not be delivered. The fire is
 *     withdrawn and the still-needed subset is armed as a fresh timer in its
 *     place, so what lands names only the workers the claim holds for. The
 *     subset strictly shrinks on each re-arm, so the narrowing terminates.
 *
 * A reason that is not this device's shape fires, because suppression may
 * only withdraw a claim it can prove false.
 */
function babysitCadenceStillNeeded(
  state: SettleState,
  sessionId: string,
  timer: ScheduledTimer,
): boolean {
  const named = workersInBabysitReason(timer.reason);
  if (!named) return true;
  const live = ownedOpenWorkerIds(state, sessionId, openWorkerIds([...state.projectKeys]));
  const needed = uncoveredOf(live, listTimers(sessionId), named, timer.id);
  if (needed.length === 0) return false;
  if (needed.length === named.length) return true;
  scheduleTimer(
    sessionId,
    0,
    babysitReason(needed),
    BABYSIT_TAG,
    true,
    undefined,
    undefined,
    (next) => babysitCadenceStillNeeded(state, sessionId, next),
  );
  return false;
}

/**
 * Arm one single-fire babysit timer for the live workers nothing names, after
 * withdrawing the timers whose sentence no longer describes the fleet. Returns a
 * line for the log, or null when the turn end needed no change.
 *
 * The reason is a snapshot of who is uncovered, so it may only be delivered
 * once: a recurrence re-delivers a claim about a fleet that has moved on, and
 * the session accumulates one such sentence per dispatch it ever left uncovered.
 * The next turn end re-derives the set from the registry instead, which is also
 * why a closed worker can never come back in a later fire. One fire still lands
 * minutes after the arm, so the snapshot is checked again at delivery: the timer
 * carries a fire-time predicate that re-derives this same coverage and withholds
 * the whisper when every worker in the reason has closed or gained a timer
 * naming it.
 *
 * Withdrawal is the same decision as the arm: two places deciding which timers
 * should exist would disagree exactly when the fleet changes under them. A
 * timer is residue when none of the workers its reason names is open any more;
 * a reason that still names one open worker is not residue, whatever else it
 * names, and it is the one that blocks a second cadence. One fire wakes the seat
 * and is gone, so at most one cadence stands per session.
 *
 * Guards, each one a state this must not act on: an off switch; a session id the
 * fire could not be attributed to; no project this session orchestrated in.
 */
export function armMissingWorkerTimers(ctx: unknown): string | null {
  // A session launched as a worker is not a seat: the fleet it would arm for
  // belongs to whoever spawned it, and the fire would wake the worker to
  // babysit workers it never dispatched. The marker is the same launch-time
  // fact the close path attributes; anything else is a seat.
  if (process.env[ENV_SESSION_ROLE]?.trim().toLowerCase() === "worker") return null;
  const config = loadSettleArmConfig();
  if (config.mode === "off") return null;

  // The scheduling module owns the timer store and the poller that fires it.
  // Its factory counter is the one lib-level fact that says it is registered in
  // this process: arming into a store nothing polls would write a timer that
  // never fires, which looks installed and wakes nobody.
  if (getTimerExtensionFactoryState().callCount === 0) return null;

  const sessionId = getSessionIdSafe(ctx as ExtensionContext | undefined);
  if (!sessionId || sessionId === "?") return null;

  const state = settleState(ctx);
  if (!state || state.projectKeys.size === 0) return null;

  // A `Set`: the same id can be live in two project registries, and a reason
  // that names it twice reads as two workers. Only the session's own rows
  // count: a live row another session dispatched sits in the same registry.
  const live = ownedOpenWorkerIds(state, sessionId, openWorkerIds([...state.projectKeys]));

  // Residue: a timer this device armed whose reason names no worker the
  // registry still holds open. The tag is the device's own mark and every
  // reason it writes carries the shape, so a tagged reason outside the shape
  // has no open worker it can be shown to watch either.
  let withdrawn = 0;
  for (const timer of listTimers(sessionId)) {
    if (timer.tag !== BABYSIT_TAG) continue;
    const named = workersInBabysitReason(timer.reason);
    if (named && named.some((id) => live.has(id))) continue;
    if (cancelTimer(sessionId, timer.id)) withdrawn++;
  }

  if (live.size === 0) {
    // The fleet is empty: whatever the reasons say, no cadence has anything to
    // watch.
    withdrawn += cancelTimersByTag(sessionId, BABYSIT_TAG);
    return withdrawn > 0 ? `withdrew ${withdrawn} babysit timer(s): no live worker left` : null;
  }

  const standing = listTimers(sessionId);
  const uncovered = uncoveredOf(live, standing);
  const residue =
    withdrawn > 0 ? `withdrew ${withdrawn} babysit timer(s) naming no open worker` : "";
  if (uncovered.length === 0) return residue || null;

  const cadences = standing.filter((timer) => timer.tag === BABYSIT_TAG);
  if (cadences.length > 0) {
    // A cadence that survived withdrawal names an open worker. A second one
    // would double the wakes for the same fleet, so the uncovered worker waits
    // for this fire, which re-derives the whole set.
    return residue ? `${residue}; left ${cadences.length} cadence standing, armed nothing` : null;
  }

  const id = scheduleTimer(
    sessionId,
    config.delayMs,
    babysitReason(uncovered),
    BABYSIT_TAG,
    true,
    undefined,
    undefined,
    (timer) => babysitCadenceStillNeeded(state, sessionId, timer),
  );
  const armed = `armed ${id} for ${uncovered.join(", ")} (one fire in ${Math.round(
    config.delayMs / 1000,
  )}s)`;
  return residue ? `${residue}; ${armed}` : armed;
}
