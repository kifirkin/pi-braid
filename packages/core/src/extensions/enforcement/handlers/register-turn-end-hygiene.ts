/**
 * register-turn-end-hygiene - Context usage nudges and deferred hygiene on turn_end.
 *
 * Fires on turn_end to measure live usage, re-arm the nudge ladder and emit one
 * progressive context nudge per rung. It NEVER calls ctx.compact() directly or
 * inside a bare setTimeout(0): manual ctx.compact() calls AgentSession.compact()
 * which aborts the active agent run, and turn_end returns before pi-core polls
 * its steering queue so a queued steer would be aborted mid-turn.
 *
 * When native compaction is enabled (compaction.enabled=true, default), pi-core
 * native threshold/overflow compaction and contextAutoCompact own automatic
 * compaction and this handler emits nudges only. When native compaction is
 * explicitly disabled and an act arm is reached, the summarizing act is queued
 * through the shared idle-guarded compaction scheduler
 * (`requestCompactionWhenIdle`), which fires only when `ctx.isIdle()` is true
 * and no tool calls or compactions are active.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SettingsManager, getAgentDir } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { execSync } from "node:child_process";
import { createLogger } from "../../../lib/core/logger.js";
import { registerTurnEndHandler } from "../../../lib/events/turn-end-coordinator.js";
import { turnBoundaryMayAbortRun } from "../../../lib/events/turn-boundary.js";
import { sendEnforcementWhisper } from "../whisper.js";
import { getState } from "../state.js";
import { fileMutationQueue } from "../../../lib/utils/file-mutation-queue.js";
import { braidDir } from "../../../lib/config/braid-paths.js";
import { projectSlugFromCwd } from "../../memory/scratchpad/persistence.js";
import { flushPendingScratchpadWrites } from "../../memory/scratchpad/utils.js";
import { readResumeScratchpadState } from "../resume-state.js";
import { isCompactionActive } from "../../memory/context-manager/handlers/shared.js";
import { requestCompactionWhenIdle } from "../../memory/context-manager/handlers/tools/context-compress/batch-settle.js";
import {
  USAGE_COMPACT_AGGRESSIVE,
  HYGIENE_AUTO_COMPACT_MIN_TURNS,
} from "../../../lib/detection/context-thresholds.js";
import {
  resolveContextNudge,
  findContextNudgeRung,
  contextNudgeFellBelow,
  contextNudgeCrossed,
} from "../../../lib/detection/context-tiers.js";
import {
  describeUsage,
  measureLiveUsage,
  tokenArms,
  formatTokensK,
} from "../../../lib/detection/context-usage.js";
import {
  recordCompaction,
  recordHygieneAct,
  recordHygieneSkip,
  recordLiveUsageSample,
  type HygieneActTrigger,
  type HygieneActKind,
} from "../substate/context-hygiene-state.js";

const log = createLogger("enforcement:turn-end-hygiene");

// Pre-save safety: flush scratchpad + write resume.json

async function saveStateBeforeCompact(cwd: string, ctx: ExtensionContext): Promise<void> {
  try {
    // 1. Flush file mutation queue + scratchpad debounced queue
    // Pre-compaction flush is best-effort: a failed flush loses only the
    // newest queued writes; blocking compaction would lose far more. The
    // scratchpad flush is awaited because the resume read below reads the
    // checkpoint log that flush appends to - unawaited, the pre-save could
    // record the previous turn's pad, or none at all.
    fileMutationQueue.flushAll().catch(() => {});
    await flushPendingScratchpadWrites().catch(() => {});
  } catch {
    // flush APIs themselves failed — compaction must still proceed
  }

  try {
    // 2. Write resume.json: the same sink and the same discoverability reader
    // as the SESSION_SHUTDOWN payload, with two key differences - this one
    // adds `reason` (why the pre-save fired) and omits `recentLearnings` (the
    // shutdown writer takes those from the scratchpad's learnings section).
    // No reader consumes either key; the fields both writers carry are the
    // ones the reader reads back.
    const slug = projectSlugFromCwd(cwd);
    // Prior state is a READ through the scratchpad store's own loader (the
    // checkpoint log, not a hand-built path), so a schema or storage change
    // in the store moves this reader with it. A refused root (no absolute
    // braid home) or a corrupt section degrades to an empty prior-state
    // section instead of failing the resume write below.
    const resumeState = await readResumeScratchpadState(slug);
    const goal = resumeState.goal;
    const openPlans = resumeState.openPlans;
    const recentDecisions = resumeState.recentDecisions;

    let uncommittedFiles: string[] = [];
    try {
      // Scope to the project dir only. When ctx.cwd is missing, `cwd` is "" and
      // git would otherwise run in the daemon's process.cwd() and record an
      // unrelated project's dirty files.
      if (cwd && existsSync(cwd)) {
        const status = execSync("git status --porcelain", {
          cwd,
          encoding: "utf-8",
          timeout: 5000,
          stdio: ["pipe", "pipe", "pipe"],
        });
        uncommittedFiles = status
          .split("\n")
          .filter((l) => l.trim())
          .map((l) => l.slice(3));
      }
    } catch {
      // not a git repo
    }

    const state = getState(ctx);
    const resumption = {
      writtenAt: new Date().toISOString(),
      cwd,
      goal,
      openPlans,
      recentDecisions,
      uncommittedFiles,
      toolCallCount: state?.totalToolCalls ?? 0,
      verificationCount: state?.verificationsDone ?? 0,
      reason: "turn-end auto-compact pre-save",
    };

    const sessionsDir = path.join(braidDir(), "sessions", slug);
    if (!existsSync(sessionsDir)) {
      mkdirSync(sessionsDir, { recursive: true });
    }
    const resumeFile = path.join(sessionsDir, "resume.json");
    writeFileSync(resumeFile, JSON.stringify(resumption, null, 2), "utf-8");
  } catch {
    // resume.json is a convenience: next session_start rebuilds resumption
    // from live session state, so a failed write costs nothing durable.
  }
}

/**
 * Read compaction.enabled the way pi resolves it (global settings merged
 * with the project's .pi/settings.json), freshly per act decision -- never
 * cached at registration. Defaults to true on any read failure, mirroring
 * pi's own default (settings.compaction?.enabled ?? true): when the mode is
 * unknown, native compaction is assumed to own the loop and the act stands
 * down to nudge-only.
 */
