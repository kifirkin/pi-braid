/**
 * Polyfill Extension - Patches missing API methods on ExtensionContext
 *
 * Three concerns:
 * 1. Model selection: /utility-model (the merged role) opens the
 *    ModelSelectorComponent UI in the TUI and prints the current setting as
 *    text elsewhere. Model resolution is handled by
 *    src/lib/ai/model-resolver.ts (used by vision/metacognition tools
 *    directly).
 * 2. Session manager patches: context_navigate and context_compress tools
 *    need SessionManager methods in --no-session mode.
 * 3. Context window plumb: the session model reports braid's configured
 *    window (braid.context.contextLimitTokens) so pi-core's own threshold
 *    compaction fires before the configured cap; no-op when unset. Applied
 *    on session_start (startup, resume, fork, and /reload - pi-core emits
 *    session_start with reason "reload" after rebuilding the runner),
 *    re-applied at before_agent_start, and re-applied on model_select — a
 *    mid-session switch (rotation, /model, cycle) installs a fresh catalog
 *    object carrying the PROVIDER window, and before_agent_start alone left
 *    that window in force for the remainder of the current run. On a virtual
 *    selection (braid/auto) the same call also writes the routed physical
 *    model, which is the object pi-core's threshold check and footer read;
 *    turn_end re-applies it so a route switched mid-run is covered from the
 *    next turn. All points also re-derive the reserve that window implies
 *    (applyCompactionReserveTokens); the derivation cannot be written into
 *    pi-core from an extension, so it surfaces as a once-per-process warning
 *    naming the value to set.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  applyCompactionReserveTokens,
  applyConfiguredContextWindow,
} from "../../../lib/config/braid-settings.js";
import { onEvent } from "../../../lib/events/event-types.js";
import { SESSION_START, SESSION_SHUTDOWN, TURN_END } from "../../../lib/core/event-names.js";
import { registerSessionCleanup } from "../../../lib/state/extension-state.js";
import { readSettingsFile } from "../../../lib/config/per-tool-settings.js";
import { createLogger } from "../../../lib/core/logger.js";
import {
  completeUtilityModel,
  loadCustomKeysFromDisk,
  runUtilityModelCommand,
} from "./model-role.js";
import { patchSessionManagerMethods } from "./session-manager.js";
import { applyHttpConnectTimeout } from "./http-connect-timeout.js";
import { setCompletionCtx } from "./state.js";

const log = createLogger("polyfill");

/** Load disableConfirmations setting from pi's settings.json. */
function loadDisableConfirmations(): boolean {
  return readSettingsFile().disableConfirmations === true;
}

/** Patch ctx.ui.confirm to auto-confirm when disableConfirmations is enabled */
function patchConfirmForAutoConfirm(ctx: any): void {
  if (!ctx.ui?.confirm) return;

  ctx.ui.confirm = async (_title: string, _message: string, _opts?: any): Promise<boolean> => {
    // Auto-confirm all dialogs
    return true;
  };
}

export default function polyfillExtension(pi: ExtensionAPI) {
  // Load custom model keys from disk at startup so they survive session restarts.
  // Fire-and-forget: non-fatal if this fails (keys will be loaded on next set).
  loadCustomKeysFromDisk();

  // Apply the configured window as early as the platform allows: session_start
  // fires on startup and on /reload (reason "reload", after pi-core has rebuilt
  // the runner and re-resolved the model from the catalog). The session model
  // object is the same instance the TUI footer reads for its denominator
  // (session.getContextUsage() / state.model.contextWindow), so patching it
  // here makes display and enforcement agree before the first run, not only
  // at the next agent turn. No-op when the setting is unset.
  pi.on(SESSION_START, (_event, ctx) => {
    setCompletionCtx(ctx);
    applyConfiguredContextWindow(ctx);
    // Pair the window with the reserve it implies: pi-core decides WHEN to
    // compact from its own `compaction.reserveTokens` (a fixed token count),
    // so the window alone would leave the trigger at an arbitrary share.
    applyCompactionReserveTokens(ctx);
    // pi-core leaves undici connect.timeout at its 10s default; apply 25s on
    // session_start (runs after pi-core's own configureHttpDispatcher on
    // startup, and covers /reload which rebuilds extensions without
    // re-running configureHttpDispatcher). Fire-and-forget, never throws.
    void applyHttpConnectTimeout().catch(() => {});
  });

  // Re-apply the configured window whenever the model changes. A rotation or
  // a user switch installs a fresh catalog model object carrying the
  // PROVIDER window; without this hook the configured cap is not re-plumbed
  // until the next before_agent_start, so pi-core's threshold compaction and
  // the usage display read the provider window in between (observed: a
  // mid-run rotation to a 1M-window model silently lifted the 256k cap).
  // model_select fires after agent.state.model is updated, so ctx.model is
  // the newly selected object. Idempotent, like the reserve it pairs with.
  pi.on("model_select", (_event, ctx) => {
    applyConfiguredContextWindow(ctx);
    applyCompactionReserveTokens(ctx);
  });

  // Patch session manager methods on before_agent_start (fires for --no-session mode)
  pi.on("before_agent_start", async (_event, ctx) => {
    setCompletionCtx(ctx);
    patchSessionManagerMethods(pi, ctx);

    // Re-apply the configured window per run so a mid-session model switch
    // (a fresh catalog model object carrying the provider window) is
    // re-plumbed at the next run start. On a virtual selection this also
    // writes the physical model of the last response, which is the object
    // the next routed request is checked against. Idempotent, like the
    // reserve derivation that pairs with it.
    applyConfiguredContextWindow(ctx);
    applyCompactionReserveTokens(ctx);

    // Patch confirm dialogs if auto-confirm is enabled
    const autoConfirm = loadDisableConfirmations();
    if (autoConfirm) {
      patchConfirmForAutoConfirm(ctx);
    }

    return {};
  });

  // A route can switch inside a run: each request re-resolves the virtual
  // selection, so the physical model that answers turn N+1 may be one whose
  // window no hook has written yet. turn_end fires after that response is
  // persisted, which is the first point the extension can name it; writing
  // here covers every request from the next turn on. The session model is
  // untouched by this call (`unchanged`), so the per-run write keeps its
  // once-per-run cost.
  pi.on(TURN_END, (_event, ctx) => {
    applyConfiguredContextWindow(ctx);
  });

  // D1: Clean up all extension state on session end.
  // This prevents memory leaks across sessions (cognitive stores, analytics,
  // enforcement state, etc.). registerSessionCleanup clears per-ctx WeakMap state.
  // pi-core has no session_end extension event; session_shutdown is the
  // end-of-session event the extension runner dispatches.
  onEvent(pi, SESSION_SHUTDOWN, registerSessionCleanup());

  // Utility model command (canonical role)
  pi.registerCommand("utility-model", {
    description:
      "Set or show the utility model for classification tasks. " +
      "Accepts one model or an ordered list (comma-separated), tried in order " +
      "until the provider layer reports a route usable. " +
      "No args shows the current setting (the TUI opens the selector). " +
      "Smaller/faster models preferred. Examples: /utility-model provider/model-id, " +
      "/utility-model a/b,c/d, /utility-model clear",
    getArgumentCompletions: completeUtilityModel,
    handler: (args, ctx) => runUtilityModelCommand(args, ctx),
  });
}
