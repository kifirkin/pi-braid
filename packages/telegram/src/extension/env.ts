/**
 * Env configuration, cross-process seam keys, the TUI-safe logger and the
 * extension's injectable dependency contract.
 */
import type { TelegramFetch } from "../lib/telegram-client.js";
import { DEFAULT_STT_CHAT_BASE_URL } from "../lib/transcribe.js";

// Env configuration (mirrors providers' env-key conventions)

export const ENV_TOKEN = "BRAID_TG_BOT_TOKEN";
export const ENV_CHAT_ID = "BRAID_TG_CHAT_ID";
export const ENV_ALLOWED_USERS = "BRAID_TG_ALLOWED_USERS";
export const ENV_STATE_FILE = "BRAID_TG_STATE_FILE";
export const ENV_MEDIA_DIR = "BRAID_TG_MEDIA_DIR";
export const ENV_POLL_INTERVAL_MS = "BRAID_TG_POLL_INTERVAL_MS";
/**
 * Coalescing window (ms) for inbound owner messages: a burst is handed over
 * as ONE user message when the window closes, idle or busy, because the
 * handoff is a steer that reaches the running turn instead of waiting for
 * the next idle boundary. Anchored at the FIRST arrival (never reset by
 * later arrivals), so a lone message is delayed by at most one window; the
 * default is longer than the default poll interval, so a burst split across
 * poll cycles still coalesces. `0` closes the window on the next tick.
 * Tests set it small.
 */
export const ENV_COALESCE_WINDOW_MS = "BRAID_TG_COALESCE_WINDOW_MS";
export const DEFAULT_COALESCE_WINDOW_MS = 2000;
export const ENV_POLL_DISABLED = "BRAID_TG_POLL_DISABLED";
export const ENV_POLL_ENABLED = "BRAID_TG_POLL_ENABLED";
/** Machine-wide poller ownership lock (BRAID_HOME-overridable default). */
export const ENV_POLLER_LOCK_FILE = "BRAID_TG_POLLER_LOCK_FILE";
export const ENV_VERBOSE = "BRAID_TG_VERBOSE";

// session role (poller ownership)
// The marker the orchestrator seat exports into a worker's pane before pi
// starts. Only "worker" changes behavior; unset/seat keeps the default.
export {
  ENV_SESSION_ROLE,
  isWorkerRole,
  resolveSessionRole,
} from "../lib/session-role.js";
// voice inbound STT
export const ENV_STT_BASE_URL = "BRAID_TG_STT_BASE_URL";
export const ENV_STT_API_KEY = "BRAID_TG_STT_API_KEY";
export const ENV_STT_MODEL = "BRAID_TG_STT_MODEL";
export const ENV_STT_LANGUAGE = "BRAID_TG_STT_LANGUAGE";
export const ENV_STT_MODE = "BRAID_TG_STT_MODE";
export const ENV_STT_KEYS = "BRAID_TG_STT_KEYS";
export const ENV_STT_KEYRING_SERVICE = "BRAID_TG_STT_KEYRING_SERVICE";
export const ENV_STT_NORMALIZE = "BRAID_TG_STT_NORMALIZE";

/** STT runtime counters (attempts, successes by candidate index,
 *  normalizations applied, failures by class) — read-only snapshot. */
export { getSttCounters } from "../lib/stt-keys.js";

/** Input for the pure STT baseUrl resolver (testable seam). */
export interface ResolveSttBaseUrlInput {
  /** BRAID_TG_STT_BASE_URL value (undefined when unset). Always wins. */
  env?: string;
  /** readCatalogBaseUrl() result (null when the catalog is absent/invalid). */
  catalogBaseUrl?: string | null;
  /** STT mode; the catalog default applies to "chat" only (default "chat"). */
  mode?: "transcriptions" | "chat";
}

/**
 * Pure STT baseUrl resolution. Precedence: explicit env override > catalog-
 * derived baseUrl (chat mode only) > legacy Venice-direct default. The
 * catalog is consulted for CHAT mode only — it is a chat-completions proxy,
 * not an /audio/transcriptions route. `??`-semantics on env: an empty-string
 * override still wins (an empty string is not the default).
 */
export function resolveSttBaseUrl(input: ResolveSttBaseUrlInput): string {
  if (input.env != null) return input.env;
  if (input.catalogBaseUrl && (input.mode ?? "chat") === "chat") {
    return input.catalogBaseUrl;
  }
  return DEFAULT_STT_CHAT_BASE_URL;
}

