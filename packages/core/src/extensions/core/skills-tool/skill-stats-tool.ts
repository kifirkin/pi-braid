/**
 * The `skill_stats` tool registration: per-session and all-time adoption
 * counters.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getSkillsInformMode } from "../../../lib/config/braid-settings.js";
import { getSkillStats, getDurableSkillStats, resolveDiscoveryMode } from "./auto-inject.js";
import { getRankerStats } from "./ranker.js";
import {
  getInformRate,
  getMonthlyAdoptionRollup,
  getObligationRate,
  getSessionApplicability,
  getSessionObligation,
  judgeSessionObligations,
} from "./session-records.js";

export function registerSkillStatsTool(pi: ExtensionAPI): void {
  // Per-skill usage counters (suggested / claimed / actual / loaded) for this
  // session, plus the durable all-time counters persisted in skills-usage.json
  // (getSkillsUsageFilePath).
  // `suggested` counts DELIVERED suggestions (the whisper was accepted by the
  // tracked send path); only a detected SKILL.md read counts as actual —
  // sessionHasSkillLoad gates on actual loads, and allTimeTotals sums the
  // durable store for a one-glance adoption figure. `claimed` is the
  // honor-system reply grade; nothing produces it today, and the counter
  // stays monotone so published numbers stay readable.
  // adoption_rate = sessions_with_≥1_skill_load / sessions (measured
  // monthly, bucketed by session profile name) — the actual counter feeds
  // it, and the monthly object below is computed from the durable
  // per-session record store (see session-records.ts).
  pi.registerTool({
    name: "skill_stats",
    exposure: "deferred",
    label: "Skill Stats",
    description:
      "Per-skill usage counters this session (suggested, claimed, actual); adoption feed.",
    parameters: Type.Object({}),
    execute: async (_id, _params, _signal, _onUpdate, ctx) => {
      const stats = getSkillStats(ctx);
      const allTime = getDurableSkillStats();
      // Detected reads are the primary signal: a session where the agent only
      // verbally claimed loads does not count as an adoption session.
      const actualAny = Object.values(stats).some((s) => s.actual > 0);
      const totals = { suggested: 0, loaded: 0, claimed: 0, actual: 0, reloads: 0 };
      let suggestedDelivered = 0;
      let suggestedMixed = 0;
      for (const s of Object.values(allTime)) {
        totals.suggested += s.suggested;
        totals.loaded += s.loaded;
        totals.claimed += s.claimed;
        totals.actual += s.actual;
        totals.reloads += s.reloads;
        if (s.epoch === "delivered") suggestedDelivered += s.suggested;
        else suggestedMixed += s.suggested;
      }
      const monthly = getMonthlyAdoptionRollup();
      const discovery = resolveDiscoveryMode(ctx);
      // The session's skill verdicts (read | ignored, plus the not-applicable
      // remainder of the census) from the durable record, never from memory:
      // the point of the record is that it outlives the turn that saw it.
      // Absent when the session wrote none — an older store, or a session that
      // never reached a task text — so an exhausted reader of the old counters
      // keeps byte-identical output. Only the verdict classes are summarized in
      // details; the full evidence stays in the text payload.
      const recorded = getSessionApplicability(ctx);
      const applicability = recorded
        ? {
            taskChars: recorded.taskChars,
            evaluated: recorded.evaluated,
            undeclared: recorded.undeclared,
            classes: recorded.classes,
            verdicts: recorded.verdicts,
            updatedAt: recorded.updatedAt,
          }
        : undefined;
      // The session's obligation legs and its boolean: what the session did
      // with the bodies whose conditions held. Absent when the session has no
      // leg row, so a store this build never wrote to reads byte for byte as
      // it did before (the same rule the applicability block above follows).
      const legRecord = getSessionObligation(ctx);
      const judgement = judgeSessionObligations(recorded, legRecord);
      const obligations =
        judgement && legRecord && legRecord.skills.length
          ? {
              allSatisfied: judgement.allSatisfied,
              obligations: judgement.obligations,
              skills: judgement.skills,
            }
          : undefined;
      // Both rates over one population, or absent while the store carries no
      // obligation row at all: a build that predates the leg reads the same
      // sessions and must see the same payload.
      const obligationRate = getObligationRate();
      // The at-use line's counters, folded from the same store as the channel
      // arm beside them. Absent when the mode is off and no row was ever
      // written, so a reader of a pre-inform store is unchanged.
      const informRate = getInformRate();
      const informMode = getSkillsInformMode();
      const inform =
        informMode !== "off" || informRate ? { mode: informMode, ...informRate } : undefined;
      // The ranker's own counters: the call rate, the cache's hit rate and the
      // failure rate, which is what separates "nothing applied" from "nothing
      // ran" without reading a log. Always present, so a session with no call
      // reads as zeros rather than as a missing field.
      const ranker = getRankerStats(ctx);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                sessionHasSkillLoad: actualAny,
                skills: stats,
                allTime,
                allTimeTotals: {
                  ...totals,
                  // suggested sums BOTH regimes; suggestedDelivered counts
                  // only delivered-regime increments, suggestedMixed may
                  // include pre-delivery-regime inflation. Only a
                  // "delivered" epoch means the suggested number is clean.
                  suggestedDelivered,
                  suggestedMixed,
                  suggestedEpoch: suggestedMixed === 0 ? "delivered" : "mixed",
                },
                monthly,
                ...(applicability ? { applicability } : {}),
                ...(obligations ? { obligations } : {}),
                ...(obligationRate ? { obligationRate } : {}),
                ...(inform ? { inform } : {}),
                ranker,
                discovery: {
                  // Whether the stock skill catalog sits in the persisted
                  // transcript (it re-enters via pi's post-compaction
                  // section rebuild; braid suppresses it per-turn).
                  catalog: discovery.stockCatalogSeen ? "rebuilt" : "suppressed",
                  lastCompactionReason: discovery.lastCompactionReason,
                  checkedAt: discovery.checkedAt,
                  compactions: discovery.compactions,
                },
              },
              null,
              2,
            ),
          },
        ],
        details: {
          sessionHasSkillLoad: actualAny,
          trackedSkills: Object.keys(stats).length,
          allTimeSkills: Object.keys(allTime).length,
          allTimeTotals: { ...totals, suggestedDelivered, suggestedMixed },
          monthly,
          ...(applicability ? { applicability: applicability.classes } : {}),
          ...(obligations
            ? {
                obligations: {
                  allSatisfied: obligations.allSatisfied,
                  count: obligations.obligations,
                },
              }
            : {}),
          ...(obligationRate ? { obligationRate } : {}),
          ...(inform
            ? {
                inform: {
                  mode: informMode,
                  informs: informRate?.informs ?? 0,
                  readFollowed: informRate?.readFollowed ?? 0,
                  conversion: informRate?.conversion ?? 0,
                  verdict: informRate?.verdict ?? "undecided",
                },
              }
            : {}),
          ranker,
        },
      };
    },
  });
}
