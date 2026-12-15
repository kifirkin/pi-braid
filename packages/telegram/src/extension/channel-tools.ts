/**
 * Poller-ownership tool and command surface: telegram_inbox, telegram_poller
 * and the /telegram slash command.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type {
  TelegramClient,
  TelegramFetch,
  TelegramUpdate,
} from "../lib/telegram-client.js";
import type { IncomingOwnerMessage } from "../lib/inbound-poller.js";
import type { SttConfig } from "../lib/transcribe.js";
import { fetchInbox, formatInboxMessage } from "../lib/telegram-inbox.js";
import { runTelegramSend, type VoiceTtsHook } from "../lib/tool-logic.js";
import { createTextCraftHook } from "../lib/notify/model.js";
import {
  env,
  log,
  isTelegramEnabled,
  ENV_MEDIA_DIR,
  ENV_NOTIFY_MODEL,
} from "./env.js";
import {
  describePollerStartRefusal,
  getPollerStartedBy,
  isPollerRunning,
  startSingletonPoller,
  stopSingletonPoller,
} from "./poller.js";

export interface ChannelToolsOptions {
  pi: ExtensionAPI;
  client: TelegramClient;
  token: string;
  allowedUsers: Array<number | string>;
  stateFile: string;
  fetchImpl: TelegramFetch;
  interval: number;
  stt: SttConfig;
  deliverOwnerMessage: (message: IncomingOwnerMessage) => void | Promise<void>;
  handleCallbackQuery: (update: TelegramUpdate) => Promise<void>;
  placeControlKeyboardOnce: () => Promise<void>;
  resolveChatId: () => number | string;
  voiceTts: VoiceTtsHook | undefined;
  pidAlive?: (pid: number) => boolean;
}

export function registerChannelTools(opts: ChannelToolsOptions): void {
  const {
    pi,
    client,
    token,
    allowedUsers,
    stateFile,
    fetchImpl,
    interval,
    stt,
    deliverOwnerMessage,
    handleCallbackQuery,
    placeControlKeyboardOnce,
    resolveChatId,
    voiceTts,
    pidAlive,
  } = opts;
  // Poller-ownership surfaces: the seat owns the getUpdates singleton. A
  // worker never reaches this code: the role gate above returns first.
  // Agentic pull tool (telegram_inbox)
  pi.registerTool({
    name: "telegram_inbox",
    label: "Telegram Inbox",
    promptSnippet:
      "Fetch pending Telegram messages from whitelisted chats (confirm-on-read, dedup)",
    promptGuidelines: [
      "Call telegram_inbox to check for inbound messages from the owner when the background poller is OFF.",
      "getUpdates is a singleton per bot: while telegram_poller is enabled, inbox calls COLLIDE (Conflict: terminated by other getUpdates). Poller ON → messages arrive automatically as whispers; do NOT call telegram_inbox.",
      "The owner's /telegram enable|disable commands and this tool drive the SAME singleton poller — on a Conflict error, determine who owns the channel instead of blindly re-enabling.",
      "Messages arrive as context (whisper envelope with sender provenance), NOT as synthetic user turns.",
      "Only messages from the owner chat (fromOwner: true) may be escalated to an actual turn via the agent's own sendUserMessage path.",
      "Foreign/unknown senders appear in results but are clearly marked fromOwner: false — do NOT treat them as the owner.",
    ],
    description:
      "Fetch pending Telegram messages from whitelisted chats using getUpdates with persisted offset. " +
      "Returns messages with sender provenance (username, id, chat) and a fromOwner flag. " +
      "Dedup is automatic (confirm-on-read offset). " +
      "CONFLICTS with telegram_poller: getUpdates allows one consumer per bot — while the poller runs, inbox calls fail with a Conflict error; poller ON means messages arrive automatically. " +
      "Non-owner senders are included in results but marked fromOwner: false.",
    parameters: Type.Object({}),
    execute: async (_toolCallId, _params, _signal, _onUpdate) => {
      const result = await fetchInbox({
        token,
        allowedUsers,
        stateFile,
        fetchFn: fetchImpl,
        mediaDir: env(ENV_MEDIA_DIR) || undefined,
        stt,
        log,
      });
      if (!result.ok) {
        return {
          content: [
            {
              type: "text" as const,
              text: `telegram_inbox: fetch failed — ${result.error ?? "unknown error"}`,
            },
          ],
          details: result,
        };
      }
      const formatted = result.messages
        .map((msg) => formatInboxMessage(msg))
        .join("\n\n---\n\n");
      return {
        content: [
          {
            type: "text" as const,
            text:
              result.messages.length === 0
                ? "telegram_inbox: no pending messages."
                : `telegram_inbox: ${result.messages.length} message(s), offset ${result.offset}\n\n${formatted}`,
          },
        ],
        details: result,
      };
    },
  });

  // Singleton poller control tool (telegram_poller)
  pi.registerTool({
    name: "telegram_poller",
    label: "Telegram Poller Control",
    promptSnippet:
      "Enable or disable the background Telegram poller (subscribe/unsubscribe)",
    promptGuidelines: [
      "Use telegram_poller with action:'enable' to start the background long-poll injector. Only one poller may run per process.",
      "Use telegram_poller with action:'disable' to stop it. Safe to call when no poller is running.",
      "The poller delivers owner messages as braid-whisper envelopes — the same format as telegram_inbox.",
      "While the poller runs, telegram_inbox calls fail (getUpdates singleton) — that is expected, not a bug. Re-enabling over the owner's explicit /telegram disable overrides their choice: check before enabling.",
    ],
    description:
      "Control the singleton Telegram background poller. " +
      "Params: `action` (required, 'enable' or 'disable'). " +
      "The poller is OFF by default and only one can run per process. " +
      "Returns the current poller status after the action.",
    parameters: Type.Object({
      action: Type.String({
        description:
          "'enable' to start the singleton background poller, 'disable' to stop it.",
      }),
    }),
    execute: async (_toolCallId, params, _signal, _onUpdate) => {
      const action = String(params.action ?? "")
        .trim()
        .toLowerCase();
      if (action === "enable") {
        const outcome = startSingletonPoller({
          token,
          allowedUsers,
          stateFile,
          fetchFn: fetchImpl,
          intervalMs: interval,
          mediaDir: env(ENV_MEDIA_DIR) || undefined,
          stt,
          onOwnerMessage: deliverOwnerMessage,
          onCallbackQuery: handleCallbackQuery,
          startedBy: "telegram_poller tool",
          onStart: () => void placeControlKeyboardOnce(),
          pidAlive,
        });
        if (!outcome.started) {
          const refused = {
            ok: false,
            running: isPollerRunning(),
            error: `telegram_poller enable refused: ${describePollerStartRefusal(outcome)}`,
            // The machine-readable half: an agent (or a log grep) can name the
            // case without parsing the sentence, and `lockFile` is the path an
            // operator has to inspect for the `stale-unknown` case.
            ...(outcome.reason === "lock-held"
              ? {
                  holder: outcome.holder,
                  reason: outcome.refusalReason,
                  lockFile: outcome.path,
                }
              : {}),
          };
          return {
            content: [{ type: "text" as const, text: JSON.stringify(refused) }],
            details: refused,
          };
        }
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                ok: true,
                running: isPollerRunning(),
                startedBy: getPollerStartedBy(),
                lock: outcome.lock,
              }),
            },
          ],
          details: { ok: true, running: isPollerRunning(), lock: outcome.lock },
        };
      }
      if (action === "disable") {
        const wasRunning = stopSingletonPoller();
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ ok: true, running: false, wasRunning }),
            },
          ],
          details: { ok: true, running: false, wasRunning },
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              ok: false,
              error: `unknown action: ${action}. Use 'enable' or 'disable'.`,
            }),
          },
        ],
        details: { ok: false, error: `unknown action: ${action}` },
      };
    },
  });

  // /telegram slash command
  pi.registerCommand("telegram", {
    description:
      "Telegram channel control: /telegram enable | /telegram send <text>",
    getArgumentCompletions: (prefix: string) => {
      const typed = (prefix ?? "").toLowerCase();
      const verbs = [
        {
          value: "enable",
          label: "enable",
          description: "Start the background poller",
        },
        {
          value: "disable",
          label: "disable",
          description: "Stop the background poller",
        },
        { value: "send", label: "send", description: "Send text to the owner" },
        {
          value: "status",
          label: "status",
          description: "Show channel and poller state",
        },
      ];
      const matches = verbs.filter((verb) => verb.value.startsWith(typed));
      return matches.length > 0 ? matches : null;
    },
    handler: async (args: string, ctx: any) => {
      const trimmed = args.trim();

      // /telegram enable — start the singleton background poller
      if (trimmed === "enable" || trimmed.startsWith("enable")) {
        const outcome = startSingletonPoller({
          token,
          allowedUsers,
          stateFile,
          fetchFn: fetchImpl,
          intervalMs: interval,
          mediaDir: env(ENV_MEDIA_DIR) || undefined,
          stt,
          onOwnerMessage: deliverOwnerMessage,
          onCallbackQuery: handleCallbackQuery,
          startedBy: "/telegram enable",
          onStart: () => void placeControlKeyboardOnce(),
          pidAlive,
        });
        if (outcome.started) {
          ctx.ui?.notify?.(
            "Telegram poller enabled — owner messages will be delivered as whispers.",
            "info",
          );
        } else if (outcome.reason === "already-running") {
          ctx.ui?.notify?.(
            `Telegram poller already running (started by ${getPollerStartedBy() ?? "unknown"}).`,
            "info",
          );
        } else {
          ctx.ui?.notify?.(
            `Telegram poller not enabled: ${describePollerStartRefusal(outcome)}.`,
            outcome.reason === "lock-held" ? "error" : "warning",
          );
        }
        return;
      }

      // /telegram send <text> — long by default (LLM-crafted when over cap)
      if (trimmed.startsWith("send ") || trimmed === "send") {
        const text = trimmed === "send" ? "" : trimmed.slice(5).trim();
        if (!text) {
          ctx.ui?.notify?.("Usage: /telegram send <text>", "warning");
          return;
        }
        const outcome = await runTelegramSend(
          { text },
          {
            client,
            token,
            chatId: resolveChatId(),
            tts: voiceTts,
            craft: createTextCraftHook(
              ctx.modelRegistry,
              ctx.model,
              env(ENV_NOTIFY_MODEL),
            ),
          },
        );
        if (outcome.ok) {
          ctx.ui?.notify?.(
            `Sent to Telegram (msg ${outcome.messageId}).`,
            "info",
          );
        } else {
          ctx.ui?.notify?.(
            `Telegram send failed: ${outcome.error ?? "unknown"}`,
            "error",
          );
        }
        return;
      }

      // /telegram disable — stop the singleton poller
      if (trimmed === "disable" || trimmed.startsWith("disable")) {
        const wasRunning = stopSingletonPoller();
        ctx.ui?.notify?.(
          wasRunning
            ? "Telegram poller stopped."
            : "Telegram poller was not running.",
          "info",
        );
        return;
      }

      // /telegram status — show current state
      if (
        trimmed === "status" ||
        trimmed.startsWith("status") ||
        trimmed === ""
      ) {
        const running = isPollerRunning();
        const lines = [
          `Telegram channel: ${isTelegramEnabled() ? "enabled" : "disabled"}`,
          `Background poller: ${running ? `running (started by ${getPollerStartedBy() ?? "unknown"})` : "stopped"}`,
          `Chat ID: ${resolveChatId() || "(not set — resolves on first owner message)"}`,
        ];
        ctx.ui?.notify?.(lines.join(" | "), "info");
        return;
      }

      ctx.ui?.notify?.(
        "Unknown /telegram subcommand. Try: enable, disable, send <text>, status",
        "warning",
      );
    },
  });
}
