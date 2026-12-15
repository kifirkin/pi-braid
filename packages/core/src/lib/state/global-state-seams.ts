/**
 * Cross-package globalThis seams: the watchdog tunnel hub, the optional
 * telegram signal sender, the wake-delivery feed and wake-due probe, the
 * turn-start gate, and the acceptance signal. Each literal key stays in sync
 * with its counterpart in packages/telegram, the watchdog, enforcement, or
 * scheduling; absent slots read as the safe default. Re-exported by
 * ./global-state.ts.
 */

// The telegram package owns the poller's consecutive getUpdates-failure counter
// and emits tunnel-down/up transitions through a process-global hub; the core
// watchdog subscribes here and surfaces the down/recovery whispers. Same
// deliberate cross-package seam style as KEY_RING_FEEDBACK_KEY — the
// WATCHDOG_TUNNEL_KEY literal AND the hub protocol MUST stay in sync with
// packages/telegram/src/lib/watchdog-tunnel.ts (whichever side runs first
// get-or-creates the hub at the same slot; telegram publishes, core
// subscribes). If the literal or protocol drifts, tunnel signals silently
// stop reaching the watchdog.
export const WATCHDOG_TUNNEL_KEY = "__braid_watchdog_tunnel";

export type WatchdogTunnelStatus = "up" | "down" | "unknown";

/** A tunnel liveness transition (mirrors telegram's WatchdogTunnelStatusEvent). */
export interface WatchdogTunnelEvent {
  status: "up" | "down";
  /** Consecutive getUpdates failures at the transition (0 on "up"). */
  failures: number;
  /** Last getUpdates error text (present on "down"). */
  lastError?: string;
  /** Ready-to-deliver whisper body authored by the telegram component. */
  message: string;
}

/** Hub protocol mirrored verbatim by telegram (watchdog-tunnel.ts). */
export interface WatchdogTunnelHub {
  status: WatchdogTunnelStatus;
  failures: number;
  lastError?: string;
  publish(event: WatchdogTunnelEvent): void;
  subscribe(fn: (event: WatchdogTunnelEvent) => void): () => void;
}

function createWatchdogTunnelHub(): WatchdogTunnelHub {
  const subs = new Set<(event: WatchdogTunnelEvent) => void>();
  let status: WatchdogTunnelStatus = "unknown";
  let failures = 0;
  let lastError: string | undefined;
  const hub: WatchdogTunnelHub = {
    get status(): WatchdogTunnelStatus {
      return status;
    },
    get failures(): number {
      return failures;
    },
    get lastError(): string | undefined {
      return lastError;
    },
    publish(event) {
      status = event.status;
      failures = event.failures;
      if (event.lastError !== undefined) lastError = event.lastError;
      for (const fn of [...subs]) {
        try {
          fn(event);
        } catch {
          // A subscriber must never break the bus — the canary keeps running.
        }
      }
    },
    subscribe(fn) {
      subs.add(fn);
      return () => {
        subs.delete(fn);
      };
    },
  };
  return hub;
}

/** Get-or-create the shared watchdog tunnel hub (see WATCHDOG_TUNNEL_KEY). */
export function getWatchdogTunnelHub(): WatchdogTunnelHub {
  const g = globalThis as Record<string, unknown>;
  const existing = g[WATCHDOG_TUNNEL_KEY] as WatchdogTunnelHub | undefined;
  if (existing && typeof existing?.publish === "function") return existing;
  const hub = createWatchdogTunnelHub();
  g[WATCHDOG_TUNNEL_KEY] = hub;
  return hub;
}

/** Current tunnel status ("unknown" when telegram never published). */
export function getWatchdogTunnelStatus(): WatchdogTunnelStatus {
  return getWatchdogTunnelHub().status;
}

/** Subscribe to tunnel transitions; returns an unsubscribe function. */
export function subscribeWatchdogTunnel(fn: (event: WatchdogTunnelEvent) => void): () => void {
  return getWatchdogTunnelHub().subscribe(fn);
}

