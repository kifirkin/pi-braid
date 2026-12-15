/**
 * Shared vocabulary of the inbound poller: message and provenance shapes,
 * poller options and results, and the module's exported constants.
 */

import type { PauseState } from "../pause-control.js";
import type { TelegramFetch, TelegramUpdate } from "../telegram-client.js";
import type { SttConfig } from "../transcribe.js";

/**
 * One-line cap for the quoted excerpt. The excerpt is untrusted text copied
 * into the prompt header, so it is hard-capped: a multi-KB replied message
 * would ride into every reply for no gain.
 */
export const REPLY_EXCERPT_MAX_CHARS = 120;

/**
 * The message the owner replied to.
 *
 * Carried on the received message rather than resolved on demand: a lookup
 * would put a getMessage round trip inside the receive path, where a failure
 * costs the owner a delivered message, and the update already holds the
 * reference.
 */
export interface IncomingReplyContext {
  /** `message_id` of the replied message — the name the owner can point at. */
  messageId: number;
  /**
   * Who sent the replied message. "agent" and "owner" mean different things,
   * and conflating them misleads worse than silence: "yes, that one" answering
   * our own message is a confirmation, answering the owner's is a correction.
   * "unknown" is a sender Telegram omitted, or a bot that is not provably ours
   * (a message forwarded from another bot).
   */
  author: "agent" | "owner" | "unknown";
  /**
   * Sanitised one-line excerpt of the replied message's text (or its caption
   * when it carried no text), capped at REPLY_EXCERPT_MAX_CHARS. Absent when
   * the replied message carried neither.
   */
  excerpt?: string;
}

/**
 * One-line cap for an origin's display name (channel title, the name a hidden
 * sender exposes, a user's name). Same reasoning as REPLY_EXCERPT_MAX_CHARS:
 * the name is untrusted text (a channel title is whatever its owner typed)
 * copied into the envelope header, so it is hard-capped too.
 */
export const ORIGIN_NAME_MAX_CHARS = 80;

/**
 * Where a forwarded message came from, as Telegram describes it.
 *
 * Read from `Message.forward_origin`, the field Bot API 7.0 introduced in
 * place of the six `forward_*` fields; that older shape is still read and
 * marked `legacy`. Four kinds, and each carries only what Telegram actually
 * sends: a `hidden_user` origin has a name and NO id, a `user` origin has a
 * user id and no message id, and only `chat`/`channel` origins carry a chat id
 * plus a message id, which is the pair a link can be built from.
 */
export interface IncomingForwardOrigin {
  kind: "user" | "hidden_user" | "chat" | "channel";
  /**
   * Display name: the origin chat's title, the name a hidden sender chose to
   * expose, or a user's name. Absent when Telegram sent none, never filled in.
   */
  name?: string;
  /** Sender user id of a `user` origin. A USER id, never a chat id. */
  userId?: number;
  /** Bot API id of the origin chat, for `chat` and `channel` origins. */
  chatId?: number;
  /** Public username of the origin chat, when it has one. */
  username?: string;
  /** `author_signature` of the original post, when that post was signed. */
  signature?: string;
  /** Publication time AT THE ORIGIN, ISO 8601, from `origin.date`. */
  dateIso?: string;
  /** `message_id` of the original post inside the origin chat. */
  messageId?: number;
  /** t.me link, reconstructed only when the origin carries both ids. */
  link?: string;
  /** True when the update carried the pre-7.0 `forward_*` shape instead. */
  legacy?: true;
}

/**
 * Which clock a consumer holding a timestamp of this message is holding.
 *
 * "origin": `origin.date` was read, so the counterpart's publication time is
 * known and arrival is the SECOND clock. "forwarded": a forward is visible
 * but its publication date is not, so arrival is the only clock there is.
 * "manual": nothing says forwarded, so the message is the owner's own typing
 * and no publication clock exists to inherit (a hand-copied message must never
 * borrow a forwarded timestamp).
 */
export type IncomingTimeSource = "origin" | "forwarded" | "manual";

/** Result of reading the forward origin: an origin, a reason, or neither. */
export interface ForwardOriginRead {
  /** Present when an origin was readable. */
  origin?: IncomingForwardOrigin;
  /** Present when a forward was visible but unreadable: names the field that failed. */
  originError?: string;
}

/**
 * Everything the message envelope says about provenance besides the sender:
 * the forward origin, the two clocks, and the edit/bot/on-behalf-of facts.
 * Assembled once per message so no delivery path reads the update itself.
 */
