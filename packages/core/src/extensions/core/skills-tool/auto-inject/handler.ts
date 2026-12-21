/**
 * Skills auto-inject — the extension wiring: event registration and the
 * before_agent_start suggestion path.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../../lib/core/logger.js";
import { sendTrackedMessage } from "../../../../lib/utils/injection-tracker.js";
import { BRAID_INJECTED, BRAID_SOURCE } from "../../../../lib/constants/injection-details.js";
import { SESSION_COMPACT, AGENT_SETTLED } from "../../../../lib/core/event-names.js";
import { getSessionProfile, recordSessionStart } from "../session-records.js";
import { rankSkills } from "../ranker.js";
import { noteDriftSurface } from "../loading-guidance.js";
import { recordSkillFullDelivery, recordSkillSuggestion } from "./adoption-stats.js";
import { getCachedSkills } from "./cached-skills.js";
import { LOADED_COOLDOWN_TURNS, MAX_ALSO_READ } from "./constants.js";
import {
  getDiscoveryState,
  noteBodyLanded,
  resolveDiscoveryMode,
  stepCompactionReload,
} from "./compaction.js";
import { noteObligationSuggested } from "./obligation.js";
import { filterAlsoRead, filterRanked } from "./ranking.js";
import { getState } from "./state.js";
import { detectSkillLoad, stepDrift, stepFamilyCalls, stepInform } from "./tool-result.js";
import type { ToolResultEvent } from "./tool-result.js";
import { formatWhisperContent, pickFullBodySkill } from "./whisper-content.js";

const log = createLogger("skills-auto-inject");

/**
 * Register the auto-inject handler on before_agent_start, the read-tool load
 * detector and the drift trigger on tool_result.
 *
 * Call this from the skills-tool extension factory, after registering
 * the list_skills tool.
 */