function compactionEnabledPerCheck(ctx: ExtensionContext): boolean {
  try {
    const cwd = (ctx as { cwd?: string }).cwd || process.cwd();
    return SettingsManager.create(cwd, getAgentDir()).getCompactionEnabled();
  } catch {
    return true;
  }
}

async function checkContextUsage(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  event: any,
): Promise<void> {
  const state = getState(ctx);
  if (!state?.enforcementActive) return;

  const currentTurn =
    typeof (event as any)?.turnIndex === "number"
      ? (event as any).turnIndex
      : state.lastContextCheckTurn + 1;

  // The live working set measured from the session tree (compaction-aware).
  // turn_end carries no usage accessor (its `context` is a boundary preview,
  // not an ExtensionContext), so this is the only source; when it yields no
  // number the skip below records that rather than acting on a fabricated 0.
  let usagePercent = 0;
  let usageTokens = 0;
  let usageWindow: number | undefined;
  let usageProvenance: string | undefined;
  try {
    const live = measureLiveUsage(ctx);
    if (live) {
      usagePercent = live.percent;
      usageTokens = live.tokens;
      usageWindow = live.contextWindow;
      usageProvenance = describeUsage(live);
    }
  } catch {
    /* live measurement unavailable - the skip below records it */
  }

  if (usagePercent <= 0 && usageTokens <= 0) {
    // No usable number from either source: record the skip. Never act on a
    // fabricated zero (a zero would read as "plenty of room").
    recordHygieneSkip(state);
    return;
  }
  // The previous usable turn's live sample (the crossing witness), captured
  // before this turn's sample replaces it.
  const prevLiveTokens = state.liveUsageSamples[state.liveUsageSamples.length - 1];
  recordLiveUsageSample(state, usageTokens);

  // Re-arm the shared context-nudge latch in the unit that armed it: a token
  // rung clears on a fall back below that token arm, a percent rung below its
  // own percent. A bar in the other unit clears a token arm on the very next
  // turn whenever the arm sits above the bar (0.45W is 45% of every window,
  // below the 50% bar), which is the repeat loop this latch exists to stop.
  // The rung id stays recorded: it is the floor a weaker rung must cross to be
  // news rather than a descent.
  if (
    state.contextNudgeSent &&
    contextNudgeFellBelow(state.contextNudgeRung, usagePercent, usageTokens, usageWindow)
  ) {
    state.contextNudgeSent = false;
  }

  // Auto-compact arms (fractions of the resolved window W)
  // act (min(0.60W, 130k)) re-arms after HYGIENE_AUTO_COMPACT_MIN_TURNS turns; the
  // percent arm (90%) keeps the same spacing; backstop (0.90W) bounds
  // runaway growth and is subject to the same cooldown, so the act can
  // never run every turn.
  const turnSinceLastCompact = currentTurn - (state.lastCompactionTurn ?? -100);
  const arms = tokenArms(usageWindow);
  const atTokenReArm =
    usageTokens >= arms.act && turnSinceLastCompact >= HYGIENE_AUTO_COMPACT_MIN_TURNS;
  const atPercentThreshold =
    usagePercent >= USAGE_COMPACT_AGGRESSIVE &&
    turnSinceLastCompact >= HYGIENE_AUTO_COMPACT_MIN_TURNS;
  const atHardBackstop = usageTokens >= arms.backstop;

  if (atHardBackstop || atTokenReArm || atPercentThreshold) {
    // Invariant: never act while a compaction is in progress, and keep the
    // turn-based cooldown between acts.
    if (turnSinceLastCompact < HYGIENE_AUTO_COMPACT_MIN_TURNS || isCompactionActive(ctx)) {
      recordHygieneSkip(state);
      return;
    }
    // Loop-done gate: the act runs ctx.compact(), which aborts the running
    // agent operation (manual compaction never retries or continues the
    // interrupted turn), so the boundary decides it. One rule, shared with the
    // context_compress drain: a loop-done stop fires, a live loop parks, an
    // unreadable boundary parks, and the 0.90W backstop below still acts
    // mid-loop to stop a runaway loop before overflow (its purpose).
    if (
      !turnBoundaryMayAbortRun(event, () => ({
        tokens: usageTokens,
        contextWindow: usageWindow,
      }))
    ) {
      recordHygieneSkip(state);
      return;
    }
    // With native compaction enabled, native threshold/overflow compaction
    // and contextAutoCompact own LLM compaction and hygiene nudges only. Only
    // an explicitly disabled native mode uses the queued hygiene act below.
    const compactionEnabled = compactionEnabledPerCheck(ctx);
    if (compactionEnabled) {
      log.debug(
        `turn-end-hygiene: act arm reached (${Math.round(usagePercent)}%, ` +
          `${formatTokensK(usageTokens)}) but pi compaction.enabled=true and the act ` +
          `path is LLM summarize -- native compaction owns the loop; nudging only`,
      );
    } else {
      const trigger: HygieneActTrigger = atHardBackstop
        ? "backstop"
        : atTokenReArm
          ? "token"
          : "percent";
      state.contextNudgeSent = true;
      // The act is not a nudge rung: leave no rung recorded, so the nudge
      // block stays suppressed behind the act (and the percent reset bar
      // governs this latch) exactly as before.
      state.contextNudgeRung = null;

      // Pre-save safety net before compaction. Awaited: the act arms right
      // after, and the write must land before the compaction it protects
      // against. ctx.compact itself is deferred to a macrotask below.
      await saveStateBeforeCompact((ctx as { cwd?: string }).cwd ?? "", ctx);

      const kind = armHygieneAct(ctx, trigger);
      if (!kind) {
        // The deterministic state could not be armed: stand down instead of
        // compacting on an unintended path. The next turn re-evaluates.
        log.debug("turn-end-hygiene: slide arming failed -- act stood down this turn");
        return;
      }
      recordCompaction(state, currentTurn);
      state.lastCompactionTurn = currentTurn;

      // Status notice for an action already taken: park (no forced turn).
      sendEnforcementWhisper(
        pi,
        ctx,
        `Auto-compacting: context at ${Math.round(usagePercent)}% ` +
          `(${formatTokensK(usageTokens)} tokens). State saved.`,
        false,
        { delivery: "park" },
      );
      return;
    }
  }

  // Progressive nudge: ONE ladder over both units, ordered by position
  // (percent of the resolved window) — token soft 0.18W, percent soft 30%,
  // token warning 0.45W, advisory 50%, warning 65%, critical 75%, compact
  // 80%. The strongest rung reached wins, so no token arm can shadow a
  // percent tier above it (see lib/detection/context-tiers.ts).
  const nudge = resolveContextNudge(usagePercent, usageTokens, usageWindow, usageProvenance);
  if (nudge) {
    const lastFired = findContextNudgeRung(state.contextNudgeRung, usageWindow);
    if (state.contextNudgeSent) {
      // The latch holds the rung that fired; a strictly stronger rung is new
      // information and may pass it. Without this the ladder went quiet from
      // the first rung upward and an agent at 95% read the 45% line.
      if (!lastFired || nudge.position <= lastFired.position) return;
    } else if (
      lastFired &&
      nudge.position < lastFired.position &&
      !contextNudgeCrossed(nudge, prevLiveTokens, usageWindow)
    ) {
      // A weaker rung that usage merely settled at (a descent, not a
      // crossing) is not news; a rung climbed back past is.
      return;
    }
    state.contextNudgeSent = true;
    state.contextNudgeRung = nudge.id;
    // Queued for the next user prompt, never steered into the run: the line is
    // advice about a run that may still dispatch, and a steer at this boundary
    // is exactly the delivery that kept a compaction-armed loop alive.
    sendEnforcementWhisper(pi, ctx, nudge.message, false, { deliverAs: "nextTurn" });
  }
}

