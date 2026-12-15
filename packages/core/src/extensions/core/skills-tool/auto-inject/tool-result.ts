/**
 * Skills auto-inject — tool_result handlers: the read-tool load detector, the
 * family-call and at-use inform legs, and the drift trigger.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../../lib/core/logger.js";
import { sendTrackedMessage } from "../../../../lib/utils/injection-tracker.js";
import { BRAID_INJECTED, BRAID_SOURCE } from "../../../../lib/constants/injection-details.js";
import { getSkillsInformMode } from "../../../../lib/config/braid-settings.js";
import { toolFamilyToken } from "../skill-families.js";
import {
  advanceDrift,
  driftDirectoryFor,
  driftPayload,
  noteDriftSurface,
  recordDriftDrop,
  recordDriftFire,
  skillReadRoot,
} from "../loading-guidance.js";
import { recordSkillLoad } from "./adoption-stats.js";
import { getCachedSkills, skillNameFromRead } from "./cached-skills.js";
import { noteBodyLanded } from "./compaction.js";
import { appendObligationRow, legsFor, noteObligationLeg } from "./obligation.js";
import type { AutoInjectState } from "./state.js";

const log = createLogger("skills-auto-inject");

// Main Handler

/** The tool_result fields this module reads. */
export interface ToolResultEvent {
  toolName?: string;
  isError?: boolean;
  input?: { path?: string };
  content?: Array<{ text?: string }>;
}

/**
 * Count a SKILL.md read (the list→read load path) and mark the matching
 * injection loaded (releases its slot and extends its cooldown: the skill is
 * in the agent's context now). Returns the skill name when the read was one,
 * so the caller can treat it as a skill surface.
 */
export function detectSkillLoad(
  ev: ToolResultEvent,
  ctx: ExtensionContext,
  state: AutoInjectState,
): string | undefined {
  if (ev?.toolName !== "read") return undefined;
  // A failed read returns the error text, not the file — counting it
  // inflated `loaded` with phantom loads (the read-detector never saw
  // the skill content, and no SKILL.md was opened).
  if (ev.isError) return undefined;
  const text = (ev.content ?? []).map((c) => c.text ?? "").join("\n");
  const name = skillNameFromRead(ev.input?.path, text);
  if (!name) return undefined;
  const held = state.injected.find((i) => i.name === name && i.loadedTurn === undefined);
  if (held) held.loadedTurn = state.currentTurn;
  recordSkillLoad(ctx, name);
  // The body is in the transcript now; the compaction check is what notices
  // when it is not.
  noteBodyLanded(ctx, state, name, ev.input?.path);
  noteObligationLeg(ctx, state, name, "read");
  log.debug(`[skills-auto-inject] counted actual load of "${name}" via read`);
  return name;
}

/**
 * Record a call into a declared family (the applied leg).
 *
 * The FIRST call per (session, skill) decides it: a read already on record
 * means the body came first and the call applies what it says; no read means
 * the call came first, and no later read can turn that into satisfaction — the
 * ordering is a fact about what happened, not a state that improves.
 *
 * A failed call still counts: a refusal would fire before the tool ran and
 * could not know the outcome. Skills that declare no family are never reached
 * here, which is most of them.
 */
export function stepFamilyCalls(
  ctx: ExtensionContext,
  state: AutoInjectState,
  event: ToolResultEvent,
): void {
  const toolName = event?.toolName;
  if (!toolName) return;
  const family = toolFamilyToken(toolName);
  if (!family) return;
  for (const skill of getCachedSkills()) {
    if (!skill.families?.length || !skill.families.includes(family)) continue;
    if (state.obligations.called.has(skill.name)) continue;
    const legs = legsFor(state, skill.name);
    state.obligations.called.add(skill.name);
    legs.called = true;
    legs.applied = legs.read;
    appendObligationRow(ctx, state, skill.name);
  }
}

/**
 * The at-use line: the payload names the file and the obligation, and nothing
 * else.
 *
 * Both facts are derivable from the declaration and the catalog entry. The path
 * is the cached skill's own file path, never constructed; the family is the
 * token the call's own name yields, which is the same token the declaration is
 * written in. No skill name is invented in code, no tool argument is echoed,
 * and there is nothing here for a model to reconcile with the result it just
 * received. Pure.
 */
export function formatInformPayload(filePath: string, family: string): string {
  return (
    `[SKILL INFORM] \`${filePath}\` governs the \`${family}\` tool family; ` +
    `a call in it just ran, and that file has not been read this session. ` +
    `Read it before the next call in the family.`
  );
}

