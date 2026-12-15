/**
 * Skills auto-inject — post-compaction surfaces: the discovery-mode record and
 * the reload line for bodies a compaction left out of the transcript.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../../lib/core/logger.js";
import { getExtensionState } from "../../../../lib/state/extension-state.js";
import { sendTrackedMessage } from "../../../../lib/utils/injection-tracker.js";
import { BRAID_INJECTED, BRAID_SOURCE } from "../../../../lib/constants/injection-details.js";
import { recordSkillReload, recordSkillReturned } from "./adoption-stats.js";
import { FULL_BODY_MAX_CHARS } from "./constants.js";
import { getState } from "./state.js";
import type { AutoInjectState } from "./state.js";
import { stripSkillFrontmatter } from "./whisper-content.js";

const log = createLogger("skills-auto-inject");

// Discovery-mode record (post-compaction catalog re-entry)

/** Session-scoped record of the discovery surface's state. */
interface DiscoveryState {
  /** Successful compactions seen this session. */
  compactions: number;
  /** A compaction landed since the last transcript check. */
  pendingCatalogCheck: boolean;
  /** Reason of the most recent compaction (manual / threshold / overflow). */
  lastCompactionReason?: string;
  /** Result of the last transcript check. */
  stockCatalogSeen?: boolean;
  /** ISO timestamp of the last transcript check. */
  checkedAt?: string;
}

const DISCOVERY_STATE_KEY = "skills-discovery";

/** The stock catalog's own tag — braid never writes this section itself. */
const STOCK_SKILLS_MARKER = "<available_skills>";

export function getDiscoveryState(ctx: ExtensionContext): DiscoveryState {
  return getExtensionState(ctx, DISCOVERY_STATE_KEY, () => ({
    compactions: 0,
    pendingCatalogCheck: false,
  }));
}

/** True when a persisted system message carries pi's stock skill catalog. */
function transcriptHasStockCatalog(ctx: ExtensionContext): boolean {
  const entries = ctx.sessionManager?.getEntries?.() ?? [];
  return entries.some((entry) => {
    const msg = (entry as { message?: { role?: string; sections?: Record<string, unknown> } })
      ?.message;
    if (msg?.role !== "system" || typeof msg.sections?.skills !== "string") return false;
    return (msg.sections.skills as string).includes(STOCK_SKILLS_MARKER);
  });
}

/**
 * Run the pending transcript check (one per compaction) and record the
 * discovery mode. Returns the current record for skill_stats.
 */
export function resolveDiscoveryMode(ctx: ExtensionContext): DiscoveryState {
  const state = getDiscoveryState(ctx);
  if (state.pendingCatalogCheck) {
    state.pendingCatalogCheck = false;
    state.stockCatalogSeen = transcriptHasStockCatalog(ctx);
    state.checkedAt = new Date().toISOString();
    if (state.stockCatalogSeen) {
      log.info(
        `[skills-auto-inject] stock skill catalog present in the transcript after compaction ` +
          `(reason: ${state.lastCompactionReason ?? "unknown"})`,
      );
    }
  }
  return state;
}

// Compaction reload line (a body that left the transcript)

/**
 * Characters of a skill body that identify it in the transcript.
 *
 * A whole-file read and a first-class body delivery both start at the body's
 * first character after the frontmatter, so the head is present exactly when
 * the body is. Longer buys nothing: a compaction summary never quotes a hundred
 * characters of a skill verbatim, so the needle does not need to outrun a
 * paraphrase, and a shorter one starts matching a single heading that can
 * survive on its own.
 */
export const RELOAD_SIGNATURE_CHARS = 120;

/**
 * Shortest head that may sign a body. Below it the needle is a handful of
 * words that any text about the skill could carry, so the skill is treated as
 * present: a line that can be wrong is worse than a line that is not sent.
 */
const RELOAD_SIGNATURE_MIN_CHARS = 40;

/** The body head the active context carries while the body is present. */
export function bodySignature(body: string): string {
  return body.replace(/\s+/g, " ").trim().slice(0, RELOAD_SIGNATURE_CHARS);
}

/**
 * The steer line that names a body the compaction took away. One line: it is
 * read beside whatever the agent is already doing, and its two facts (which
 * skill, which file) are the whole of what a reload needs.
 */
export function formatReloadPayload(name: string, filePath: string): string {
  return (
    `[SKILL RELOAD] skill "${name}" arrived earlier this session and its body is gone from the ` +
    `transcript after compaction; read \`${filePath}\` again before acting on it.`
  );
}

/**
 * The message that returns a body whole instead of asking for a re-read.
 *
 * The header keeps the three facts a reader needs (which skill, why the body is
 * here, which file it came from) in one line, and the body follows unchanged: a
 * compaction summary is a paraphrase of a rule, and the point of this path is
 * that the rule arrives as it was written.
 */
export function formatReturnedBody(name: string, filePath: string, body: string): string {
  return (
    `[SKILL RETURNED] skill "${name}" arrived earlier this session and a compaction left its body ` +
    `out of context. The body from \`${filePath}\` follows in full.\n\n${body}`
  );
}

