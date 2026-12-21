/**
 * Skills Auto-Injection — relevant skill suggestion via steer whisper.
 *
 * Agenda:
 *   Instead of requiring the agent to discover skills via `list_skills` tool,
 *   proactively detect when a skill is relevant to the current task and inject
 *   a suggestion via the steer whisper pattern.
 *
 * Design:
 *   1. Relevance detection is a utility-model call (see ranker.ts), not a
 *      phrase match: the prompt is ranked against `name — first sentence` rows
 *      of the visible catalog, and the answer names at most three skills with
 *      one clause each. A table of authored phrases cannot decide relevance
 *      for a prompt written in a script the table does not carry, so nothing
 *      here consults a phrase, and no phrase match is kept as a fallback: with
 *      no model, or no usable answer, the whisper is silent and one line names
 *      the reason. One call per turn at most, none for a prompt too short to
 *      name work, and the session's own answer for a repeated prompt.
 *   1b. Delivery state, not relevance: the ranker's order is kept as answered.
 *      What this module adds is what a model cannot know — the per-skill
 *      cooldown below and the slot budget — never a second scoring pass.
 *      The scorer that ranks the `list_skills` catalog read (matchSkill,
 *      scoreSkill, rankSkillsDeterministic) lives here too and is read by that
 *      tool only; nothing in the whisper path reaches it.
 *   2. Session-scoped state: track which skills were injected on which turn.
 *      Cooldown is per-skill on top of the global floor: an injected skill
 *      cools down at least COOLDOWN_TURNS, and once it was actually loaded
 *      (detected read) it cools down LOADED_COOLDOWN_TURNS — re-suggesting
 *      a skill that is already in context is noise.
 *   3. Slot management: at most MAX_INJECTED skills hold a slot. A loaded
 *      skill releases its slot — it is in the agent's context now. A slot
 *      whose skill was never loaded stays held until its entry ages out of
 *      the cooldown history: measured over the recorded suggestion corpus,
 *      every recycling variant (score-margin eviction, windowed slots, a
 *      third slot) admits fills that convert far below the incumbent rate,
 *      so the cap deliberately throttles. Injection history is pruned once
 *      every cooldown window it can influence has expired.
 *   4. Injection: sendTrackedMessage with deliverAs: "steer", triggerTurn: false,
 *      bypassing the per-turn whisper cap. The steer whisper is non-blocking
 *      (the agent reads it but does not pause its turn loop). The bypass is
 *      the module's delivery guarantee: this whisper is the only channel that
 *      can surface a matching skill, it is bounded by the module's own budget
 *      (COOLDOWN_TURNS, MAX_INJECTED, one send per turn), and the
 *      once-per-session hygiene whisper is delivered earlier in the same
 *      before_agent_start at the same priority, so without the bypass the
 *      cap would drop the suggestion exactly in the turn where a skill is
 *      most likely to match.
 *      `sendTrackedMessage` reports whether the message was accepted; a
 *      suppressed suggestion is neither sent nor counted.
 *   5. Content delivery, two tiers: the best-ranked match arrives WHOLE —
 *      its SKILL.md body (frontmatter stripped) as the whisper's first-class
 *      payload, up to FULL_BODY_MAX_CHARS, the file named and the remainder
 *      pointed at when the body exceeds the cap. Every lower rank stays on
 *      the pointer tier: a bounded excerpt (≤ MAX_EXCERPT_CHARS) plus an
 *      explicit read pointer. One body per whisper and one per skill per
 *      session — a skill whose body already landed is a pointer when it
 *      matches again. Best-effort: an unreadable file stays on the pointer
 *      tier, because a body that never arrived is not delivered.
 *   6. No reply ritual: the whisper names the SKILL.md path and stops there —
 *      a read is the conversion signal where a read is still needed, and the
 *      solicited one-line reply is honored 2% of the time (channel noise, not
 *      information).
 *   7. Adoption counter: per-skill `suggested`/`loaded`/`fullBody` counters,
 *      incremented on delivery, on load, and on a first-class body delivery
 *      respectively, surfaced by the `skill_stats` tool. `fullBody` counts
 *      deliveries the whisper carried whole (or capped) rather than as an
 *      excerpt, so the effect of the body tier is separable from the count
 *      of pointers; both move for the same message, so their difference is
 *      the pointer-only share. `suggested` counts DELIVERED suggestions: the
 *      counter increments only after `sendTrackedMessage` reports the whisper
 *      was accepted, so the number measures the suggestion channel rather
 *      than the intent to use it. A load has two evidence grades — a verbal
 *      claim (the LOADED
 *      probe reply, an honor-system grade the whisper does not solicit; the
 *      counter stays monotone for the store's series) and a detected actual
 *      load (SKILL.md read seen by the tool_result read-detector; failed
 *      reads are skipped — an error result is not a load). Both increment
 *      `loaded`, so the all-time series stays continuous;
 *      `claimed`/`actual` record which trigger fired, and the detected read
 *      is the primary signal — sessionHasSkillLoad gates on actual loads
 *      only. Durable store rows carry an `epoch` marking which counting
 *      regime their `suggested` number mixes (rows written before the
 *      delivered-only regime normalize to "mixed": inflated, not comparable
 *      to delivered-regime counts), and rows written before the
 *      claimed/actual split normalize with actual = loaded, claimed = 0.
 *   8. Discovery record: after a compaction, pi's section rebuild can put
 *      the stock skill catalog back into the persisted transcript (braid
 *      suppresses it per-turn, but the post-compaction diff runs against
 *      pi's own options). The module records whether the catalog is present
 *      and surfaces the state through skill_stats instead of mutating the
 *      transcript.
 *   9. Best-effort: failures are non-fatal, logged at debug level.
 *  10. Drift trigger: the visible catalog in the prompt is a snapshot of the
 *      work's directory, not of the session. When the path-taking tools
 *      accumulate entries in a new work area, one steer line re-points at the
 *      catalog (at most DRIFT_MAX_FIRES a session, DRIFT_WINDOW_CALLS apart,
 *      and never within that window of a suggestion or a SKILL.md read). The
 *      rule and its bounds live in loading-guidance.ts beside the floor text
 *      the line points at; this module only wires them to tool results.
 *  11. Compaction reload line: a body that arrived this session (a detected
 *      read, or a whisper delivery that carried it whole) is remembered with
 *      the file it came from. A compaction asks, per skill, whether the model's
 *      active context still carries that body; one that does not gets a single
 *      steer line naming the skill and its file, once per skill per session,
 *      and moves the durable `reloads` counter. Both refusals are deliberate:
 *      a body still in context says nothing, and a body already named is not
 *      named again, because a second compaction that finds the same gap
 *      describes the same loss. The check reads the projection pi hands the
 *      model, so an offloaded or summarized-away result counts as gone.
 *  12. At-use inform (`braid.skills.inform`, default off): a COMPLETED call in
 *      a family a visible skill's file declares with `governs:` and no read of
 *      that body on the session record gets one steer line naming the file and
 *      the obligation. Once per session per skill, suppressed by the same
 *      obligation record the legs already write (the `informed` leg). It
 *      observes a call that already ran and can only add a line: no refusal,
 *      no delay, and no rewrite of the result it arrives after. This is the
 *      timed alternative to refusing the call, and the difference is the whole
 *      point of it.
 *
 * Structure matches the existing steer whisper pattern used by topic-drift,
 * turn-outcome, compaction-retry, context-lifecycle, and others.
 *
 * Integration:
 * Registered in skills-tool/index.ts extension factory.
 * Consumes the module-level skill cache populated by prompt-builder's
 * before_agent_start handler.
 */

