import { deliverPastInsights } from "../../../lib/memory/past-insights.js";
import { getCognitiveMemory } from "../../../lib/memory/index.js";
import {
  registerSessionStartHandler,
  SessionPhase,
} from "../../../lib/state/session-start-queue.js";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { RESOURCES_DISCOVER, AGENT_SETTLED } from "../../../lib/core/event-names.js";
import { gatherContextState, contextSection } from "./context-section.js";
import { deliverActiveSpecs } from "../../../lib/cognitive/openspec.js";
import { deliverRelevantHints } from "../../../lib/cognitive/hints.js";
import { deliverAwarenessWhisper, type AwarenessCounts } from "./awareness-whisper.js";
import { getContextUsage } from "../../../lib/detection/context-tiers.js";
import { readTelegramPollerLiveness } from "../../../lib/state/telegram-poller-liveness.js";
import type { PromptSection } from "./section.js";
import { simpleSection, composeSections, composeSectionMap } from "./section.js";
import { recordPromptParts, type PromptPart } from "./prompt-parts.js";
import { piReferenceSection } from "./pi-reference-section.js";
import { customSectionsFrom } from "./custom-sections.js";
import { publishPromptSections } from "./section-publish.js";
import { toolPipelineLines } from "./tool-pipelines.js";
import {
  getCatalogFirstSentence,
  getToolsGuidanceCompact,
} from "../../../lib/config/braid-settings.js";
import {
  IDENTITY_INTRO,
  DISCOVERY,
  WORK_ETHIC,
  REPAIR_DISCIPLINE,
  DELEGATION,
  SELF_MANAGEMENT,
  COMMUNICATION,
  EPISTEMIC_STANCE,
  SELF_AUDIT,
  PHILOSOPHY,
} from "./identity.js";
import { surfaceDisciplineSection } from "./surface-discipline-section.js";
import { registerCodemodeCompact } from "./codemode-compact.js";
import { skillsLoadingText } from "../skills-tool/loading-guidance.js";
import { resetProjectDocsSectionCache } from "./project-docs-section.js";
import { setCachedSkills } from "../skills-tool/index.js";
import { getCachedVisibleSkills } from "../skills-tool/auto-inject.js";
import { reconstructMemorySection, resetMemorySectionCache } from "./memory-section.js";
import { preferenceSections } from "./preferences-section.js";
import {
  getPromptState,
  datetimeRefreshDecision,
  DATETIME_REFRESH_INTERVAL_MS,
} from "./prompt-state.js";
import { guidelinesSection } from "./guidelines-section.js";
import { toolsSection } from "./tools-section.js";
import { projectContextSection } from "./project-context-section.js";
import { gatherInstanceData, renderCompactInstance } from "./instance-composition.js";
import { sendTrackedMessage } from "../../../lib/utils/injection-tracker.js";
import { formatLocalTime } from "../../../lib/utils/local-time.js";
import { flushRecoveredFires } from "../../../extensions/scheduling/timer/wake-retry.js";
// Persisted-timer recovery lives in the timer module: the owning-session
// invariant is the shared store's, not this caller's. This file only wires
// the sweep into the turn start and re-exports the surface for the tests.
import {
  recoverPersistedTimers,
  dedupPersistedTimers,
  hasLiveEquivalent,
} from "../../../extensions/scheduling/timer/recovery.js";
import { createLogger } from "../../../lib/core/logger.js";

const log = createLogger("prompt-builder/timer");