// turn-complete auto-notify
export const ENV_NOTIFY_ENABLED = "BRAID_TG_NOTIFY_ENABLED";
export const ENV_NOTIFY_MODEL = "BRAID_TG_NOTIFY_MODEL";
export const ENV_NOTIFY_MAX_PER_MIN = "BRAID_TG_NOTIFY_MAX_PER_MIN";
// live-update tracked message
export const ENV_LIVE_UPDATE_ENABLED = "BRAID_TG_LIVE_UPDATE_ENABLED";
export const ENV_LIVE_UPDATE_MAX_PER_MIN = "BRAID_TG_LIVE_UPDATE_MAX_PER_MIN";
export const ENV_LIVE_UPDATE_STATE_FILE = "BRAID_TG_LIVE_UPDATE_STATE_FILE";

// Watchdog tg-signal seam (cross-package)
// Publish a 1-line plain-text sender for the core watchdog's optional remote
// signal (escalation "keeps the remote canary warm": in-session wake whisper
// +, when tg is up, a compact 1-line tg ping). Core reads the slot at
// escalate time; an absent slot (telegram not loaded) makes the optional
// signal a silent no-op. Same process-global seam pattern as the tunnel hub
// and providers' key-ring feedback — the literal MUST stay in sync with
// packages/core/src/lib/state/global-state.ts WATCHDOG_TG_SIGNAL_KEY.
export const WATCHDOG_TG_SIGNAL_KEY = "__braid_watchdog_tg_signal";

// Provider-outage notify seam (cross-package)
// Publish a plain-text sender for the providers outage watchdog: a provider
// connectivity outage holds the agent loop, so its alert cannot ride the
// in-session whisper path — it goes straight out through the same
// resolveChatId + client.sendMessage route every telegram tool uses. The
// watcher reads the slot at transition time and treats an absent slot (no
// token, or telegram not loaded) as "no owner alert channel"; the literal
// MUST stay in sync with packages/providers/outage-watch.ts
// PROVIDER_OUTAGE_NOTIFY_KEY. The sender returns false on any send failure
// so the watcher can release its cross-process dedupe claim.
export const PROVIDER_OUTAGE_NOTIFY_KEY = "__braid_provider_outage_notify";

// TG poller liveness seam (cross-package)
// Publish a live poller probe for the prompt-builder's awareness whisper: the
// "TG inbound" catalog row must not assert reachability when the poller is
// not running (the poller died silently three times while the row kept
// asserting). Core owns the registry at
// packages/core/src/lib/state/telegram-poller-liveness.ts; the literal is
// mirrored here because this package has no core dep — same seam pattern as
// the tunnel hub and the tg-signal sender above.
export const TELEGRAM_POLLER_LIVENESS_KEY = "__braid_tg_poller_liveness";

/**
 * Owner-side env aliases: TELEGRAM_* and BRAID_TG_* both resolve, BRAID_TG_*
 * first. It wins when set;
 * TELEGRAM_* is read only as a fallback, so deployments using the TELEGRAM_*
 * names keep working unchanged, and a rename to BRAID_TG_* is a no-op. Const
 * names stay BRAID_TG_* (tests reference them).
 */
const ENV_ALIASES: Record<string, string | undefined> = {
  [ENV_TOKEN]: "TELEGRAM_BOT_TOKEN",
  [ENV_CHAT_ID]: "TELEGRAM_CHAT_ID",
  [ENV_ALLOWED_USERS]: "TELEGRAM_ALLOWED_USERS",
  [ENV_STATE_FILE]: "TELEGRAM_STATE_FILE",
  [ENV_MEDIA_DIR]: "TELEGRAM_MEDIA_DIR",
  [ENV_POLL_INTERVAL_MS]: "TELEGRAM_POLL_INTERVAL_MS",
  [ENV_COALESCE_WINDOW_MS]: "TELEGRAM_COALESCE_WINDOW_MS",
  [ENV_POLL_DISABLED]: "TELEGRAM_POLL_DISABLED",
  [ENV_POLL_ENABLED]: "TELEGRAM_POLL_ENABLED",
  [ENV_POLLER_LOCK_FILE]: "TELEGRAM_POLLER_LOCK_FILE",
  [ENV_VERBOSE]: "TELEGRAM_VERBOSE",
  [ENV_STT_BASE_URL]: "TELEGRAM_STT_BASE_URL",
  [ENV_STT_API_KEY]: "TELEGRAM_STT_API_KEY",
  [ENV_STT_MODEL]: "TELEGRAM_STT_MODEL",
  [ENV_STT_LANGUAGE]: "TELEGRAM_STT_LANGUAGE",
  [ENV_STT_MODE]: "TELEGRAM_STT_MODE",
  [ENV_STT_KEYS]: "TELEGRAM_STT_KEYS",
  [ENV_STT_KEYRING_SERVICE]: "TELEGRAM_STT_KEYRING_SERVICE",
  [ENV_STT_NORMALIZE]: "TELEGRAM_STT_NORMALIZE",
  [ENV_NOTIFY_ENABLED]: "TELEGRAM_NOTIFY_ENABLED",
  [ENV_NOTIFY_MODEL]: "TELEGRAM_NOTIFY_MODEL",
  [ENV_NOTIFY_MAX_PER_MIN]: "TELEGRAM_NOTIFY_MAX_PER_MIN",
  [ENV_LIVE_UPDATE_ENABLED]: "TELEGRAM_LIVE_UPDATE_ENABLED",
  [ENV_LIVE_UPDATE_MAX_PER_MIN]: "TELEGRAM_LIVE_UPDATE_MAX_PER_MIN",
  [ENV_LIVE_UPDATE_STATE_FILE]: "TELEGRAM_LIVE_UPDATE_STATE_FILE",
};

