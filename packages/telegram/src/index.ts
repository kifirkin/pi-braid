/**
 * @pi-braid/telegram — bidirectional Telegram channel.
 *
 * Extension factory registering the outbound tool (`telegram_send`), the
 * poller-ownership tools (`telegram_inbox`, `telegram_poller`) and the inbound
 * long-poll injector. Enabled ONLY when
 * `BRAID_TG_BOT_TOKEN` is present (if-has-token guard): with no token the
 * factory returns immediately — no tool is registered, no poller starts, and
 * nothing crashes (debug log only).
 *
 * Session role: a worker session carries BRAID_SESSION_ROLE=worker, exported
 * into its pane shell before the agent starts (the spawn-worker instruction
 * prints that launch). The factory reads it and returns before
 * registering anything, so a worker gets no surface at all from this
 * extension. This extension is the route to the owner's chat and a worker runs
 * under the seat's own bot token and chat id, so the gate is the whole
 * factory: a per-registration gate leaves the next send path (a turn-end
 * notifier, a lifecycle tracker) free to appear outside it.
 *
 * Live credentials: the TELEGRAM_BOT_TOKEN /
 * TELEGRAM_CHAT_ID / TELEGRAM_ALLOWED_USERS alias names are read as
 * fallbacks to the canonical BRAID_TG_* names (see
 * ENV_ALIASES below) so a later rename is no code change. Voice is
 * config-driven via `braid.telegram.tts` (lib/tts.ts). Ships fully
 * config-driven and unit-testable against fixtures so only live-config
 * values change later.
 *
 * Inbound opt-out: Telegram allows only ONE getUpdates
 * consumer per bot, so every pi instance loading this package would start a
 * long-poll and immediately 409 against the owner's own poller. Set
 * BRAID_TG_POLL_DISABLED (alias TELEGRAM_POLL_DISABLED) to keep the
 * outbound telegram_send tool registered while skipping the inbound poller
 * entirely (no createInboundPoller, no state file, no getUpdates).
 *
 * Inbound injection mechanism (VERIFIED in pi-core source):
 *   pi-core ExtensionAPI exposes `sendUserMessage(content, { deliverAs })`
 *   (dist/core/extensions/types.d.ts:919) which the runtime implements as a
 *   genuine queued user prompt — exactly the agent-zero
 *   `context.communicate(UserMessage(...))` equivalent:
 *     dist/core/agent-session.js:1103 `sendUserMessage()` ->
 *       this.prompt(text, { expandPromptTemplates:false, streamingBehavior:
 *       deliverAs, source:"extension" }) // "Always triggers a turn"
 *   We wire the poller's `onOwnerMessage` to `pi.sendUserMessage(..., {
 *   deliverAs: "steer" })` — while streaming, steer injects the owner
 *   message into the CURRENT turn immediately (agent.steer()); the followUp
 *   mode would queue it as the agent's NEXT task — minutes of inbound lag.
 *
 * Voice: the client implements sendVoiceNote (OGG/Opus) and the tool accepts
 * `voice`/`voiceText`. Delivery routes through the TTS hook populated from
 * `braid.telegram.tts` at boot (edge-tts → ffmpeg ogg/opus by default).
 * `source: "none"` leaves the hook undefined and `voice:true` then returns a
 * clear error (never silently sends text). Text-first delivery.
 *
 * Voice inbound: owner voice notes are received like photos —
 * downloaded to the media dir and delivered with the absolute path — and,
 * when an STT key is configured, transcribed so the receiving agent sees the
 * transcript. Default path is Venice chat/input_audio on the existing
 * AGENT_ZERO_API_KEY (BRAID_TG_STT_MODE=chat, the deployment default); the
 * chat-mode baseUrl defaults from the userland venice catalog — the gateway
 * this key pairs with (absent catalog falls back to Venice direct).
 * BRAID_TG_STT_MODE=transcriptions opts back to the OpenAI-compatible
 * /v1/audio/transcriptions route. Explicit overrides: BRAID_TG_STT_BASE_URL /
 * BRAID_TG_STT_API_KEY / BRAID_TG_STT_MODEL / BRAID_TG_STT_LANGUAGE. Without
 * STT the note still arrives (path + an "unavailable" note) — never dropped.
 *
 * Implementation parts live under `extension/`: the factory, env/logging, inbound
 * delivery, polling, notify wiring, tools and the outbound seams; this entry
 * re-exports the public surface.
 */
export {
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
  ENV_POLLER_LOCK_FILE,
  ENV_VERBOSE,
  ENV_SESSION_ROLE,
  isWorkerRole,
  resolveSessionRole,
  ENV_STT_BASE_URL,
  ENV_STT_API_KEY,
  ENV_STT_MODEL,
  ENV_STT_LANGUAGE,
  ENV_STT_MODE,
  ENV_STT_KEYS,
  ENV_STT_KEYRING_SERVICE,
  ENV_STT_NORMALIZE,
  getSttCounters,
  resolveSttBaseUrl,
  ENV_NOTIFY_ENABLED,
  ENV_NOTIFY_MODEL,
  ENV_NOTIFY_MAX_PER_MIN,
  ENV_LIVE_UPDATE_ENABLED,
  ENV_LIVE_UPDATE_MAX_PER_MIN,
  ENV_LIVE_UPDATE_STATE_FILE,
  WATCHDOG_TG_SIGNAL_KEY,
  PROVIDER_OUTAGE_NOTIFY_KEY,
  TELEGRAM_POLLER_LIVENESS_KEY,
  env,
  setLogSink,
  log,
  formatReplyLine,
  formatOriginLine,
  formatMessageIdLine,
  formatInboundMessage,
  formatInboundBatch,
  isTelegramEnabled,
} from "./extension/index.js";
export type {
  ResolveSttBaseUrlInput,
  TelegramLogSink,
  TelegramExtensionDeps,
} from "./extension/index.js";
export { default } from "./extension/index.js";

// Pause-control public surface
// Re-exported for the CONSUMER (orchestrator): getPauseState() is the read
// seam to check the pause flag before processing inbound; sendControlKeyboard
// / placeControlKeyboard / buildControlKeyboard let the orchestrator place the
// control in a chat (placeControlKeyboard also reads the flag — the poller-start
// placement seam). The flag is a signal for the consumer — this package never
// blocks the poller.
export {
  controlRecordFileFor,
  defaultPauseStateFile,
  getPauseState,
  resolvePauseStateReadFile,
  resolvePauseStateFile,
  sendControlKeyboard,
  placeControlKeyboard,
  buildControlKeyboard,
  loadControlPlacementRecord,
  saveControlPlacementRecord,
  type ControlPlacementRecord,
  type PauseState,
} from "./lib/pause-control.js";
