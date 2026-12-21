/**
 * Tool-intent hint — when the model's own reasoning names a deferred tool
 * family it intends to use, one steer line says the family exists and how to
 * load it (`tool_search`). No tool is activated by this module.
 *
 * Why a hint and not automatic activation: measured on a 1,606-turn seat
 * session, keyword-triggered family intent fires 60-93% of the time without a
 * family tool call in the same or next turn (browser 36-40% precision, herdr
 * 42-50%, telegram 30-35%, web 7-11%; an intent-verb + negation filter barely
 * lifts it). Auto-activating on that signal would put the family's declarations
 * into every later prompt for a false hit, while a hint is one line (~40
 * tokens) and leaves the decision with the model.
 *
 * The trigger is deliberately strict: a family word within 6 tokens after an
 * intent verb, no negation in the 4 tokens before the word, the family must
 * have deferred/codemode-exposed tools registered, no tool of the family active
 * in the current set, and the family has not been hinted before this session. A session sends at most
 * MAX_HINTS_PER_SESSION hints.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MESSAGE_END } from "../../lib/core/event-names.js";
import { createLogger } from "../../lib/core/logger.js";
import { BRAID_INJECTED, BRAID_SOURCE } from "../../lib/constants/injection-details.js";
import { getExtensionState } from "../../lib/state/extension-state.js";
import { sendTrackedMessage } from "../../lib/utils/injection-tracker.js";

const log = createLogger("tool-intent");

/** Families this module knows how to name, their vocabulary and their tool prefix/names. */
export const TOOL_FAMILIES: Record<string, { words: string[]; tools: string[] }> = {
  browser: {
    words: [
      "browser",
      "navigate to",
      "new tab",
      "tabs",
      "screenshot",
      "page content",
      "page snapshot",
      "cookies",
      "chrome",
      "cdp",
    ],
    tools: [
      "browser_tabs_list",
      "browser_tabs_create",
      "browser_tabs_switch",
      "browser_tabs_wait",
      "browser_tabs_close",
      "browser_navigate",
      "browser_eval",
      "browser_content",
      "browser_screenshot",
      "browser_snapshot",
      "browser_cookies",
    ],
  },
  herdr: {
    words: ["herdr", "terminal pane", "the pane", "split the pane", "workspace tab"],
    tools: ["herdr_layout", "herdr_pane", "herdr_agent"],
  },
  design: {
    words: ["design audit", "wcag", "visual judge", "design board", "tap target"],
    tools: ["design_audit", "visual_judge", "design_board"],
  },
  docs: {
    words: ["pdf", "docx", "pptx", "xlsx", "spreadsheet", "the document", "document_parse"],
    tools: ["document_parse", "document_search", "document_screenshot"],
  },
  web: {
    words: [
      "web search",
      "google",
      "look up online",
      "fetch the page",
      "fetch the url",
      "search the web",
    ],
    tools: ["web_search", "source_check", "fetch_content"],
  },
  telegram: {
    words: ["telegram", "tell the owner", "message the owner", "the bot"],
    tools: ["telegram_send", "telegram_inbox", "telegram_poller"],
  },
  memory: {
    words: ["memory_store", "remember this", "persist this", "long-term memory"],
    tools: ["memory_store", "memory"],
  },
  skills: {
    words: ["list_skills", "skill_stats", "the skills catalog", "skill catalog"],
    tools: ["list_skills", "skill_stats"],
  },
};

const INTENT_VERB =
  /\b(use|using|uses|call|calling|need|needs|try|trying|via|run|invoke|with the|let me)\b/i;