// The core watchdog's escalation "keeps the remote canary warm" with an
// optional 1-line compact tg ping when the channel is up. telegram/index.ts
// publishes a plain-text sender here when the channel is enabled; an absent
// slot (telegram not loaded) makes the optional signal a silent no-op. The
// literal MUST stay in sync with packages/telegram/src/index.ts
// WATCHDOG_TG_SIGNAL_KEY.
export const WATCHDOG_TG_SIGNAL_KEY = "__braid_watchdog_tg_signal";

/** Best-effort 1-line tg sender (must never throw). */
export type WatchdogTgSignalSender = (
  text: string,
  opts?: WatchdogTgSignalOptions,
) => boolean | Promise<boolean>;

/**
 * What a cross-package sender may ask for. Everything is optional: a caller
 * that passes only `text` keeps the plain-text canary behaviour it always had.
 */
export interface WatchdogTgSignalOptions {
  /** `parse_mode` for the body (`HTML` for a structured owner message). */
  parseMode?: "HTML" | "Markdown";
  /** Metrics bucket (the telegram sender counts owner messages by it). */
  source?: string;
  /** Events the caller folded into this message instead of sending each one
   *  (the adherence meter reports how many escalations it suppressed). */
  suppressed?: number;
}

/** Read the optional tg-signal sender published by the telegram extension. */
export function getWatchdogTgSignalSender(): WatchdogTgSignalSender | null {
  const fn = (globalThis as Record<string, unknown>)[WATCHDOG_TG_SIGNAL_KEY];
  return typeof fn === "function" ? (fn as WatchdogTgSignalSender) : null;
}

// Dead wake delivery is KNOWN first in the timer's wake-retry queue (repeated
// outcome timeouts for one timer id, exhausted redelivery chains) — but the
// episode latch + escalation belong to the watchdog (it owns
// liveness/stall/escalation and already carries the tg-signal alert path).
// Extensions must not import sibling extensions, so the watchdog publishes a
// feed object into a process-global slot at engine build time — the same
// pattern as WATCHDOG_TG_SIGNAL_KEY above — and the timer forwards
// threshold-crossing facts into it lossy-safe (absent slot → no-op).
export const WATCHDOG_WAKE_DELIVERY_FEED_KEY = "__braid_watchdog_wake_delivery_feed";

/** Facts the timer's wake-retry queue forwards to the watchdog engine. */
export interface WatchdogWakeDeliveryFeed {
  /** The outcome window elapsed with no settle for this timer (Nth time for
   *  the same fire — the repeated-timeout stall signal). */
  recordWakeOutcomeTimeout(timerId: string, reason: string, timeouts: number): void;
  /** A wake fire dropped after exhausting its redelivery bound. */
  recordWakeUndelivered(timerId: string, reason: string, attempts: number): void;
  /** A tracked wake resolved as delivered — wakes resumed. */
  recordWakeDelivered(timerId: string): void;
}

/** Publish (or clear with null) the wake-delivery feed. */
export function setWatchdogWakeDeliveryFeed(feed: WatchdogWakeDeliveryFeed | null): void {
  (globalThis as Record<string, unknown>)[WATCHDOG_WAKE_DELIVERY_FEED_KEY] = feed;
}

/** Read the wake-delivery feed published by the watchdog extension. */
export function getWatchdogWakeDeliveryFeed(): WatchdogWakeDeliveryFeed | null {
  const feed = (globalThis as Record<string, unknown>)[WATCHDOG_WAKE_DELIVERY_FEED_KEY];
  return feed && typeof feed === "object" ? (feed as WatchdogWakeDeliveryFeed) : null;
}

// A due timer/wake is a legitimate reason for a session to look quiet: the
// wake is about to start a turn. The fact lives with the scheduler (only it
// knows what is due); the watchdog's stall classifier is the consumer. The
// scheduling layer may not import the watchdog, so — same pattern as the
// wake-delivery feed above — it publishes a plain question into a
// process-global slot and the watchdog asks it before classifying a silent
// turn dead. Absent slot ⇒ not due (a stall must not be suppressed by a
// provider that never loaded).
export const WATCHDOG_WAKE_DUE_PROVIDER_KEY = "__braid_watchdog_wake_due_provider";

