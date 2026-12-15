/**
 * Outbound turn reporting: the opt-in turn-complete auto-notify and the
 * default-on live-update tracked message, both keyed on turn_end events.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TelegramClient } from "../lib/telegram-client.js";
import {
  createRichCraftHook,
  resolveNotifyModel,
  callCraftModel,
} from "../lib/notify/model.js";
import {
  extractFinalText,
  shouldNotifyTurnEnd,
  isTerminalNoReportTurn,
} from "../lib/notify/craft.js";
import {
  createTurnNotifyHandler,
  DEFAULT_NOTIFY_MAX_PER_MIN,
  type NotifyModelCtx,
} from "../lib/notify/turn-notify.js";
import {
  createLiveUpdateTracker,
  defaultLiveUpdateStateFile,
  DEFAULT_LIVE_UPDATE_MAX_PER_MIN,
  type LiveUpdateTracker,
} from "../lib/notify/live-update.js";
import type { OutboundSender } from "../lib/notify/outbound.js";
import { warnUnderivableRoot } from "../lib/state-paths.js";
import {
  env,
  log,
  ENV_NOTIFY_ENABLED,
  ENV_NOTIFY_MODEL,
  ENV_NOTIFY_MAX_PER_MIN,
  ENV_LIVE_UPDATE_ENABLED,
  ENV_LIVE_UPDATE_MAX_PER_MIN,
  ENV_LIVE_UPDATE_STATE_FILE,
} from "./env.js";

export interface NotifyFeaturesOptions {
  pi: ExtensionAPI;
  client: TelegramClient;
  token: string;
  resolveChatId: () => number | string;
  machineOutbound: OutboundSender;
}

export function createNotifyFeatures(
  opts: NotifyFeaturesOptions,
): LiveUpdateTracker | undefined {
  const { pi, client, token, resolveChatId, machineOutbound } = opts;
  // turn-complete auto-notify
  // When a turn ends with a completed plain-text answer (no trailing tool
  // call), a distilling model call crafts an owner update up to
  // braid.telegram.notifyMaxChars (default 1200) and sends it through the SAME
  // outbound seam as telegram_send. Opt-in via BRAID_TG_NOTIFY_ENABLED=1
  // (default OFF — no unsolicited messages). The model call is key-ring-backed
  // via ctx.modelRegistry (never the bot token); the cap is only a
  // guard-fallback. Rate-limited (default 4/min).
  const notifyEnabled = Boolean(env(ENV_NOTIFY_ENABLED));
  const notifyMaxPerMin =
    Number(env(ENV_NOTIFY_MAX_PER_MIN)) || DEFAULT_NOTIFY_MAX_PER_MIN;
  const notifyLog = (m: string, t?: "info" | "warning" | "error") =>
    log(t === "warning" ? "warn" : t === "error" ? "error" : "info", m);
  if (notifyEnabled) {
    const notifyHandler = createTurnNotifyHandler({
      callModel: async (prompts, modelCtx: NotifyModelCtx, opts) => {
        const model = resolveNotifyModel(
          modelCtx.registry,
          modelCtx.sessionModel,
          env(ENV_NOTIFY_MODEL),
        );
        if (!model) return { ok: false, error: "no notify model resolvable" };
        return callCraftModel(modelCtx.registry, model, prompts, {
          ...(opts?.maxTokens != null ? { maxTokens: opts.maxTokens } : {}),
        });
      },
      deliver: async (text) => {
        if (!resolveChatId()) return;
        // A distilled notification is long-form (`rich`): the plain cap does
        // not apply, while the gate still refuses an unparseable body.
        await machineOutbound.send({ text, rich: true, source: "turn-notify" });
      },
      maxPerWindow: notifyMaxPerMin,
    });
    pi.on("turn_end", async (event: unknown, ctx: any) => {
      const modelCtx: NotifyModelCtx = {
        registry: ctx?.modelRegistry ?? {},
        sessionModel: ctx?.model,
      };
      await notifyHandler(event, modelCtx, notifyLog);
    });
  }

  // live-update tracked message
  // When enabled, every inbound owner message IMMEDIATELY pins a "Working…"
  // tracked message (edited in place — idempotent, no new-message spam) and,
  // at turn_end with a completed answer, that message is edited to "✅ Done"
  // plus a SEPARATE rich markdown summary is sent (crafted key-ring-backed via
  // ctx.modelRegistry, never the bot token). Default ON — an explicit
  // BRAID_TG_LIVE_UPDATE_ENABLED=0 disables it (no live-update behavior at
  // all). Edit rate-limited (default 4/min). Independent of the turn-complete
  // auto-notify feature above — that stays entirely intact.
  const liveUpdateEnabled = env(ENV_LIVE_UPDATE_ENABLED) !== "0";
  const liveUpdateMaxPerMin =
    Number(env(ENV_LIVE_UPDATE_MAX_PER_MIN)) || DEFAULT_LIVE_UPDATE_MAX_PER_MIN;
  const liveUpdate: LiveUpdateTracker | undefined = (() => {
    if (!liveUpdateEnabled) return undefined;
    const liveStateFile =
      env(ENV_LIVE_UPDATE_STATE_FILE) ?? defaultLiveUpdateStateFile();
    if (liveStateFile === null) {
      warnUnderivableRoot("live-update tracker refused");
      log(
        "warn",
        "telegram live-update disabled: the state file cannot be derived " +
          "(BRAID_HOME is unset and no absolute home resolves)",
      );
      return undefined;
    }
    const tracker = createLiveUpdateTracker({
      client,
      token,
      // Resolve the owner chat at call time (captured from the first
      // inbound owner message; BRAID_TG_CHAT_ID env is only the fallback).
      chatId: resolveChatId,
      stateFile: liveStateFile,
      maxPerWindow: liveUpdateMaxPerMin,
      log,
    });
    log(
      "info",
      `telegram live-update enabled (default-on; ${ENV_LIVE_UPDATE_ENABLED}=0 to disable, max ${liveUpdateMaxPerMin}/min edits, state: ${liveStateFile})`,
    );
    // turn_end lifecycle keyed on the ACTIVE-WORK REFCOUNT: each turn is
    // one unit of work behind the "Working…".
    //  - terminal non-completed turn (abort/error, or no assistant report):
    //    end("no-report") — on 1→0 the indicator is edited to the honest
    //    terminal state ("⏹️ Turn ended without a report") + state cleared;
    //  - completed plain-text answer: end("done") — on 1→0 it is edited to
    //    "✅ Done" and the final rich summary is delivered;
    //  - trailing-tool-call (toolUse) turns: no end() — work continues next
    //    turn, the indicator stays active (never cleared mid-tool).
    // The refcount means a queue of inbound messages counts as N units and
    // the indicator only resolves when the LAST one completes. If this
    // mapping misses (the agent settles without a clean completion — the
    // Freeze), the agent_settled safety-net below forces the
    // honest completion — the indicator NEVER stays at "Working…" forever.
    pi.on("turn_end", async (event: unknown, ctx: any) => {
      if (isTerminalNoReportTurn(event)) {
        await tracker.end("no-report");
        return;
      }
      if (!shouldNotifyTurnEnd(event)) return; // toolUse etc → stays active
      const finalText = extractFinalText(event);
      if (!finalText) return;
      const craftRich = ctx
        ? createRichCraftHook(
            ctx?.modelRegistry ?? {},
            ctx?.model,
            env(ENV_NOTIFY_MODEL),
          )
        : undefined;
      await tracker.end("done", { resultText: finalText, craftRich });
    });
    return tracker;
  })();
  return liveUpdate;
}