/**
 * Prompt Builder - Reconstruction from Structured Data
 *
 * No fragile string extraction. Everything built from APIs and fixed templates.
 * Only pi-braid additions (identity framings, discovery stance, tool
 * pipelines, guidelines) are custom.
 *
 * Sections built from structured data:
 * - Tools: pi.getAllTools() (with promptSnippet)
 * - Skills: counts + base dirs from event.systemPromptOptions.skills (the
 *   fully resolved list pi built via its package manager -- includes user,
 *   project, AND package skills). The catalog itself is not rendered in the
 *   prompt: the list_skills tool serves it on demand (setCachedSkills).
 *   The once-per-session awareness whisper carries context token counts,
 *   not skill counts.
 *   Canonical pattern from pi's own docs: extensions should not re-discover
 *   skills; they should reformat what pi already loaded.
 * - Project docs: reconstructProjectDocsSection() renders AGENTS.md /
 *   CLAUDE.md files from loadProjectContextFiles() as plain-text pointer
 *   lines (`- <basename> at <path>`, no XML wrapper -- pointer-only, agent
 *   reads full content on demand). Mirrors the skills model. Prevents
 *   pattern-matching against stale doc references.
 * - pi docs pointer: a static pointer to the pi-reference skill
 *   (pi-reference-section.ts); the skill owns pi's docs index, so the prompt
 *   does not re-send the path list.
 * - Guidelines: fixed template based on tool availability
 * - Instance line: version, cwd, session — computed directly
 *
 * Sections re-implemented locally:
 * - Identity: Braid agent identity (smart-mix: persona + native pattern +
 *   generalist; the framings exported by identity.ts: identity blocks,
 *   skills-loading directive, discovery stance)
 * - L1 environmental state (session stats, context usage, session health)
 *
 * Design stance: identity framing beats explicit directives; no
 * latent-behavior activation in the prompt (latent activation runs at
 * runtime via `latent-activator`).
 *
 * Publication: the stable group is published as `customPrompt` (pi renders it
 * as the untagged preamble and suppresses its native preamble, tools, rules,
 * and docs) and the turn-to-turn text as named `sections` entries that pi diffs
 * against the transcript individually. See section-publish.ts.
 */

import { getSessionIdSafe } from "../../../lib/state/extension-state.js";

/**
 * The identity seat join, exported as a pure function: the handler's REAL
 * section list for the main identity block. The structural pin test imports
 * this from the built handler, so its seat/verbatim assertions exercise the
 * production composition instead of a hand-mirror. No behavior change: the
 * handler below builds the identical simpleSection through this function.
 */
export function identitySection(): PromptSection {
  return simpleSection(
    "identity",
    [
      IDENTITY_INTRO,
      WORK_ETHIC,
      REPAIR_DISCIPLINE,
      DELEGATION,
      SELF_MANAGEMENT,
      COMMUNICATION,
    ].join("\n\n"),
  );
}

import { createPromptInspectTool } from "./inspect.js";
import { createSystemInfoTool } from "./system-info-tool.js";
import { trimProviderTools } from "./tool-description-trim.js";