export interface IncomingProvenance {
  /** Arrival clock (ISO 8601) from `message.date`. Absent when Telegram sent no usable date. */
  forwardedAt?: string;
  /** Publication time at the origin (ISO 8601). Present only when the origin carried a date. */
  originDate?: string;
  /** Which clock the timestamps above are. */
  timeSource: IncomingTimeSource;
  /** Present when the message was forwarded. */
  origin?: IncomingForwardOrigin;
  /** Present when a forward was visible but unreadable. */
  originError?: string;
  /** `edit_date` (ISO 8601): when the owner last edited the message here. */
  editedAt?: string;
  /** `via_bot`: the bot the message was sent through. */
  viaBot?: { id: number; name?: string; username?: string };
  /** `sender_chat`: the chat the message was sent on behalf of. */
  senderChat?: { id: number; type?: string; title?: string; username?: string };
}

export interface IncomingOwnerMessage {
  updateId: number;
  messageId: number;
  fromId: number;
  username?: string;
  firstName?: string;
  chatId: number;
  chatType: string;
  text: string;
  /** Present when the owner replied to a specific message (absent otherwise). */
  replyTo?: IncomingReplyContext;
  /**
   * Arrival clock (ISO 8601), from `message.date`: when the message landed in
   * THIS chat. It is named for the fact it exists for (a forward arrives here
   * long after it was published elsewhere), it is not the origin's clock, and
   * it is the same instant as `receivedAt` in interchange form. Absent only
   * when Telegram sent no usable date.
   */
  forwardedAt?: string;
  /** Publication time at the origin (ISO 8601). Present only for a forward whose origin carried a date. */
  originDate?: string;
  /** Which clock the timestamps above are: see IncomingTimeSource. */
  timeSource: IncomingTimeSource;
  /** Present when Telegram says the message was forwarded. */
  origin?: IncomingForwardOrigin;
  /** Present when a forward was visible but unreadable: the field that failed. */
  originError?: string;
  /** `edit_date` (ISO 8601): when the owner last edited the message. */
  editedAt?: string;
  /** `via_bot`: the bot the message was sent through. */
  viaBot?: { id: number; name?: string; username?: string };
  /** `sender_chat`: the chat the message was sent on behalf of. */
  senderChat?: { id: number; type?: string; title?: string; username?: string };
  /** Present for photo messages (absent for plain-text). */
  photo?: {
    fileId: string;
    /** Absolute path of the saved file (when the download succeeded). */
    filePath?: string;
    caption?: string;
    /** True when the photo bytes were saved to the media dir. */
    downloaded: boolean;
    /** Download/save failure note (degraded delivery, never dropped). */
    error?: string;
  };
  /** Present for voice messages (absent for plain-text). */
  voice?: {
    fileId: string;
    /** Absolute path of the saved file (when the download succeeded). */
    filePath?: string;
    caption?: string;
    /** True when the voice bytes were saved to the media dir. */
    downloaded: boolean;
    /** Recognized transcript (when STT succeeded). */
    transcript?: string;
    /** Degradation note (download or transcription failure, never dropped). */
    error?: string;
  };
  /** Present for document messages (absent for plain-text). */
  document?: {
    fileId: string;
    /** Original client-side file_name (when Telegram provided one). */
    name?: string;
    /** Absolute path of the saved file (when the download succeeded). */
    path?: string;
    /** Declared file size in bytes (when Telegram provided it). */
    size?: number;
    /** Declared MIME type (when Telegram provided it). */
    mimeType?: string;
    caption?: string;
    /** True when the document bytes were saved to the media dir. */
    downloaded: boolean;
    /** Refusal/download/save failure note (degraded delivery, never dropped). */
    error?: string;
  };
  receivedAt: number;
}

/**
 * Tunnel liveness transition emitted by the poller (watchdog canary).
 *
 * The poller owns the counter (consecutive getUpdates failures); the core
 * watchdog subscribes to the transition and surfaces the two whispers
 * (down + recovery) via sendTrackedMessage. No network is involved here —
 * this is a pure local signal derived from the getUpdates result.
 */
export interface WatchdogTunnelStatusEvent {
  /** "down" when N consecutive fetch-failures trip the threshold; "up" on recovery. */
  status: "down" | "up";
  /** Consecutive getUpdates failures at the transition (0 on the "up" event). */
  failures: number;
  /** Last getUpdates error text (present on "down"). */
  lastError?: string;
  /** Ready-to-deliver whisper body (down: diagnose; up: recovery). */
  message: string;
}

/** Media-extraction context threaded into extractIncomingMessage (photo/voice/document inbound). */
export interface IncomingMediaContext {
  token?: string;
  /**
   * Our own bot id when the caller knows it (a cached getMe result). It only
   * sharpens the reply-reference author verdict; absent, `is_bot` alone
   * decides.
   */
  botId?: number;
  fetchFn?: TelegramFetch;
  baseUrl?: string;
  mediaDir?: string;
  /** STT (speech-to-text) config — absent/empty means voice is delivered untranscribed. */
  stt?: SttConfig;
}

