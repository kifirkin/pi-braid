/**
 * Skills auto-inject — session state shape and its per-session accessor.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getExtensionState } from "../../../../lib/state/extension-state.js";
import type { SkillsInformMode } from "../../../../lib/config/braid-settings.js";
import type { ObligationLegs } from "../session-records.js";
import { initialDrift } from "../loading-guidance.js";
import type { DriftTracker } from "../loading-guidance.js";

// State

export interface InjectedSkill {
  name: string;
  turnNumber: number;
  filePath: string;
  /** Turn the skill was detected loaded after injection; releases the slot, extends the cooldown. */
  loadedTurn?: number;
}

export interface AutoInjectState {
  /** Skills injected this session, ordered by injection time (oldest first). */
  injected: InjectedSkill[];
  /** Turn counter, incremented every before_agent_start. */
  currentTurn: number;
  /** True once the once-per-session profile hint whisper fired. */
  hintSent: boolean;
  /** Where the work is going, for the drift trigger (loading-guidance.ts). */
  drift: DriftTracker;
  /** What the session did with each skill body it met (see ObligationState). */
  obligations: ObligationState;
  /** Bodies that reached the transcript, and which of them were re-announced. */
  reload: ReloadState;
  /**
   * Skills whose body the whisper already delivered first-class this session.
   * The same answer obligations.legs gives for the read leg: a body that
   * landed is in context, so the next match is a pointer.
   */
  fullBodies: Set<string>;
  /**
   * The resolved `braid.skills.inform` policy, read once per session. A
   * settings edit takes effect in the next session, the same way the session
   * profile does, so a tool_result never reads and parses settings.json.
   */
  informMode?: SkillsInformMode;
}

/**
 * The session's body bookkeeping for the compaction check.
 *
 * `landed` is the population the check judges: every skill whose body text
 * reached the transcript, with the file that text came from (the read tool's
 * own path, or the catalogue entry the whisper delivered). `announced` is the
 * one-line budget: a skill named at a compaction is not named again, because
 * the second compaction reports the same absence.
 */
interface ReloadState {
  landed: Map<string, string>;
  announced: Set<string>;
}

function initialReload(): ReloadState {
  return { landed: new Map(), announced: new Set() };
}

/**
 * The session's obligation bookkeeping: one row of legs per skill, appended
 * only when a leg changes, so at most a handful of lines per session.
 *
 * `called` holds the skills whose first call in a declared family was already
 * decided; the applied leg is fixed at that moment and never revisited.
 * `written` is the last signature that reached disk, which makes a repeated
 * read, a repeated list row or a second call cost nothing.
 */
interface ObligationState {
  legs: Map<string, ObligationLegs>;
  called: Set<string>;
  written: Map<string, string>;
}

function initialObligations(): ObligationState {
  return { legs: new Map(), called: new Set(), written: new Map() };
}

const STATE_KEY = "skills-auto-inject";

export function getState(ctx: ExtensionContext): AutoInjectState {
  return getExtensionState(ctx, STATE_KEY, () => ({
    injected: [],
    currentTurn: 0,
    hintSent: false,
    drift: initialDrift(),
    obligations: initialObligations(),
    reload: initialReload(),
    fullBodies: new Set<string>(),
  }));
}