// The implementation is split across ./auto-inject/; this module re-exports its surface.

export {
  COMMON_KEYWORD_DF,
  COOLDOWN_TURNS,
  FULL_BODY_MAX_CHARS,
  LOADED_COOLDOWN_TURNS,
  MAX_ALSO_READ,
  MAX_EXCERPT_CHARS,
  MAX_INJECTED,
  MIN_NON_NAME_SIGNALS,
  PROCESS_VOCABULARY,
  isProcessPhrase,
} from "./auto-inject/constants.js";
export type { InjectedSkill } from "./auto-inject/state.js";
export type { CachedSkill } from "./auto-inject/cached-skills.js";
export {
  getCachedVisibleSkills,
  skillNameFromRead,
  updateSkillCache,
} from "./auto-inject/cached-skills.js";
export { extractKeywords, stemKeyword } from "./auto-inject/keywords.js";
export type { MatchTerm, RelevanceReason, ScoredSkill, SkillMatch } from "./auto-inject/scoring.js";
export {
  compareScored,
  corpusKeywordFrequency,
  matchSkill,
  scoreSkill,
  skillCorpusDocument,
} from "./auto-inject/scoring.js";
export type { DeterministicRanking, RankedSkill, RankingBasis } from "./auto-inject/ranking.js";
export {
  RANK_MARGIN_THRESHOLD,
  RANK_SHORT_TASK_CHARS,
  filterAlsoRead,
  filterRanked,
  rankSkillsDeterministic,
} from "./auto-inject/ranking.js";
export type {
  AlsoReadSkill,
  DeliveredBody,
  SkillBody,
  WhisperContent,
} from "./auto-inject/whisper-content.js";
export {
  cutSkillBody,
  extractSkillExcerpt,
  formatWhisper,
  formatWhisperContent,
  pickFullBodySkill,
  readSkillBody,
  readSkillExcerpt,
  stripSkillFrontmatter,
} from "./auto-inject/whisper-content.js";
export type {
  DurableSkillStats,
  SkillStats,
  SuggestedEpoch,
} from "./auto-inject/adoption-stats.js";
export {
  getDurableSkillStats,
  getSkillStats,
  recordSkillClaim,
  recordSkillFullDelivery,
  recordSkillLoad,
  recordSkillReload,
  recordSkillReturned,
  recordSkillSuggestion,
} from "./auto-inject/adoption-stats.js";
export {
  RELOAD_SIGNATURE_CHARS,
  bodySignature,
  formatReloadPayload,
  formatReturnedBody,
  resolveDiscoveryMode,
} from "./auto-inject/compaction.js";
export { noteObligationListed, noteObligationSuggested } from "./auto-inject/obligation.js";
export { formatInformPayload } from "./auto-inject/tool-result.js";
export { registerAutoInject } from "./auto-inject/handler.js";