/** Answers whether a timer/wake is currently due for the active session. */
export type WatchdogWakeDueProvider = () => boolean;

/** Publish (or clear with null) the wake-due provider. */
export function setWatchdogWakeDueProvider(provider: WatchdogWakeDueProvider | null): void {
  (globalThis as Record<string, unknown>)[WATCHDOG_WAKE_DUE_PROVIDER_KEY] = provider;
}

/** Read the wake-due provider published by the scheduler. */
export function getWatchdogWakeDueProvider(): WatchdogWakeDueProvider | null {
  const fn = (globalThis as Record<string, unknown>)[WATCHDOG_WAKE_DUE_PROVIDER_KEY];
  return typeof fn === "function" ? (fn as WatchdogWakeDueProvider) : null;
}

// Whether a new turn should start against the current session's route is a
// health fact OWNED by the enforcement layer (it sees the classified LLM
// errors); the scheduling wake path is the CONSUMER that must act on it. The
// scheduler's layer may not import an extension sibling, so — same pattern as
// the wake-delivery feed above — the enforcement layer publishes a small
// mechanism-only object into a process-global slot and the scheduler asks it
// one question. Absent slot ⇒ never blocked (a wake must fail open).
//
// Names here carry no provider, status code or error category: the shape is
// only "may a turn start" + "a turn ended cleanly", so a generic layer cannot
// learn a domain fact from it.
export const TURN_START_GATE_KEY = "__braid_turn_start_gate";

export interface TurnStartGate {
  /** Should the scheduler withhold a turn-start for this session now?
   *  `threshold` is the caller's configured bound. */
  isBlocked(ctx: unknown, threshold: number): boolean;
  /** A turn settled without a failure outcome — a real clean turn. */
  noteCleanTurn(ctx: unknown): void;
}

/** Publish (or clear with null) the turn-start gate. */
export function setTurnStartGate(gate: TurnStartGate | null): void {
  (globalThis as Record<string, unknown>)[TURN_START_GATE_KEY] = gate;
}

/** Read the turn-start gate published by the enforcement extension. */
export function getTurnStartGate(): TurnStartGate | null {
  const gate = (globalThis as Record<string, unknown>)[TURN_START_GATE_KEY];
  return gate && typeof gate === "object" ? (gate as TurnStartGate) : null;
}

// The anti-sycophancy detector computes the acceptance (validation-before-
// correction) verdict at message_end; the over-correction gate needs the
// SAME already-computed verdict at tool-call time, from the enforcement
// extension. Extensions must not import each other's handlers, so — same
// pattern as TURN_START_GATE_KEY above — the detector publishes the verdict
// into a process-global slot and the gate reads it lossy-safe. The signal
// carries the producing session and a wall-clock stamp: another session's
// signal and an expired signal both read cold. Absent slot ⇒ no signal.
export const ACCEPTANCE_SIGNAL_KEY = "__braid_acceptance_signal";

export interface AcceptanceSignal {
  /** Epoch ms when the detector computed the verdict. */
  atMs: number;
  /** The detector's VbC score (already computed; not re-derived here). */
  score: number;
  /** Session that produced the verdict; a signal from another session is cold. */
  sessionId?: string;
}

/** Publish (or clear with null) the latest acceptance signal. */
export function setAcceptanceSignal(signal: AcceptanceSignal | null): void {
  (globalThis as Record<string, unknown>)[ACCEPTANCE_SIGNAL_KEY] = signal;
}

/** Read the acceptance signal published by the sycophancy detector. */
export function getAcceptanceSignal(): AcceptanceSignal | null {
  const signal = (globalThis as Record<string, unknown>)[ACCEPTANCE_SIGNAL_KEY];
  if (!signal || typeof signal !== "object") return null;
  const s = signal as AcceptanceSignal;
  if (typeof s.atMs !== "number" || !Number.isFinite(s.atMs)) return null;
  return s;
}