/**
 * Queue a summarizing hygiene compaction on the shared idle-guarded scheduler.
 * Never arms SLIDE_MODE and never calls ctx.compact() from turn_end or a bare
 * timer: the scheduler fires `trigger` only when `ctx.isIdle()` holds, no tool
 * calls are active and no compaction is in flight.
 */
function armHygieneAct(ctx: ExtensionContext, trigger: HygieneActTrigger): HygieneActKind | null {
  const queued = requestCompactionWhenIdle(ctx, {
    kind: "compact",
    dedupKey: "turn-end-hygiene",
    trigger: () => {
      try {
        return ctx.compact({
          customInstructions:
            "Keep the most recent context and summarize older context accurately.",
        });
      } catch {
        // Session disconnected before scheduled compaction ran -- non-fatal.
        return undefined;
      }
    },
  });
  if (queued === "unavailable") return null;
  recordHygieneAct(getState(ctx), trigger, "summarize", 0);
  return "summarize";
}

export function registerTurnEndHygiene(pi: ExtensionAPI): void {
  registerTurnEndHandler("turn-end-hygiene", 5, async (event, ctx) => {
    try {
      await checkContextUsage(pi, ctx, event);
    } catch (err) {
      log.error("turn-end-hygiene error:", err);
    }
  });

  log.debug(
    "turn-end-hygiene registered (priority 5) -- nudges at act/escalate bands; " +
      "compaction acts only queue via idle-safe scheduler when compaction.enabled=false; " +
      "never calls ctx.compact on turn_end",
  );
}
