/**
 * The telegram_send outbound tool: sends text or voice to the owner through
 * the outbound gate, crafting over-cap bodies when a model is resolvable.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { TelegramClient } from "../lib/telegram-client.js";
import { runTelegramSend, type VoiceTtsHook } from "../lib/tool-logic.js";
import { createTextCraftHook } from "../lib/notify/model.js";
import { env, ENV_NOTIFY_MODEL, ENV_POLL_DISABLED } from "./env.js";
import { isPollerRunning } from "./poller.js";

export interface SendToolOptions {
  pi: ExtensionAPI;
  client: TelegramClient;
  token: string;
  resolveChatId: () => number | string;
  voiceTts: VoiceTtsHook | undefined;
}

export function registerSendTool(opts: SendToolOptions): void {
  const { pi, client, token, resolveChatId, voiceTts } = opts;
  // Outbound tool (telegram_send)
  pi.registerTool({
    name: "telegram_send",
    label: "Telegram Send",
    promptSnippet:
      "Send a message (text or voice) to the human owner on Telegram",
    promptGuidelines: [
      "Use telegram_send to notify or ask the human owner. Messages are LONG by default: plain text sends verbatim up to the cap (braid.telegram.sendMaxChars, default 4096 — Telegram's per-message limit); there is no tweet-length rule. Reply with telegram_send when the owner's message arrived inside a [braid-whisper - telegram ...] envelope; human input with no envelope is TUI input — answer that in-session.",
      "`text` is required and must be non-empty; over-cap text without an explicit choice returns an ERROR (nothing sent) — pick rich:true, a shorter text, or an explicit strategy (never a silent truncate).",
      "Set `rich: true` past the cap (or for formatted/split delivery): it bypasses the cap and splits the text to fit Telegram's 4096-char messages, honoring `parse_mode` (HTML or Markdown).",
      'Author the body in the `parse_mode` you pick. `parse_mode:"Markdown"` is Telegram LEGACY Markdown (`*bold*`, `_italic_`, `` `code` ``, `[link](url)`); clean single-line MarkdownV2 pairs (`**bold**`, `__underline__`, `~strike~`, `||spoiler||`) are converted to HTML (`<b>`, `<u>`, `<s>`, `<tg-spoiler>`) and reported as `converted` — runs (`~~x~~`), spaced operators (`x ~ y ~ z`) and pairs that would cross author tags stay literal. HTML (tags: `<b>`, `<i>`, `<u>`, `<s>`, `<code>`, `<tg-spoiler>`, `<a href>`) is the predictable choice for anything nontrivial. Cross-mode markup is sanitized automatically: raw HTML tags never leak into a Markdown message and Markdown markers never show literally in an HTML message.',
      "Pass `options` (1-2 rows, up to 4 buttons per row: {label, value}) to let the owner answer with a tap: the choice arrives as an inbound `[decision] <token> → <label> (<value>)` message. Mark at most one button per row with `recommended: true` when you have a pick: the owner sees a check mark on it, and a tap of it arrives with the same mark, so an override is visible rather than inferred. `decisionToken` is the correlation id (generated when omitted, echoed in the result). The owner can always reply in words instead.",
    ],
    description:
      "Send a message to the owner on Telegram (bidirectional channel). " +
      "LENGTH FIRST, before writing the body: messages are LONG by default — plain text sends verbatim up to 4096 chars (braid.telegram.sendMaxChars); there is no tweet-length rule. " +
      "A body over the cap needs rich:true (split-to-fit at 4096/message); `limit` raises/lowers the cap. " +
      'Example (correct): text "Deploy finished, 2 tests failed — rerunning suite B" sends as-is. ' +
      'Example (over cap, no rich/limit, no distillation): a 5000-char plain body errors with "NOTHING was sent". ' +
      'Over the cap with no explicit choice: the crafting model distills to ≤ the cap; unavailable distillation = refused — never a silent truncate. Explicit choice wins: strategy:"truncate" hard-cuts; strategy:"error" refuses. ' +
      'rich:true + parse_mode (HTML | Markdown): `"Markdown"` is Telegram LEGACY Markdown (`*bold*`, `_italic_`, `` `code` ``, `[t](url)`); clean single-line MarkdownV2 pairs (`**bold**`, `__underline__`, `~strike~`, `||spoiler||`) convert to HTML (`<b>`, `<u>`, `<s>`, `<tg-spoiler>`) and are reported as `converted` (runs, spaced operators and tag-crossing pairs stay literal). Cross-mode markup is neutralized; a body with HTML tags auto-selects HTML. ' +
      "voice:true sends a voice note (needs a TTS source); voiceText defaults to text. " +
      "options: 1-2 rows of up to 4 {label,value} buttons attach an inline keyboard; a tap returns to the agent as an inbound `[decision] <token> → <label> (<value>)` message, with a check mark before the option when the tapped button was marked `recommended` (at most one per row; two in one row refuse the send). The owner can always answer in words too; decisionToken is the correlation id, generated when omitted and echoed in the result. " +
      "Returns the delivery result (message_id or error). " +
      "A successful send while the inbound poller is OFF carries a warn field — the owner's replies won't reach the agent until telegram_poller enable.",
    parameters: Type.Object({
      text: Type.String({
        minLength: 1,
        description:
          "Message text to send. Sends verbatim up to the cap (default 4096 = braid.telegram.sendMaxChars); over-cap text without an explicit choice returns an error (nothing sent) — never a silent truncate. Must be non-empty.",
      }),
      limit: Type.Optional(
        Type.Number({
          minimum: 1,
          description:
            "Explicit char cap for the plain path (default: braid.telegram.sendMaxChars, 4096). Text ≤ limit sends verbatim; over it, `strategy` applies (default: error, nothing sent). Explicit choice wins.",
        }),
      ),
      strategy: Type.Optional(
        Type.Union([Type.Literal("truncate"), Type.Literal("error")], {
          description:
            'Explicit over-limit handling: "truncate" hard-truncates to the limit with an ellipsis (skips crafting); "error" refuses with an error stating the limit. Default (omitted): craft-then-error — never a silent truncate.',
        }),
      ),
      voice: Type.Optional(
        Type.Boolean({
          description:
            "Send as a Telegram voice note (needs a configured TTS source). Default false (text).",
        }),
      ),
      voiceText: Type.Optional(
        Type.String({
          description:
            "Text to read aloud in the voice note; defaults to `text`.",
        }),
      ),
      rich: Type.Optional(
        Type.Boolean({
          description:
            "Send a long formatted report: bypasses the default cap and splits the text to fit Telegram's 4096-char messages. Default false.",
        }),
      ),
      parse_mode: Type.Optional(
        Type.Union([Type.Literal("HTML"), Type.Literal("Markdown")], {
          description:
            'Format for the delivered text. `"Markdown"` is Telegram LEGACY Markdown (`*bold*`, `_italic_`, `` `code` ``, `[t](url)`); clean single-line MarkdownV2 pairs (`**bold**`, `__underline__`, `~strike~`, `||spoiler||`) are converted to HTML (`<b>`, `<u>`, `<s>`, `<tg-spoiler>`) instead and reported as `converted` — runs (`~~x~~`), spaced operators and pairs that would cross author tags stay literal. HTML is the predictable choice for anything nontrivial. Cross-mode markup is sanitized automatically: nothing from the other format leaks raw. Optional; plain text by default, except a body containing HTML tags auto-selects HTML.',
        }),
      ),
      options: Type.Optional(
        Type.Array(
          Type.Array(
            Type.Object({
              label: Type.String({
                minLength: 1,
                description: "Button text shown to the owner.",
              }),
              value: Type.String({
                minLength: 1,
                description:
                  "Machine-readable choice returned to the agent when the button is tapped.",
              }),
              recommended: Type.Optional(
                Type.Boolean({
                  description:
                    "Mark this button as the agent's own pick for its row (at most one per row; two in one row refuse the send). The button renders with a check mark, and a tap of it returns an inbound line carrying the same mark.",
                }),
              ),
            }),
            { minItems: 1, maxItems: 4 },
          ),
          {
            minItems: 1,
            maxItems: 2,
            description:
              "Decision buttons: 1-2 rows of up to 4 {label, value} buttons, attached to the message as an inline keyboard. A tap returns to the agent as an inbound `[decision] <token> → <label> (<value>)` message. Mark at most one button per row `recommended: true` for the agent's own pick: it renders with a check mark and the tap's inbound line carries the mark. Malformed rows refuse the send (nothing delivered), including two recommended buttons in one row.",
          },
        ),
      ),
      decisionToken: Type.Optional(
        Type.String({
          description:
            "Short correlation id (1-16 chars of A-Za-z0-9_-) for the decision buttons; echoed back on every tap and in the result. Generated when omitted. Only meaningful together with `options`.",
        }),
      ),
    }),
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      const outcome = await runTelegramSend(params as never, {
        client,
        token,
        chatId: resolveChatId(),
        tts: voiceTts,
        // LLM-crafted content distills before any hard cap; the model call
        // is key-ring-backed via ctx.modelRegistry — never the bot token.
        craft: ctx
          ? createTextCraftHook(
              ctx.modelRegistry,
              ctx.model,
              env(ENV_NOTIFY_MODEL),
            )
          : undefined,
        // Poller-liveness guard: a successful
        // send while inbound is dead warns on the outcome so the agent knows
        // replies won't be consumed. BRAID_TG_POLL_DISABLED deployments are
        // deliberately outbound-only — no warning.
        pollerRunning: env(ENV_POLL_DISABLED)
          ? () => true
          : () => isPollerRunning(),
      });
      return {
        content: [
          { type: "text" as const, text: JSON.stringify(outcome, null, 2) },
        ],
        details: outcome,
      };
    },
  });
}