/**
 * Lookup one config key: canonical BRAID_TG_* value if set, else the
 * TELEGRAM_* alias (if any). Trimmed; empty counts as unset. Exported so
 * tests can assert which name wins.
 */
export function env(name: string): string | undefined {
  const canonical = process.env[name]?.trim();
  if (canonical) return canonical;
  const alias = ENV_ALIASES[name];
  const fallback = alias ? process.env[alias]?.trim() : undefined;
  return fallback ? fallback : undefined;
}

/** Comma-separated allow-list: numeric ids and/or @usernames. */
export function parseAllowedUsers(envValue?: string): Array<number | string> {
  const allowed: Array<number | string> = [];
  const chatId = env(ENV_CHAT_ID);
  if (chatId && /^\d+$/.test(chatId)) allowed.push(Number(chatId));
  for (const entry of (envValue ?? "").split(",")) {
    const s = entry.trim();
    if (!s) continue;
    if (/^\d+$/.test(s)) allowed.push(Number(s));
    else allowed.push(s);
  }
  return allowed;
}

/**
 * TUI-safe log sink — notify-shaped, same signature as pi's `ctx.ui.notify`
 * (`(message, type: "info" | "warning" | "error")`). The factory binds it to
 * the session's `ctx.ui.notify`; in headless/RPC/print runs (or with no sink
 * set) it stays undefined and log() is SILENT — never console.*.
 */
export type TelegramLogSink = (
  message: string,
  type: "info" | "warning" | "error",
) => void;

/** Module-level notify sink (native pi-core pattern — see core's logger.ts). */
let logSink: TelegramLogSink | undefined;

/**
 * Set (or clear) the log sink log() routes through. The extension factory
 * binds this to `ctx.ui.notify` on `session_start` (the factory's ExtensionAPI
 * has no `ui` — only event/command contexts do) and clears it on
 * `session_shutdown`. With NO sink configured — headless/RPC/print modes or
 * before the first session — warn/error are SILENT. Never console.*, so the
 * TUI input field never sees a telegram line.
 */
export function setLogSink(sink: TelegramLogSink | undefined): void {
  logSink = sink;
}

/** Join extra args into the notify message (Errors become their message). */
function logDetail(rest: unknown[]): string {
  if (rest.length === 0) return "";
  return ` ${rest.map((v) => (v instanceof Error ? v.message : String(v))).join(" ")}`;
}

/**
 * Extension logger (TUI-safe).
 *
 * warn+error route through the `setLogSink(ctx.ui.notify)` sink and NEVER
 * console.*: any console write from an extension in the live pi TUI is
 * restored into the owner's INPUT line and corrupts it. With no sink bound
 * (headless/print runs or before the first session_start) they are SILENT.
 * debug+info emit NOTHING by default — same TUI-corruption reason — unless
 * BRAID_TG_VERBOSE=1 (alias TELEGRAM_VERBOSE), which routes them through the
 * sink as info toasts (still never console). inbound-poller.ts throttles the
 * repeating poll failures; this gate closes the remaining
 * stdout path. Exported so tests can pin the default-silent no-console
 * contract.
 */
export function log(
  level: "debug" | "info" | "warn" | "error",
  message: string,
  ...rest: unknown[]
): void {
  if (level === "debug" || level === "info") {
    if (!env(ENV_VERBOSE)) return; // default: zero output
    logSink?.(`[telegram] ${message}${logDetail(rest)}`, "info");
    return;
  }
  // warn/error: sink only; no sink → silent (never console.*).
  logSink?.(
    `[telegram] ${message}${logDetail(rest)}`,
    level === "warn" ? "warning" : "error",
  );
}
/** if-has-token guard predicate (exported for tests). */
export function isTelegramEnabled(): boolean {
  return Boolean(env(ENV_TOKEN));
}

/** Injectable dependencies for tests (fixture pattern); defaults match the live runtime. */
export interface TelegramExtensionDeps {
  /** Injectable fetch (tests use a recorded-fixture fake; defaults to globalThis.fetch). */
  fetch?: TelegramFetch;
  /** Live-pid probe for the ownership lock (tests inject; default process.kill(pid, 0)). */
  pidAlive?: (pid: number) => boolean;
}
