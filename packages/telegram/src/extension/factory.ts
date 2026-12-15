/**
 * Extension factory: role/token/state gates, config resolution, outbound seams
 * and the tool/lifecycle registrations. Package overview lives in `../index.ts`.
 */
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  createTelegramClient,
  type TelegramFetch,
  type TelegramUpdate,
} from "../lib/telegram-client.js";
import { inboundQueueFileFor } from "../lib/inbound-queue.js";
import { pollerAutoStartFor } from "../lib/telegram-settings.js";
import { populateVoiceTts } from "../lib/tts.js";
import { createOutboundSender } from "../lib/notify/outbound.js";
import {
  defaultStateFilePath,
  setPathRefusalSink,
  warnUnderivableRoot,
} from "../lib/state-paths.js";
import { isWorkerRole } from "../lib/session-role.js";
import { setIdentitySessionSource } from "../lib/identity.js";
import {
  controlRecordFileFor,
  handlePauseCallbackQuery,
  placeControlKeyboard,
  resolvePauseStateFile,
  getPauseState as readPauseState,
  type PauseCallbackQuery,
} from "../lib/pause-control.js";
import { handleDecisionCallbackQuery } from "../lib/decision-buttons.js";
import {
  env,
  log,
  setLogSink,
  parseAllowedUsers,
  type TelegramExtensionDeps,
  ENV_TOKEN,
  ENV_CHAT_ID,
  ENV_ALLOWED_USERS,
  ENV_STATE_FILE,
  ENV_MEDIA_DIR,
  ENV_POLL_INTERVAL_MS,
  ENV_COALESCE_WINDOW_MS,
  DEFAULT_COALESCE_WINDOW_MS,
  ENV_POLL_DISABLED,
  ENV_POLL_ENABLED,
  TELEGRAM_POLLER_LIVENESS_KEY,
} from "./env.js";
import {
  describePollerStartRefusal,
  isPollerRunning,
  isPollerWanted,
  startSingletonPoller,
  suspendPollerForReload,
} from "./poller.js";
import { resolveSttConfig } from "./stt.js";
import { createNotifyFeatures } from "./notify.js";
import { createInboundDelivery } from "./inbound.js";
import { registerSendTool } from "./send-tool.js";
import { registerChannelTools } from "./channel-tools.js";
import { publishOutboundSeams } from "./seams.js";