export default function promptBuilderExtension(pi: ExtensionAPI) {
  pi.registerTool(createPromptInspectTool());
  pi.registerTool(createSystemInfoTool(pi));
  // Fallback flush for recovered persisted fires. The timer extension's
  // agent_settled handler is the primary flush point; this listener keeps the
  // deferral correct even if the timer extension is disabled. Both are safe
  // to run twice: takeRecoveredFires() drains (second call sees an empty
  // queue) and onAgentSettled() is idempotent. The current session id scopes
  // the flush, so a parked fire owned by another session sharing this project
  // store is left parked rather than delivered here.
  pi.on(AGENT_SETTLED, (_event, ctx) => flushRecoveredFires(pi, ctx, getSessionIdSafe(ctx)));
  // Third-party tool-description trim: the
  // provider payload tools channel — the only official interception point
  // for registered descriptions (mechanism note in tool-description-trim.ts).
  // Returns undefined when nothing changed (runner keeps the payload).
  pi.on("before_provider_request", (event) => trimProviderTools(event.payload));
  // Codemode section compaction (braid.prompt.codemodeCompact, default OFF):
  // in only mode the section restates every hidden tool as a full declaration.
  // Runs at the request seam: pi's codemode handler writes the section in its
  // own before_agent_start handler and the order between handlers follows
  // extension load order, which is not a contract (see codemode-compact.ts).
  registerCodemodeCompact(pi);

  // Context: tools, skills, memories, runtime extensions, project docs, memory
  // Fetched once per session, cached afterwards (session-scoped state).
  // Uses registerSessionStartHandler so the state is available before the
  // first prompt is built.
  registerSessionStartHandler(pi, SessionPhase.MemoryState, async (_event, ctx) => {
    // getPromptState() lazily initializes the state entry; the result is
    // intentionally unused here (no enforcement_signals listener).
    const _ps = getPromptState(ctx);
  });

  // resources_discover: invalidate skills, project-docs, memory caches
  // When resources are re-discovered (e.g. /reload, or session replacement),
  // pi re-resolves skills and project context. We invalidate our format
  // caches so the next before_agent_start renders with the new sets. The
  // memory section also invalidates so a freshly-written episode surfaces
  // in the next turn's pointer block.
  pi.on(RESOURCES_DISCOVER, async (_event, ctx) => {
    resetProjectDocsSectionCache(ctx);
    resetMemorySectionCache(ctx);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    // Fire any persisted timers that expired during a process gap (e.g. /reload).
    // Owning-session scoped: the store is shared per project CWD, so recovery
    // must never deliver another session's records into this process.
    recoverPersistedTimers(pi, getSessionIdSafe(ctx));

    const ps = getPromptState(ctx);
    const cwd = ctx.cwd;
    const allTools = pi.getAllTools();
    const activeToolNames = pi.getActiveTools() ?? allTools.map((t) => t.name);
    const tools =
      activeToolNames.length > 0
        ? allTools.filter((t) => activeToolNames.includes(t.name))
        : allTools;
    const toolNames = tools.map((t) => t.name);
    const hasRead = toolNames.includes("read");
    const hasListSkills = toolNames.includes("list_skills");

    // Fresh clock: 30-min datetime drift guard. The system prompt stamps
    // the datetime once at session start; long sessions run on a stale
    // clock. See datetimeRefreshDecision() for the exact contract.
    const nowMs = Date.now();
    const refresh = datetimeRefreshDecision(ps.lastDatetimeAnchorAt, nowMs);
    ps.lastDatetimeAnchorAt = refresh.newAnchor;
    if (refresh.inject) {
      try {
        sendTrackedMessage(
          pi,
          {
            customType: "datetime-refresh",
            display: true,
            content: [
              {
                type: "text" as const,
                text: `Datetime refresh: ${formatLocalTime(new Date(), true)} — mid-session clock anchor (last anchor >30 min ago).`,
              },
            ],
          },
          { delivery: "park", deliverAs: "steer" },
          { type: "context", source: "prompt-builder/datetime" },
        );
      } catch (err) {
        log.debug(`datetime drift-guard whisper failed (non-fatal): ${String(err)}`);
      }
    }

    const contextData = await gatherContextState(pi, ctx);
    const context = contextSection(contextData);

    // Live resource counts (skills / memories), computed once so the
    // instance line reports the same values.
    const skills = event.systemPromptOptions?.skills ?? [];
    // Cache skills for the list_skills tool (on-demand discovery).
    setCachedSkills(skills);
    // Extract unique base directories from loaded skill file paths so the
    // Instance block can show where skills are loaded from (not just the count).
    const skillDirs = [...new Set(skills.map((s) => s.baseDir).filter(Boolean))];
    let memoryCount = 0;
    try {
      const memory = getCognitiveMemory();
      try {
        await memory.init();
      } catch {
        /* already init'd or non-fatal */
      }
      // getAll(limit) slices the in-memory store, so a small limit turned the
      // rendered memory count into a floor of 3. The instance line reports a
      // true count: ask for the whole store.
      memoryCount = memory.getAll(Number.MAX_SAFE_INTEGER).length;
    } catch {
      /* memory unavailable - non-fatal */
    }

    // 5. Supplemental context (past insights, hints, OpenSpec specs,
    //    awareness) -> offloaded to steer whispers (once per session).
    //    Avoids per-turn disk I/O and system prompt bloat for context the
    //    agent can re-load via `read` if needed.
    if (!ps.insightsSent) {
      // Claim the slot synchronously, before the first await below: two prompt
      // builds that overlap would otherwise both read the flag unset while the
      // deliveries are in flight, and every once-per-session whisper goes out
      // twice. The claim is one read-and-write with no await between, so a
      // second build either sees the claim or arrives after the deliveries
      // settled - the window is closed, not narrowed.
      ps.insightsSent = true;
      // Once-per-session context-hygiene whisper: the awareness catalog's
      // live token-delta signal — tokens in context + tokens added since
      // the previous emission's baseline. Usage comes from the same
      // duck-typed accessor context-section.ts uses (getContextUsage); the
      // since-baseline delta is tracked inside the whisper module. The TG
      // row is gated by the poller liveness registry
      // (lib/state/telegram-poller-liveness.ts): running → live,
      // stopped/absent-probe → hedged row.
      const usage = getContextUsage(ctx);
      const pollerLiveness = readTelegramPollerLiveness();
      const awarenessCounts: AwarenessCounts = {
        tokensInContext: usage?.tokens ?? 0,
        contextToolCount: pi.getAllTools().filter((t) => t.name.startsWith("context_")).length,
        telegramInbound:
          pollerLiveness === "running" ? "live" : pollerLiveness === "stopped" ? "off" : "unknown",
      };
      // Run in parallel - each delivery is independent and best-effort.
      // allSettled ensures one failure doesn't block the others.
      await Promise.allSettled([
        deliverPastInsights(cwd, pi, ctx),
        deliverRelevantHints(cwd, pi, ctx),
        deliverActiveSpecs(cwd, pi, ctx),
        deliverAwarenessWhisper(pi, ctx, awarenessCounts),
      ]);
    }

    // Build the prompt as a flat list of sections. Every section is a
    // `PromptSection`; the top-level handler never touches raw strings
    // or arrays of strings.
    // Instance: compact one-line orientation (build + install root, model,
    // PID, session, resource counts); full data stays in the system_info
    // tool. The block carries process-stable facts only: the system prompt
    // is a cached prefix, so a field that changes between turns (a clock,
    // elapsed time, turn or tool counters, context size) would invalidate
    // that prefix on every request and cost more than the field is worth.
    const instanceData = await gatherInstanceData(pi, ctx, {
      skillCount: skills.length,
      skillDirs,
      skills: skills.map((s) => ({
        name: s.name,
        filePath: s.filePath,
        baseDir: s.baseDir,
      })),
      memoryCount,
    });
    const compactInstanceLine = renderCompactInstance(instanceData);
    // Discovery & exploration stance. Guarded by tool availability: each
    // line only appears when its tools exist; the stance paragraph is
    // unconditional. Placed after guidelines, before tools — a stance, not
    // a tool inventory.
    const discoveryLines = DISCOVERY.filter(
      (line) => line.guard.length === 0 || line.guard.some((t) => toolNames.includes(t)),
    ).map((line) => line.text);

    // Tool-usage pipelines. Guarded multi-tool sequences per task domain;
    // every pipeline renders only when all its guard tools are active (tool
    // profiles can reduce the active set). Section skipped entirely when
    // nothing qualifies.
    const pipelineLines = toolPipelineLines(toolNames);

    const stableSections: PromptSection[] = [
      // 1. Identity: three seats — the main block, the surface-discipline
      //    block (its own section file), and the identity-core block.
      //    Rendered order: COMMUNICATION → SURFACE_DISCIPLINE →
      //    EPISTEMIC_STANCE.
      identitySection(),
      surfaceDisciplineSection(),
      simpleSection("identity-core", [EPISTEMIC_STANCE, SELF_AUDIT, PHILOSOPHY].join("\n\n")),

      // 2. Standing owner preferences, per surface this session can reach.
      //    A rule's surface is in play when the tool set says so; a rule filed
      //    for a surface that is not in play renders nothing. Unbound rules
      //    render in one labelled block (the section composes that itself).
      ...preferenceSections(toolNames).sections,

      // 3. Skills floor (before guidelines, before tools).
      //    Owned by the skills-tool module (loading-guidance.ts) and rendered
      //    here: the visible catalog itself, one row per skill, plus the
      //    read rule and the mechanical trigger. Guarded by read AND
      //    list_skills availability — the rule instructs a full-file read and
      //    the trigger names the catalog, so both tools must be present. The
      //    rows and the read root come from the live cache (setCachedSkills
      //    above); an empty catalog renders no section at all.
      ...(hasRead && hasListSkills
        ? [
            simpleSection(
              "skills-loading",
              skillsLoadingText(toolNames, getCachedVisibleSkills(), getCatalogFirstSentence()),
            ),
          ]
        : []),

      // 4. Guidelines (before tools, pi-core native pattern).
      //    Order: file tools → communication → context navigation.
      guidelinesSection(toolNames),

      // 5. Discovery & exploration stance (after guidelines, before tools).
      ...(discoveryLines.length > 0
        ? [simpleSection("discovery", discoveryLines.join("\n\n"))]
        : []),

      // 6. Tool-usage pipelines (after discovery, before resources/tools).
      //      Per-domain sequences: when to use, the order, the closing outcome.
      //      Context management is intentionally absent — already covered by
      //      contextNavigationGuidelines above (dedup contract).
      ...(pipelineLines.length > 0 ? [simpleSection("pipelines", pipelineLines.join("\n\n"))] : []),
    ];

    // Available tools, then the pi docs pointer (the pi-reference skill
    //    owns pi's docs index; see pi-reference-section.ts).
    stableSections.push(toolsSection(tools, getToolsGuidanceCompact()));
    stableSections.push(piReferenceSection());

    // Unified context block (project-docs + memory + runtime context).
    //    No heading — plain text, like the rest of the prompt.
    const contextFragments = [
      ...(hasRead ? [await (await projectContextSection(cwd, ctx)).render()] : []),
      ...(hasRead ? [await reconstructMemorySection(ctx)] : []),
      await context.render(),
    ].filter((s) => s && s.trim() !== "");
    const contextBlock = contextFragments.join("\n\n");

    // Instance last: environment orientation is final — the agent reads
    // top-down, and the top region carries identity and guidance. Full
    // environment data remains in the system_info tool. Both this and the
    // context block are published as named sections, so a changed line
    // re-sends that section instead of the whole prompt.

    // Caller-supplied sections (SDK hosts) and appendSystemPrompt from
    //     pi-native. Both preserve outside content; both ride the dedup set,
    //     so content matching a section above is silently dropped. Read here,
    //     before publishPromptSections replaces the options map with braid's
    //     own sections.
    stableSections.push(...customSectionsFrom(event.systemPromptOptions));
    const appendPrompt = event.systemPromptOptions?.appendSystemPrompt;
    if (appendPrompt) {
      stableSections.push(simpleSection("append", appendPrompt));
    }

    const dedupSet = new Set<string>();
    // Attribution ledger: every kept section reports its rendered length so the
    // prefix can be read by section instead of as one opaque `preamble`.
    const parts: PromptPart[] = [];
    const stablePrompt = await composeSections(stableSections, "\n\n", dedupSet, (name, chars) =>
      parts.push({ name, chars, group: "stable" }),
    );
    const volatileSections = await composeSectionMap(
      [simpleSection("context", contextBlock), simpleSection("instance", compactInstanceLine)],
      dedupSet,
      (name, chars) => parts.push({ name, chars, group: "volatile" }),
    );
    recordPromptParts(pi, parts, stablePrompt.length);
    // Persist through pi's section seam so the session file (and /export)
    // carries the actual prompt text, section by section, and the provider
    // cache only loses the sections that changed.
    publishPromptSections(event.systemPromptOptions, stablePrompt, volatileSections);
  });
}

export { gatherContextState, contextSection };
// Datetime refresh re-export: the fixture test imports both through
// this entry path alongside the section surfaces.
export { DATETIME_REFRESH_INTERVAL_MS, datetimeRefreshDecision };
// Timer recovery re-export: test-timer-recovery.mjs and
// test-timer-wake-retry.mjs import through this path; owning-session
// scoping is the shared store's invariant (scheduling/timer/recovery.ts).
export { recoverPersistedTimers, dedupPersistedTimers, hasLiveEquivalent };