/** The text blocks of one message, joined. Non-text blocks carry no body text. */
function messageText(message: unknown): string {
  const content = (message as { content?: unknown })?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part as { text?: unknown })?.text)
    .filter((text): text is string => typeof text === "string")
    .join("\n");
}

/**
 * The model's active context as one whitespace-flattened string, or undefined
 * when the session manager cannot answer.
 *
 * The projection is the list pi hands the model: summarized entries are gone
 * and context edits are applied, so a tool result an offload rewrote into a
 * pointer reads here as the pointer it now is. The raw entry list would answer
 * the wrong question: it keeps every entry a compaction summarized away, so
 * every body would still look present.
 */
function activeContextText(ctx: ExtensionContext): string | undefined {
  try {
    const sm = ctx.sessionManager as
      | { buildSessionProjection?: () => { messages?: unknown[] } }
      | undefined;
    const projection = sm?.buildSessionProjection?.();
    if (!projection || !Array.isArray(projection.messages)) return undefined;
    return projection.messages.map(messageText).join("\n").replace(/\s+/g, " ");
  } catch {
    return undefined;
  }
}

/**
 * Remember a body that reached the transcript, with the file it came from, so
 * the compaction check can ask which of them are still there.
 *
 * The path is the one the load actually used (the read tool's own argument,
 * resolved the way the tool resolved it), never reconstructed from the skill
 * name: a renamed skill still points at the file whose text the session saw.
 */
export function noteBodyLanded(
  ctx: ExtensionContext,
  state: AutoInjectState,
  name: string | undefined,
  filePath: string | undefined,
): void {
  if (!name || !filePath) return;
  try {
    state.reload.landed.set(name, resolve(ctx.cwd ?? process.cwd(), filePath));
  } catch {
    // best-effort: a path that cannot be resolved names no body to check
  }
}

/**
 * One line per body the compaction took away, once per skill per session.
 *
 * The population is the session's landed bodies, each checked against the
 * active context by its own head. Three refusals, each for its own reason: a
 * skill that landed no body has nothing to lose; a body still in context needs
 * no line; a skill already named is not named again, because a second
 * compaction that finds the same body absent describes the same loss.
 *
 * Two outcomes, and the counter that moves names which one happened. A body that
 * fits the delivery cap arrives WHOLE, because a body the harness has in hand is
 * cheaper to return than a turn spent re-reading it, and a summarized rule is
 * not the rule. A body past the cap is NAMED instead of cut: a truncated skill
 * file is a paraphrase with extra steps, so the pointer line stays for that case
 * and for a file that vanished between the read and this check.
 *
 * The message and the counter move together and only on an accepted send, so the
 * store never claims a return or a reload the agent was not told about.
 */
export function stepCompactionReload(pi: ExtensionAPI, ctx: ExtensionContext): void {
  const state = getState(ctx);
  if (!state.reload.landed.size) return;
  const context = activeContextText(ctx);
  if (context === undefined) {
    log.debug("[skills-auto-inject] reload check skipped: the session projection is unreadable");
    return;
  }
  for (const [name, filePath] of state.reload.landed) {
    if (state.reload.announced.has(name)) continue;
    let body: string;
    try {
      body = stripSkillFrontmatter(readFileSync(filePath, "utf-8"));
    } catch {
      continue; // the file is gone: there is no body to send the agent back to
    }
    const signature = bodySignature(body);
    if (signature.length < RELOAD_SIGNATURE_MIN_CHARS) continue;
    if (context.includes(signature)) continue;
    const trimmed = body.trim();
    const whole = trimmed.length > 0 && trimmed.length <= FULL_BODY_MAX_CHARS;
    const delivered = sendTrackedMessage(
      pi,
      {
        customType: "skills-reload",
        content: [
          {
            type: "text" as const,
            text: whole
              ? formatReturnedBody(name, filePath, trimmed)
              : formatReloadPayload(name, filePath),
          },
        ],
        display: true,
        details: {
          [BRAID_INJECTED]: true,
          [BRAID_SOURCE]: "skills-auto-inject",
          skill: name,
          returned: whole,
        },
      },
      { delivery: "park", deliverAs: "steer" },
      { type: "context", source: "skills-auto-inject" },
      // The session guard is the bound (one delivery per skill), and the message
      // is for the run that follows this compaction: a per-turn cap must not
      // drop it there.
      { bypassFloodCap: true },
    );
    if (!delivered) {
      log.debug(
        `[skills-auto-inject] reload line for "${name}" suppressed before delivery; not counted`,
      );
      continue;
    }
    state.reload.announced.add(name);
    if (whole) {
      recordSkillReturned(ctx, name);
      log.info(
        `[skills-auto-inject] body for "${name}" returned whole after compaction dropped it`,
      );
    } else {
      recordSkillReload(ctx, name);
      log.info(
        `[skills-auto-inject] reload line for "${name}" after a compaction left its body out`,
      );
    }
  }
}