export function registerAutoInject(pi: ExtensionAPI): void {
  // Two jobs per tool result. The load detector runs first: a SKILL.md read
  // that just landed is a skill surface, and the drift guard must see it
  // before it decides whether to speak.
  pi.on("tool_result", (event: unknown, ctx: ExtensionContext) => {
    try {
      const ev = event as ToolResultEvent;
      const state = getState(ctx);
      if (detectSkillLoad(ev, ctx, state)) noteDriftSurface(state.drift);
      // A call in a declared family is the applied leg. It runs after the load
      // detector so a SKILL.md read of the very tool call in flight is already
      // on record when the family is looked up.
      stepFamilyCalls(ctx, state, ev);
      // The at-use line runs after both: it needs the read leg (a read in this
      // very result silences it) and it does not depend on the applied leg.
      stepInform(pi, ctx, state, ev);
      stepDrift(pi, ctx, state, ev);
    } catch {
      // best-effort — never break the tool loop over a counter or a whisper
    }
  });

  // Post-compaction the transcript can regain pi's stock skill catalog (the
  // section diff is computed against pi's own prompt options, not braid's
  // mutated ones). Recording that state change keeps the discovery surface
  // honest; stripping the block would mean mutating persisted session
  // entries — no sanctioned seam, not worth it.
  pi.on(SESSION_COMPACT, (event: unknown, ctx: ExtensionContext) => {
    try {
      const state = getDiscoveryState(ctx);
      state.compactions++;
      state.lastCompactionReason =
        typeof (event as { reason?: unknown })?.reason === "string"
          ? ((event as { reason: string }).reason as string)
          : undefined;
      state.pendingCatalogCheck = true;
      // A second reader of the same event: the discovery record asks what the
      // rebuilt system prompt carries, and this one asks which bodies it left
      // behind. The transcript is already compacted when the event lands.
      stepCompactionReload(pi, ctx);
    } catch {
      // best-effort
    }
  });

  // The rebuilt system message persists when the post-compaction run starts,
  // so the check runs at settle — after the run's entries are on disk.
  pi.on(AGENT_SETTLED, (_event: unknown, ctx: ExtensionContext) => {
    try {
      resolveDiscoveryMode(ctx);
    } catch {
      // best-effort
    }
  });

  pi.on("before_agent_start", async (event: unknown, ctx: ExtensionContext) => {
    try {
      // Once-per-session durable adoption record (the rollup denominator).
      recordSessionStart(ctx);
      const state = getState(ctx);
      state.currentTurn++;
      // Explicit-invocation-only skills are not advertised: pi hides them
      // from its prompt block, so the suggestion whisper must not put them
      // back in front of the model. The unfiltered cache still resolves an
      // explicit read in skillNameFromRead().
      const skills = getCachedSkills().filter((s) => !s.disableModelInvocation);

      const ev = event as {
        prompt?: string;
        systemPrompt?: string;
        systemPromptOptions?: { skills?: unknown[] };
      };
      const prompt = ev.prompt ?? "";
      if (!prompt.trim()) {
        return; // No user input to rank against
      }

      // One-shot profile hint: the first non-empty prompt of a session whose
      // configured profile carries a hint gets exactly one steer — the hint
      // text itself, byte-for-byte. Profiles without a hint and sessions
      // matching no profile get nothing; an empty first prompt defers the
      // fire to the next non-empty prompt, still once per session. Sent
      // before the keyword path so the hint reaches the agent even when the
      // skill cache is not populated yet.
      const profile = getSessionProfile(ctx);
      if (!state.hintSent && profile.hint) {
        state.hintSent = true;
        log.info(
          `[skills-auto-inject] profile hint whisper (profile "${profile.name}", first non-empty prompt)`,
        );
        sendTrackedMessage(
          pi,
          {
            customType: "skills-boot",
            content: [{ type: "text" as const, text: profile.hint }],
            display: true,
            details: {
              [BRAID_INJECTED]: true,
              [BRAID_SOURCE]: "skills-auto-inject",
            },
          },
          { delivery: "park", deliverAs: "steer" },
          { type: "context", source: "skills-auto-inject" },
        );
      }

      if (!skills.length) {
        return; // No skills loaded yet — nothing to suggest
      }

      // The relevance judgement is the ranker's, not this handler's: one
      // utility-model call per turn at most, answered from the session's memory
      // for a repeated prompt, silent with a recorded reason when no model or no
      // usable answer is available. A phrase match is never a fallback here.
      const answer = await rankSkills(ctx, prompt, skills);
      if (!answer.rows.length) return;

      // Delivery state is all this handler adds to the answer: cooldowns and the
      // slot budget, in the ranker's order.
      const byName = new Map(skills.map((s) => [s.name, s]));
      const rows = filterRanked(answer.rows, byName, state.injected, state.currentTurn);
      if (!rows.length) return;

      const names = rows.map((r) => r.skill.name);
      // Qualified entries beyond the slot budget stay visible as advisory read
      // pointers (name + why + path), so one whisper names several skills to
      // read without spending a slot or starting a cooldown.
      const alsoRows = filterAlsoRead(
        answer.rows,
        byName,
        state.injected,
        state.currentTurn,
        new Set(names),
        MAX_ALSO_READ,
      );
      const alsoNames = alsoRows.map((r) => r.skill.name);
      const pick = rows[0];
      const skillsToInject = rows.map((r) => r.skill);
      // The body tier is the pick's, and only while this session has not
      // already received that body: the decision is the session's, the render
      // is the formatter's.
      const content = formatWhisperContent(
        skillsToInject,
        pickFullBodySkill(skillsToInject, state.fullBodies),
        pick.why,
        alsoRows.map((r) => ({ name: r.skill.name, filePath: r.skill.filePath, why: r.why })),
      );
      const text = content.text;

      // Delivery first, bookkeeping second: a suggestion that a suppression
      // path drops must neither consume its cooldown slot nor move a counter.
      // See the module header for why the cap is bypassed here.
      const delivered = sendTrackedMessage(
        pi,
        {
          customType: "skills-suggestion",
          content: [{ type: "text" as const, text }],
          display: true,
          details: {
            [BRAID_INJECTED]: true,
            [BRAID_SOURCE]: "skills-auto-inject",
            skills: names,
            ...(alsoNames.length ? { also: alsoNames } : {}),
            pick: pick.skill.name,
            basis: answer.basis,
            ...(content.body ? { fullBody: content.body.name } : {}),
          },
        },
        { delivery: "park", deliverAs: "steer" },
        { type: "context", source: "skills-auto-inject" },
        { bypassFloodCap: true },
      );

      if (!delivered) {
        log.debug("[skills-auto-inject] suggestion suppressed before delivery; not counted");
        return;
      }

      log.info(
        `[skills-auto-inject] Suggesting ${names.join(", ")}` +
          (alsoNames.length ? ` (also: ${alsoNames.join(", ")})` : "") +
          ` (turn ${state.currentTurn}, ${answer.basis})`,
      );

      // A delivered suggestion is a skill surface: the drift trigger stays
      // quiet for its window, because the pointer the trigger exists to
      // supply has just landed.
      noteDriftSurface(state.drift);

      for (const item of rows) {
        state.injected.push({
          name: item.skill.name,
          turnNumber: state.currentTurn,
          filePath: item.skill.filePath,
        });
      }
      // Bound the history: an entry whose loaded cooldown fully expired can
      // no longer affect any cooldown or slot decision.
      state.injected = state.injected.filter(
        (i) =>
          state.currentTurn - i.turnNumber < LOADED_COOLDOWN_TURNS ||
          (i.loadedTurn !== undefined && state.currentTurn - i.loadedTurn < LOADED_COOLDOWN_TURNS),
      );

      // E3: per-skill suggestion counter — counts deliveries, not intent. The
      // also-read pointers are suggestions the whisper actually made, so they
      // share the counter and their conversion stays measurable.
      recordSkillSuggestion(ctx, [...names, ...alsoNames]);
      // The same delivery is an obligation leg: the body was offered here.
      noteObligationSuggested(ctx, names);
      // The body tier is counted BESIDE the suggestion, not instead of it, and
      // only now that the message is in the stream: the pair is what makes the
      // effect measurable from the store. The session set is written with it,
      // so the next match of the same skill is a pointer.
      if (content.body) {
        state.fullBodies.add(content.body.name);
        noteBodyLanded(ctx, state, content.body.name, pick.skill.filePath);
        recordSkillFullDelivery(ctx, content.body.name);
      }
    } catch (err) {
      log.debug(`[skills-auto-inject] Error in before_agent_start: ${err}`);
    }
  });
}