export default async function telegramExtension(
  pi: ExtensionAPI,
  deps?: TelegramExtensionDeps,
): Promise<void> {
  // The collision gate below needs a live ExtensionContext to ask pi's
  // supported idle question (ctx.isIdle()); the poller callbacks that deliver
  // owner messages have no handler context, so the lifecycle handlers refresh
  // this reference. A replaced session makes the old context throw on access;
  // the gate then treats the session as idle and delivers immediately.
  let liveCtx: ExtensionContext | undefined;

  /**
   * Session the live context belongs to, or undefined when it cannot name one.
   * `sessionManager` is a member of the ExtensionContext (read-only view), so
   * this is the same capture pattern as the idle gate; a context from a
   * replaced session throws on access and answers "unknown".
   */
  function currentSessionId(): string | undefined {
    try {
      return liveCtx?.sessionManager?.getSessionId();
    } catch {
      return undefined;
    }
  }

  // TUI notify sink (native pi-core pattern)
  // The factory's ExtensionAPI has no `ui`; the session_start handler is the
  // first context carrying ctx.ui.notify. In RPC/print/headless runs pi hands
  // notify a no-op, so these lines are inert there; cleared on shutdown so no
  // stale reference outlives the session. Gates every log() call whether or
  // not the guard below lets the channel start.
  pi.on("session_start", (_event, ctx) => {
    liveCtx = ctx;
    setLogSink(ctx?.ui?.notify ? ctx.ui.notify.bind(ctx.ui) : undefined);
  });
  pi.on("session_shutdown", (_event, _ctx) => {
    liveCtx = undefined;
    setLogSink(undefined);
  });

  // publish the live poller probe for the awareness whisper's TG row
  // (see TELEGRAM_POLLER_LIVENESS_KEY above). Written before the if-has-token
  // guard so no-token deployments (poller can never start) read "stopped",
  // not "unknown". The probe reads the module-local poller singleton live on
  // every call, so start/stop/silent-death are all captured without per-event
  // wiring; each factory run (including post-reload) re-binds the slot.
  // global slot "__braid_tg_poller_liveness" (key constant in ./env.ts)
  (globalThis as Record<string, unknown>)[TELEGRAM_POLLER_LIVENESS_KEY] = () =>
    isPollerRunning();

  // Route a refused braid path through the TUI-safe log (never console.*),
  // exactly like log() itself: silent until a session binds the notify sink.
  setPathRefusalSink((message) => log("warn", message));

  // Session role gate: a worker session has no path to the owner through this
  // extension. The marker the orchestrator exports into the worker's pane shell
  // is read here, and the factory returns before it registers anything: no
  // telegram_send, no published send seam, no lifecycle handler that would
  // send on turn_end, no poller, no command. Structural rather than a list of
  // registrations, because a list is what the next send path gets added
  // beside. The read-only poller liveness probe published above stays: a
  // worker owns no poller, and "stopped" is its true reading.
  if (isWorkerRole()) {
    log("info", "telegram: worker session, no outbound surface registered");
    return;
  }

  // if-has-token guard
  const token = env(ENV_TOKEN);
  if (!token) {
    log(
      "debug",
      `${ENV_TOKEN} is not set — telegram tools NOT registered (if-has-token guard). Set ${ENV_TOKEN} to enable the Telegram channel.`,
    );
    return;
  }
  log("info", `Telegram channel enabled (${ENV_TOKEN} present)`);

  // The label's session field: registered as a GETTER, not a value, because
  // there is no context yet at load and a reload replaces the one there is.
  // `lib/identity.ts` prefers it to `process.env` for the reason in that
  // file's header: pi deletes PI_SESSION_ID from the environment it hands an
  // extension, so a label read from the environment said "session unknown" in
  // every message. Registered before the first send path exists, so no
  // automatic message can be planned without it.
  setIdentitySessionSource(currentSessionId);

  const chatIdEnv = env(ENV_CHAT_ID);
  const allowedUsers = parseAllowedUsers(env(ENV_ALLOWED_USERS));
  const stateFile = env(ENV_STATE_FILE) ?? defaultStateFilePath();
  // No absolute braid root and no explicit BRAID_TG_STATE_FILE: every inbound
  // surface here needs offset persistence (a poller without it re-delivers,
  // an inbox pull without it duplicates), so the channel refuses to register
  // instead of running with state that cannot be written. Same shape as the
  // token guard above; a pinned deployment is unaffected.
  if (stateFile === null) {
    warnUnderivableRoot("telegram channel refused");
    log(
      "error",
      "telegram channel NOT registered: no braid state file can be derived " +
        "(BRAID_HOME is unset and no absolute home resolves). Set BRAID_HOME " +
        `(or ${ENV_STATE_FILE}) to an absolute path.`,
    );
    return;
  }
  // The delivery hold (see the delivery block below) is a file beside the offset
  // state, so BRAID_TG_STATE_FILE governs both and a deployment or test that
  // redirects the state directory redirects the hold with it — one knob, no
  // second config key to document.
  const inboundQueueFile = inboundQueueFileFor(stateFile);
  const interval = Number(env(ENV_POLL_INTERVAL_MS)) || 1500;
  // Coalescing window (see the collision-aware delivery block below): invalid
  // or negative values fall back to the default; 0 is a legal "next tick".
  const coalesceWindowMs = (() => {
    const parsed = Number(env(ENV_COALESCE_WINDOW_MS));
    return Number.isFinite(parsed) && parsed >= 0
      ? parsed
      : DEFAULT_COALESCE_WINDOW_MS;
  })();
  const fetchImpl = deps?.fetch ?? (globalThis.fetch as TelegramFetch);
  const client = createTelegramClient({ fetch: fetchImpl });

  // Inline-keyboard pause/resume control
  // The pause flag is a signal for the CONSUMER (the orchestrator reads it via
  // the exported getPauseState()); this handler only persists the flag and
  // keeps the control keyboard in sync — it never blocks the poller or the
  // core loop. Config via settings (braid.telegram.pauseStateFile), not env;
  // the default file lives under the braid root (see lib/state-paths.ts) and
  // reads fall back to the pre-move agent-dir copy.
  const pauseStateFile = resolvePauseStateFile();
  const handleCallbackQuery = async (update: TelegramUpdate): Promise<void> => {
    const cq = update.callback_query;
    if (!cq?.id) return;
    // Decision taps first: a well-formed `dec:` payload is acknowledged and
    // handed to the SAME inbound delivery path as a text message (coalescing,
    // steer handoff; callbacks are not pause-gated, as today). Everything else —
    // pause/resume/status and unknown data — keeps the control handler's path
    // byte-for-byte.
    const decision = await handleDecisionCallbackQuery(
      { client, token, log },
      update,
    );
    if (decision.handled) {
      // Awaited so the hold is persisted before the poller confirms the offset
      // (same durability rule the text path's onOwnerMessage await carries).
      if (decision.delivery) await deliverOwnerMessage(decision.delivery);
      return;
    }
    await handlePauseCallbackQuery(
      { client, token, stateFile: pauseStateFile, log },
      cq as unknown as PauseCallbackQuery,
    );
  };

  // Every automatic owner message goes through ONE gate: it resolves the
  // wire format once, validates an HTML body against Telegram's parser, and
  // refuses a body that would ship plain over the tweet-length cap. The chat
  // is resolved per send (the owner chat is captured at first inbound).
  const machineOutbound = createOutboundSender({
    client,
    token,
    chatId: () => resolveChatId(),
    log,
  });

  publishOutboundSeams({
    machineOutbound,
    resolveChatId: () => resolveChatId(),
  });

  // voice inbound STT config
  // One config object threaded to both inbound consumers (poller + inbox);
  // absent apiKey means voice notes are still received (delivered as the saved
  // path) but not transcribed.
  const stt = await resolveSttConfig();
  // Outbound target: explicit BRAID_TG_CHAT_ID first; once the owner DMs the
  // bot (first-message bootstrap), capture the real private chat.id so the
  // tool can reply without BRAID_TG_CHAT_ID being set.
  let ownerChatId: number | string | undefined = chatIdEnv;
  const resolveChatId = (): number | string =>
    ownerChatId ?? (allowedUsers[0] as number | string | undefined) ?? 0;

  // Control-keyboard placement
  // The owner must actually SEE the ⏸/▶️/📊 control — placement is wired at the
  // POLLER-START seam: every time the background poller starts (env auto-start
  // at boot, /telegram enable, telegram_poller enable) the persisted pause flag
  // is read and placeControlKeyboard puts the control in the owner chat.
  // Delivery-neutral: nothing self-sends on import — THIS factory (the entity
  // that owns the inbound poller) places. When the owner chat is not yet known
  // at start (no BRAID_TG_CHAT_ID and no allow-list — pure first-message
  // bootstrap) placement is DEFERRED and fires once the first owner message
  // captures ownerChatId (deliverOwnerMessage → flushDeferredControlPlacement).
  // ACROSS boots the control is found through the placement record beside the
  // pause state (lib/state-paths.ts): the next process edits that message in
  // place, so a restart refreshes the control instead of stacking another one.
  // Post-resume correctness is already cheap: the callback handler edits the
  // SAME keyboard in place (editMessageText) on every tap, so pause/resume
  // refresh in place — no per-transition re-send/spam.
  const controlRecordFile = controlRecordFileFor(pauseStateFile);
  let controlPlacement: "idle" | "placed" | "deferred" = "idle";
  // Arrow const (not a hoisted declaration) so `token` stays narrow-typed to
  // `string` inside this closure — the same pattern live-update/turn-notify use.
  const placeControlKeyboardOnce = async (): Promise<void> => {
    if (controlPlacement === "placed") return; // already resolved in this boot
    const outcome = await placeControlKeyboard(resolveChatId(), {
      client,
      token,
      // Same reader the poller pause gate uses — placement and gate always agree.
      getPauseState: readPauseState,
      // Beside the pause state, so a redirected pause state takes the record with it.
      recordFile: controlRecordFile,
      log,
    });
    controlPlacement = outcome.deferred ? "deferred" : "placed";
  };
  function flushDeferredControlPlacement(): void {
    if (controlPlacement !== "deferred") return;
    controlPlacement = "idle"; // one-shot retry now that the owner chat is known
    void placeControlKeyboardOnce();
  }

  // Voice TTS source: resolved once at factory start from `braid.telegram.tts`
  // in ~/.pi/agent/settings.json (config shape and defaults in lib/tts.ts).
  // populateVoiceTts() returns undefined when synthesis is disabled
  // (`source: "none"`), which keeps the voice-refusal path in tool-logic.ts
  // intact — voice:true errors, it never silently sends text.
  const voiceTts = populateVoiceTts();

  // Outbound tool (telegram_send)
  registerSendTool({ pi, client, token, resolveChatId, voiceTts });

  const liveUpdate = createNotifyFeatures({
    pi,
    client,
    token,
    resolveChatId,
    machineOutbound,
  });

  const { deliverOwnerMessage, clearCoalesceTimer } = createInboundDelivery({
    pi,
    inboundQueueFile,
    coalesceWindowMs,
    liveUpdate,
    getLiveCtx: () => liveCtx,
    setLiveCtx: (ctx) => {
      liveCtx = ctx;
    },
    currentSessionId,
    onOwnerMessageCaptured: (message) => {
      if (ownerChatId === undefined) ownerChatId = message.chatId;
      flushDeferredControlPlacement();
    },
  });

  registerChannelTools({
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
    pidAlive: deps?.pidAlive,
  });

  // Background poller — default OFF
  // BRAID_TG_POLL_DISABLED is still parsed: the poller auto-starts only when
  // it is unset AND BRAID_TG_POLL_ENABLED is set. BRAID_TG_POLL_ENABLED opts
  // in explicitly.
  const pollDisabled = Boolean(env(ENV_POLL_DISABLED));
  // Two ways in: the env var, or a settings entry naming this working directory
  // (`braid.telegram.pollerAutoStart`, read through the same uncached reader the
  // caps use, so an edit applies without a restart). The settings path is the
  // one that survives a hand-started session after a reboot, which is the case
  // that left the owner with no channel at all.
  const pollByCwd = pollerAutoStartFor(process.cwd());
  const pollEnabled = Boolean(env(ENV_POLL_ENABLED)) || pollByCwd;

  if (pollDisabled) {
    log(
      "info",
      `telegram background poller disabled by ${ENV_POLL_DISABLED} (default-off; all tools + commands still registered)`,
    );
  } else if (pollEnabled) {
    // Explicit env-level opt-in: start the poller at extension load (legacy
    // behavior path — the owner can also start via /telegram enable).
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
      startedBy: env(ENV_POLL_ENABLED)
        ? `${ENV_POLL_ENABLED}=1`
        : "settings:pollerAutoStart",
      onStart: () => void placeControlKeyboardOnce(),
      pidAlive: deps?.pidAlive,
    });
    if (!outcome.started && outcome.reason !== "already-running") {
      log(
        outcome.reason === "lock-held" ? "warn" : "info",
        `telegram poller not auto-started (${env(ENV_POLL_ENABLED) ? `${ENV_POLL_ENABLED}=1` : "settings:pollerAutoStart"}): ${describePollerStartRefusal(outcome)}`,
      );
    }
  } else {
    log(
      "info",
      `telegram background poller default-off (set ${ENV_POLL_ENABLED}=1, name this cwd in braid.telegram.pollerAutoStart, or use /telegram enable or the telegram_poller tool)`,
    );
  }

  // Shutdown cleanup
  // Session_shutdown fires on EVERY agent-session reload
  // (reload() → emit session_shutdown → rebuilt runtime → emit session_start
  // reason:reload). Killing the poller here and never restarting it would
  // strand the inbound channel silently after every reload. Preserve intent:
  // stop the stale poller
  // (its callbacks hold the old runtime) but remember it was wanted; the
  // session_start re-arm below brings it back with fresh bindings. A real
  // process exit tears the whole process down anyway — the flag is harmless.
  // NOT stopSingletonPoller() here: that clears the intent flag, but the
  // poller being stopped by a reload is a lifecycle side effect, not an
  // error.
  pi.on("session_shutdown", () => {
    // The window timer belongs to THIS closure; a reload tears the closure
    // down, so cancel it here. The hold file is the durable half, and the
    // next session_start rehydrates into a fresh window.
    clearCoalesceTimer();
    suspendPollerForReload();
  });

  // Poller self-heal across reloads
  // reload() emits session_start with reason "reload" (agent-session.js:2928)
  // after rebuilding the runtime — the seam where the inbound channel is
  // restored with FRESH bindings instead of silently dying.
  pi.on("session_start", () => {
    if (isPollerWanted() && !isPollerRunning()) {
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
        startedBy: "session_start auto-restart",
        onStart: () => void placeControlKeyboardOnce(),
        pidAlive: deps?.pidAlive,
      });
      if (outcome.started) {
        log("info", "telegram poller auto-restarted after session reload");
      } else if (outcome.reason === "lock-held") {
        log(
          "warn",
          `telegram poller auto-restart refused: ${describePollerStartRefusal(outcome)}`,
        );
      }
    }
  });
}