/**
 * Inform at use: a COMPLETED call landed in a tool family a visible skill's
 * file declares with `governs:`, and no read of that body is on the session
 * record. One steer line, once per session per skill.
 *
 * This is the timed alternative to refusing the call. It runs after the result
 * exists, it touches no result, and the only thing it can do is add a line to
 * the stream; every gating decision below can only make it quieter. The
 * suppression is the obligation record itself (the `informed` leg, beside the
 * `read` leg), not a parallel set, so the record that says what the session did
 * and the record that stops a second line are one row.
 *
 * The applied leg counts a failed call because a refusal would fire before the
 * tool ran and could not know the outcome; this line does not, because its
 * premise is a call that ran in a family the body governs.
 */
export function stepInform(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state: AutoInjectState,
  ev: ToolResultEvent,
): void {
  state.informMode ??= getSkillsInformMode();
  if (state.informMode !== "inform") return;
  if (!ev?.toolName) return;
  if (ev.isError) return;
  const family = toolFamilyToken(ev.toolName);
  if (!family) return;
  for (const skill of getCachedSkills()) {
    // The at-use line is an advertisement with a path: a body the prompt
    // deliberately hides from the model must not be named by it either.
    if (skill.disableModelInvocation) continue;
    if (!skill.families?.length || !skill.families.includes(family)) continue;
    const held = state.obligations.legs.get(skill.name);
    if (held?.read) continue; // the body is in context; the obligation is met
    // The body arrived first-class in this session's whisper: the line's
    // premise (a body whose file was never opened) is false, so it stays shut.
    if (state.fullBodies.has(skill.name)) continue;
    if (held?.informed) continue; // one line per session per skill
    const delivered = sendTrackedMessage(
      pi,
      {
        customType: "skills-inform",
        content: [{ type: "text" as const, text: formatInformPayload(skill.filePath, family) }],
        display: true,
        details: {
          [BRAID_INJECTED]: true,
          [BRAID_SOURCE]: "skills-auto-inject",
          skill: skill.name,
          family,
        },
      },
      { delivery: "park", deliverAs: "steer" },
      { type: "context", source: "skills-auto-inject" },
      // The module's own budget is the bound: one line per session per skill,
      // and only on a call in a family the body itself declares. A flood cap
      // would drop the line in exactly the call it exists for.
      { bypassFloodCap: true },
    );
    if (!delivered) {
      log.debug("[skills-auto-inject] at-use line suppressed before delivery; not counted");
      continue;
    }
    const legs = legsFor(state, skill.name);
    legs.informed = true;
    appendObligationRow(ctx, state, skill.name);
    // The line is a skill surface: the drift trigger stays quiet for its
    // window, because the pointer it exists to supply has just landed.
    noteDriftSurface(state.drift);
    log.info(`[skills-auto-inject] at-use line for "${skill.name}" (family ${family})`);
  }
}

/**
 * Fire the drift line when the work has moved into a new work area (the rule
 * and its bounds live in loading-guidance.ts, beside the floor text the line
 * points at). The floor is the catalog against the prompt that was in view;
 * a session now reading and writing elsewhere has its catalog in the prompt
 * and its task text elsewhere, and one line re-points at it.
 *
 * Guarded like the floor section itself: without read and list_skills there is
 * no catalog in the prompt to point at, so nothing fires.
 */
export function stepDrift(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state: AutoInjectState,
  ev: ToolResultEvent,
): void {
  const target = advanceDrift(
    state.drift,
    driftDirectoryFor(ev?.toolName, ev?.input?.path, ctx.cwd ?? ""),
  );
  if (!target) return;
  const toolNames = new Set(pi.getAllTools().map((t) => t.name));
  if (!toolNames.has("read") || !toolNames.has("list_skills")) {
    recordDriftDrop(state.drift);
    return;
  }
  const delivered = sendTrackedMessage(
    pi,
    {
      customType: "skills-drift",
      content: [
        { type: "text" as const, text: driftPayload(target, skillReadRoot(getCachedSkills())) },
      ],
      display: true,
      details: {
        [BRAID_INJECTED]: true,
        [BRAID_SOURCE]: "skills-auto-inject",
        directory: target,
      },
    },
    { delivery: "park", deliverAs: "steer" },
    { type: "context", source: "skills-auto-inject" },
    // The module's own budget is the bound (DRIFT_MAX_FIRES a session,
    // DRIFT_WINDOW_CALLS between fires), so a suppression cap must not drop
    // the line in a busy turn: that is exactly when the work is moving and
    // the floor's snapshot goes stale.
    { bypassFloodCap: true },
  );
  if (!delivered) {
    recordDriftDrop(state.drift);
    return;
  }
  recordDriftFire(state.drift, target);
  log.info(
    `[skills-auto-inject] drift line for ${target} (fire ${state.drift.fires}, call ${state.drift.calls})`,
  );
}