const NEGATION = /\b(no|not|without|avoid|don't|doesn't|can't|cannot|instead of)\b/i;
const INTENT_WINDOW_WORDS = 6;
const NEGATION_WINDOW_WORDS = 4;

/** Max hints one session receives. */
export const MAX_HINTS_PER_SESSION = 3;

export interface ToolLike {
  name: string;
  exposure?: string;
}

export interface ToolIntentHint {
  family: string;
  tools: string[];
  hits: string[];
}

function normalize(text: string): string {
  return String(text || "")
    .toLowerCase()
    .replace(/[`*_#>(){}]+/g, " ")
    .replace(/\[|\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function familyToolsInRegistry(def: { tools: string[] }, allTools: readonly ToolLike[]): string[] {
  const known = new Map(allTools.map((t) => [t.name, t]));
  return def.tools.filter((name) => {
    const tool = known.get(name);
    return !!tool && (tool.exposure === "deferred" || tool.exposure === "codemode");
  });
}

/**
 * Pure decision: which deferred families does this thinking text name with an
 * intent to use, and are not active already? One hint per family, in table
 * order, excludes families already hinted this session.
 */
export function findToolIntentHints(
  thinking: string,
  allTools: readonly ToolLike[],
  active: readonly string[],
  hinted: ReadonlySet<string> = new Set(),
): ToolIntentHint[] {
  const t = normalize(thinking);
  if (!t) return [];
  const activeSet = new Set(active);
  const out: ToolIntentHint[] = [];
  for (const [family, def] of Object.entries(TOOL_FAMILIES)) {
    if (hinted.has(family)) continue;
    const familyTools = familyToolsInRegistry(def, allTools);
    if (!familyTools.length || familyTools.some((n) => activeSet.has(n))) continue;
    const hits: string[] = [];
    for (const word of def.words) {
      const re = new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "g");
      let match: RegExpExecArray | null;
      while ((match = re.exec(t))) {
        const tokens = t.slice(0, match.index).split(" ").filter(Boolean);
        const near = `${tokens.slice(-INTENT_WINDOW_WORDS).join(" ")} ${word}`;
        const negBefore = tokens.slice(-NEGATION_WINDOW_WORDS).join(" ");
        if (INTENT_VERB.test(near) && !NEGATION.test(negBefore)) {
          hits.push(word);
          break;
        }
      }
    }
    if (hits.length) out.push({ family, tools: familyTools, hits });
  }
  return out;
}

interface ToolIntentState {
  hinted: Set<string>;
  sent: number;
}

function getState(ctx: ExtensionContext): ToolIntentState {
  return getExtensionState(ctx, "tool-intent-hint", () => ({
    hinted: new Set<string>(),
    sent: 0,
  }));
}

/** Register the message_end observer. One hint per message, at most MAX_HINTS_PER_SESSION. */
export function registerToolIntentHint(pi: ExtensionAPI): void {
  pi.on(MESSAGE_END, (event: unknown, ctx: ExtensionContext) => {
    try {
      const message = (event as { message?: { role?: string; content?: unknown } })?.message;
      if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return;
      const thinking = message.content
        .filter(
          (c): c is { type: string; thinking: string } =>
            !!c &&
            typeof c === "object" &&
            (c as { type?: unknown }).type === "thinking" &&
            typeof (c as { thinking?: unknown }).thinking === "string",
        )
        .map((c) => c.thinking)
        .join(" ");
      if (!thinking.trim()) return;
      const state = getState(ctx);
      if (state.sent >= MAX_HINTS_PER_SESSION) return;

      const hints = findToolIntentHints(
        thinking,
        pi.getAllTools(),
        pi.getActiveTools(),
        state.hinted,
      );
      if (!hints.length) return;
      const hint = hints[0];
      state.hinted.add(hint.family);
      state.sent++;
      const text =
        `[TOOL HINT] The ${hint.family} tools are registered deferred and are not in your active set ` +
        `(${hint.tools.join(", ")}). If the task needs one, call tool_search with query ` +
        `"${hint.family}" to load them for the next call.`;
      const delivered = sendTrackedMessage(
        pi,
        {
          customType: "tool-intent-hint",
          content: [{ type: "text" as const, text }],
          display: true,
          details: {
            [BRAID_INJECTED]: true,
            [BRAID_SOURCE]: "tool-intent",
            family: hint.family,
            tools: hint.tools,
          },
        },
        { delivery: "live", deliverAs: "steer" },
        { type: "context", source: "tool-intent" },
      );
      if (!delivered) {
        // Not counted and not marked hinted: the next message may deliver it.
        state.hinted.delete(hint.family);
        state.sent--;
      } else {
        log.info(`[tool-intent] hinted deferred family ${hint.family} (${hint.hits.join(", ")})`);
      }
    } catch {
      // best-effort — never break the agent loop over a hint
    }
  });
}
