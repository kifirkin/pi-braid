/**
 * Skills auto-inject — obligation rows: the per-skill legs the session applied
 * (suggested, listed, read, informed, called, applied).
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../../lib/core/logger.js";
import { recordObligationLegs } from "../session-records.js";
import type { ObligationLegs } from "../session-records.js";
import { getState } from "./state.js";
import type { AutoInjectState } from "./state.js";

const log = createLogger("skills-auto-inject");

// Obligation rows (the applied leg)

/**
 * The session's legs for one skill, created on first sight. The object is the
 * snapshot every row carries, so a row states all five legs as of the moment
 * the leg changed rather than the single delta that triggered the write.
 */
export function legsFor(state: AutoInjectState, name: string): ObligationLegs {
  let legs = state.obligations.legs.get(name);
  if (!legs) {
    legs = {
      skill: name,
      suggested: false,
      listed: false,
      informed: false,
      read: false,
      called: false,
      applied: false,
    };
    state.obligations.legs.set(name, legs);
  }
  return legs;
}

/**
 * Append the skill's legs when they changed since the last row. One row per
 * distinct state rather than one per event: a session that reads the same body
 * three times, or lists it on every turn, writes one line. A refused write
 * leaves the signature unset, so the next leg change retries.
 */
export function appendObligationRow(
  ctx: ExtensionContext,
  state: AutoInjectState,
  name: string,
): void {
  const legs = state.obligations.legs.get(name);
  if (!legs) return;
  const signature = [
    legs.suggested,
    legs.listed,
    legs.informed,
    legs.read,
    legs.called,
    legs.applied,
  ]
    .map((flag) => (flag ? "1" : "0"))
    .join("");
  if (state.obligations.written.get(name) === signature) return;
  if (!recordObligationLegs(ctx, legs)) return;
  state.obligations.written.set(name, signature);
}

/** Note one observed leg for a skill and record the row it changed. */
export function noteObligationLeg(
  ctx: ExtensionContext,
  state: AutoInjectState,
  name: string,
  leg: "suggested" | "listed" | "read",
): void {
  if (!name) return;
  const legs = legsFor(state, name);
  if (legs[leg]) return;
  legs[leg] = true;
  appendObligationRow(ctx, state, name);
}

/**
 * Record the skills a delivered suggestion offered this session. Called only
 * after the send was accepted, so the row counts arrivals like the `suggested`
 * counter does. Never throws: a record is not worth a broken turn.
 */
export function noteObligationSuggested(ctx: ExtensionContext, names: string[]): void {
  try {
    const state = getState(ctx);
    for (const name of names) noteObligationLeg(ctx, state, name, "suggested");
  } catch (err) {
    log.debug(`[skills-auto-inject] obligation suggested leg failed (best-effort): ${err}`);
  }
}

/** Record the skills a catalog page listed (called from the list_skills tool). */
export function noteObligationListed(ctx: ExtensionContext, names: string[]): void {
  try {
    const state = getState(ctx);
    for (const name of names) noteObligationLeg(ctx, state, name, "listed");
  } catch (err) {
    log.debug(`[skills-auto-inject] obligation listed leg failed (best-effort): ${err}`);
  }
}