export interface InboundPollerOptions {
  token: string;
  /** Initially allowed sender ids or @usernames (owner chat id env or empty). */
  allowedUsers: Array<number | string>;
  /** Path to the JSON state file where the confirmed offset is persisted. */
  stateFile?: string;
  /** Injectable fetch (tests use a recorded-fixture fake). */
  fetchFn?: TelegramFetch;
  /** Directory where downloaded photo/voice/document bytes are saved. Default `<braidDir>/telegram/media`. */
  mediaDir?: string;
  /** STT (speech-to-text) config for voice transcription (optional). */
  stt?: SttConfig;
  /** Poll cadence in ms. Default 1500. */
  intervalMs?: number;
  /** Auto-allow the first private text sender when the allow-list is empty. */
  bootstrap?: boolean;
  /** Max injection attempts for an accepted message before it is dropped. */
  maxRetries?: number;
  /**
   * Called on each tunnel liveness transition (down at the failure threshold,
   * up on recovery). Injectable so the fixture tests can assert transitions
   * with zero network; telegram/index.ts wires it to the cross-package
   * watchdog hub (watchdog-tunnel.ts) that the core watchdog subscribes to.
   */
  onTunnelStatusChange?: (event: WatchdogTunnelStatusEvent) => void;
  /** Consecutive getUpdates failures that trip the tunnel-down event. Default 3. */
  tunnelFailureThreshold?: number;
  /** Called for each accepted owner message. May be async; reject to requeue. */
  onOwnerMessage: (message: IncomingOwnerMessage) => void | Promise<void>;
  /**
   * Called for each callback_query update (inline-keyboard tap).
   * The handler owns answerCallbackQuery + editMessageText; the poller only
   * routes ALLOW-LISTED taps here (foreign taps are dropped — never a turn).
   * May be async; reject to requeue. Absent → callback updates are dropped.
   */
  onCallbackQuery?: (update: TelegramUpdate) => void | Promise<void>;
  /**
   * Pause-gate state reader: checked on NON-callback
   * Owner messages BEFORE delivery — when paused the message is NOT injected
   * (onOwnerMessage is never called → no sendUserMessage turn) and the owner
   * gets ONE «⏸ пауза» ack per paused period. Callback_query taps are NEVER
   * gated (they are the owner's resume path). The orchestrator (index.ts)
   * injects the real getPauseState so the gate is live in production; the
   * default "never paused" keeps the poller deterministic without wiring or
   * new config keys.
   */
  getPauseState?: PauseStateReader;
  /** Text for the once-per-paused-period ack. Defaults to PAUSED_INBOUND_ACK_TEXT. */
  pauseAckText?: string;
  /** Non-fatal error sink (network blips, injection failures). */
  onError?: (error: unknown) => void;
  /** Optional logger; defaults to a no-op. */
  log?: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    ...rest: unknown[]
  ) => void;
}

/** PollerState persisted to the state file (survive restarts). */
export interface PollerState {
  offset: number;
}

export interface PollOnceResult {
  ok: boolean;
  error?: string;
  fetched: number;
  /** Number accepted and handed to onOwnerMessage this cycle. */
  accepted: number;
  /** Number dropped by policy (foreign/ignored/non-text). */
  rejected: number;
  /** Messages held by the pause gate this cycle (paused → acked, not injected). */
  paused: number;
  /** Callback_query updates handled this cycle. */
  callbacks: number;
  /** Callback_query updates dropped (foreign sender or no handler). */
  callbackRejected: number;
  /** Updates whose injection failed this cycle and moved to the retry buffer. */
  requeued: number;
  /** Retry-buffer messages that succeeded this cycle. */
  retried: number;
  /** Newly bootstrap-allowed sender ids this cycle. */
  bootstrapped: number[];
  /** Offset now persisted. */
  offset: number;
}

export const DEFAULT_POLL_TIMEOUT_SECONDS = 50; // long-poll socket timeout (Telegram caps at 50s; fewer reconnect windows = less getUpdates conflict surface)
export const DEFAULT_POLL_INTERVAL_MS = 1500;

/** Consecutive getUpdates failures that trip the tunnel-down transition (watchdog canary). */
export const DEFAULT_TUNNEL_FAILURE_THRESHOLD = 3;

/** Quiet window for repeating poll-cycle errors. */
export const ERROR_THROTTLE_MS = 5 * 60 * 1000; // 5 minutes

export type MessageVerdict =
  | "owner"
  | "bootstrap"
  | "foreign"
  | "non_message"
  | "non_private"
  | "non_text";

/** Pause-state reader for the pause gate. */
export type PauseStateReader = (stateFile?: string) => Promise<PauseState>;
