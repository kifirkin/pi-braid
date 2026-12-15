/**
 * Watchdog engine shared types, constants, and defaults.
 *
 * Vocabulary and code-constant defaults shared by the watchdog state machine
 * parts: the config shape, the public condition / telemetry / snapshot
 * records, the re-warn and latch constants, and the duration formatter.
 * Parts import from here; nothing here imports the engine entry or a sibling.
 */

export type WatchdogMode = "on" | "off";

export interface WatchdogConfig {
  mode: WatchdogMode;
  /** BASE cadence (ms) — healthy recheck interval, resurrection target. */
  baseMs: number;
  /** HOT cadence (ms) — recheck interval while ≥1 issue is open. */
  hotMs: number;
  /** Turn-stall threshold as a multiple of baseMs (5 × 15min = 75min). */
  stallMult: number;
  /** Provider stream-silence threshold (ms): a streaming turn with no wire
   *  activity for longer than this is silent, not slow. */
  streamSilenceMs: number;
  /** Consecutive quota-class LLM failures (rate-limit/balance/auth/ring exhaustion, no success since) that trip quota-loop. */
  quotaErrors: number;
  /** Consecutive getUpdates failures (telegram confirmation gate) that trip tunnel-down. */
  tunnelFailures: number;
}

/** Code-constant defaults — `broker.watchdog` in settings.json overrides. */
export const DEFAULT_WATCHDOG_CONFIG: WatchdogConfig = {
  mode: "on",
  baseMs: 15 * 60 * 1000, // 15 min (healthy)
  hotMs: 3 * 60 * 1000, // 3 min (≥1 open issue)
  stallMult: 5,
  streamSilenceMs: 10 * 60 * 1000, // 10 min of wire silence while streaming
  quotaErrors: 3,
  tunnelFailures: 5, // gate raised from 3: sibling canaries colliding with this poller's long-poll caused false tunnel-down floods
};

/** Per-condition re-escalation cooldown = this × hotMs (2 HOT periods). */
export const WATCHDOG_COOLDOWN_MULT = 2;

/**
 * Sparse re-warn milestones for continuously-open conditions that have a
 * natural failure counter (quota-loop: quotaConsecutive; tunnel-down:
 * tunnel.failures). A repeat escalation fires only when the count CROSSES one
 * of these from below; the first bark at threshold crossing is unaffected.
 * Per-condition fired-state resets ONLY when the episode latch re-arms
 * (success streak) — NOT on every transient close (the close→open re-fire
 * produced the measured 143-escalation flap storm,).
 */
export const REWARN_MILESTONES = [20, 50, 100, 200, 500] as const;
/** How many unclassified-failure records the snapshot retains. */
export const UNKNOWN_FAILURE_RING_CAP = 5;

/** Final rung of the milestone ladder — the only re-warn that still fires
 *  after the per-session escalation budget is exhausted. */
export const FINAL_REWARN_MILESTONE: number = REWARN_MILESTONES[REWARN_MILESTONES.length - 1];

/**
 * Flap latch: the FIRST escalation of an open episode always fires
 * (wake-up feature — with dynamic quota the first bark wakes
 * the agent to retry and it may recover). Re-arm requires a SUCCESS STREAK:
 * this many consecutive healthy evaluations (evaluateQuota) or consecutive
 * LLM successes (recordLlmSuccess). A transient close (failures dip below
 * threshold) does NOT re-arm — a close→open flap inside that window is the
 * SAME episode: no new wake bark, milestone ladder retains its high-water.
 */
export const QUOTA_REARM_SUCCESS_STREAK = 3;

/**
 * Counter-less conditions (turn-stall) cannot milestone-throttle on a failure
 * count; their repeat re-warn falls back to a LONG cooldown:
 * STALL_REWARN_COOLDOWN_MULT × cooldownMs (sparse but still periodic).
 */
export const STALL_REWARN_COOLDOWN_MULT = 4;

/**
 * Escalation fires within one stall episode before the ladder attempts
 * remediation: fire 1 classifies and notifies, fire 2 (confirmed dead)
 * persists the resume marker and aborts once. The ladder is bounded by the
 * terminal hand-backs, never by an unbounded re-warn.
 */
export const STALL_SERVICE_FIRE = 2;

/** Bounds on the resume-marker payload (no unbounded text in a session entry). */
export const RESUME_MARKER_TEXT_CAP = 500;
export const RESUME_MARKER_ARGS_CAP = 200;

export type WatchdogConditionId =
  | "turn-stall"
  | "quota-loop"
  | "tunnel-down"
  | "wake-delivery"
  | "terminal-stop";

export interface TunnelTransitionEvent {
  status: "up" | "down";
  failures: number;
  lastError?: string;
  message: string;
}

export interface TunnelStatusSnapshot {
  status: "up" | "down" | "unknown";
  failures: number;
}

/** Classification of an open turn-stall episode before any actuation. */
export type StallClassificationKind = "alive" | "silent" | "dead" | "remediated" | "unready";

/** The durable resume payload written before a dead turn is aborted. Carries
 *  what a resumed session needs to continue instead of re-running the dead
 *  step: the pending tool call, the partial output seen on the wire, and the
 *  terminal shape that classified the turn dead. */
export interface StallResumeMarker {
  sessionKey: string;
  detectedAt: number;
  stallAgeMs: number;
  /** Wire silence at detection; undefined when no stream event was ever seen. */
  streamSilentForMs: number | undefined;
  transcriptTerminal: boolean;
  transcriptTerminalKind?: "tool-result" | "error";
  /** Last tool call observed with no observed result (the unexecuted call). */
  pendingToolCall?: { toolName: string; toolCallId?: string; argsPreview?: string };
  /** Bounded tail of the partial assistant output observed on the wire. */
  partialOutput?: string;
  /** Escalation fires this episode at the moment of remediation. */
  fires: number;
}

/** Per-episode stall detail for the status surface (non-clean episodes only). */
export interface StallEpisodeSnapshot {
  key: string;
  open: boolean;
  classification: StallClassificationKind;
  streamSilentForMs: number | undefined;
  transcriptTerminal: boolean;
  fires: number;
  remediated: boolean;
  ended: boolean;
}

export interface WatchdogEngineDeps {
  now: () => number;
  /** Schedule `cb` after `ms`; returns a cancel function (fake-timer seam). */
  schedule: (cb: () => void, ms: number) => () => void;
  /** Waking whisper (triggerTurn) — the escalation action. */
  wakeWhisper: (text: string) => void;
  /** Non-waking whisper (nextTurn/steer) — recovery notifications. */
  quietWhisper: (text: string) => void;
  /** Non-waking whisper for the terminal-stop episode. Falls back to
   *  `quietWhisper` when absent, so fixture tests can capture either. Must
   *  never throw. */
  terminalStopWhisper?: (text: string) => void;
  /** Optional 1-line tg signal; must never throw (absent = skipped). */
  tgSignal?: (text: string) => void;
  /** Optional tunnel transition subscription; the engine wires + disposes it. */
  subscribeTunnel?: (fn: (event: TunnelTransitionEvent) => void) => () => void;
  /** Optional current tunnel status snapshot (robustness against missed events). */
  getTunnelStatus?: () => TunnelStatusSnapshot;
  /** Optional 1-line telemetry emission per detect pass (Hook 2: the
   *  cheap idle-inclusive context-heartbeat line). Absent = skipped, so
   *  fixture tests stay hermetic. Must never throw. */
  telemetryEmit?: (entry: WatchdogTelemetryEntry) => void;
  /** Persist a resume marker to a durable seat (session entry). Returns true
   *  when the seat accepted it; absent or false means no durable checkpoint
   *  exists, so the ladder marks the turn unready instead of aborting. */
  persistResumeMarker?: (key: string, marker: StallResumeMarker) => boolean;
  /** Mechanical abort of the dead turn (the compaction cancel precedent).
   *  Called at most once per episode — the engine latches remediation. */
  abortTurn?: (key: string) => void;
  /** True when a timer/wake is due for this session: a due wake legitimately
   *  keeps a quiet session quiet, so the turn is not classified dead. */
  isWakeDue?: (key: string) => boolean;
  /** True when a self-started turn would park right now (the session's route
   *  has failed every attempt since its last successful call). An escalation
   *  is then delivered through `quietWhisper` while the out-of-band signal
   *  still fires — the content is not withdrawn, only the turn it would
   *  start. Absent or throwing ⇒ never parked (fail-open). */
  isTurnStartBlocked?: () => boolean;
  log?: (level: "debug" | "info" | "warn" | "error", message: string, ...rest: unknown[]) => void;
}

/** Scalar-only watchdog observer line (see lib/telemetry/context-heartbeat.ts). */
export interface WatchdogTelemetryEntry {
  ts: number;
  source: "watchdog";
  rssBytes: number;
  heapUsed: number;
  cadence: "base" | "hot";
  openConditions: string;
  quotaConsecutive: number;
  tunnelStatus: "up" | "down" | "unknown";
  tunnelFailures: number;
  stalledCount: number;
  nextCheckInMs: number;
}

export interface WatchdogSnapshot {
  enabled: boolean;
  cadence: "base" | "hot";
  openConditions: WatchdogConditionId[];
  quotaConsecutive: number;
  tunnel: TunnelStatusSnapshot;
  stalledSessions: string[];
  /** Non-clean stall episodes (open or terminal) with their classification. */
  stallEpisodes: StallEpisodeSnapshot[];
  nextCheckAt: number;
  /** Unclassified LLM failures (last 5, newest last): raw bounded text +
   *  provider + HTTP code. During a provider outage the classifier can
   *  bucket dozens of failures as `unknown`, leaving nothing but a counter
   *  — root-causing then requires a forensic pass over logs. Classified
   *  failures (quota/auth/rate/exhaustion) never enter. */
  unknownFailures: UnknownLlmFailure[];
  /** Consecutive terminal-category (auth/balance) failures since the last
   *  success; feeds the terminal-stop episode. */
  terminalConsecutive: number;
}

/** One unclassified LLM failure as retained by the snapshot ring. */
export interface UnknownLlmFailure {
  /** Engine clock (ms) when the failure was recorded. */
  at: number;
  /** Bounded (≤200 chars) raw error text as the keyring reported it. */
  text: string;
  provider?: string;
  model?: string;
  /** First standalone 4xx/5xx token in the text, when present. */
  statusCode?: number;
}

export interface WatchdogEngine {
  start(): void;
  stop(): void;
  /** Session lifecycle + turn-progress bookkeeping (index.ts wires pi hooks). */
  observeSessionStart(key: string): void;
  /** A message ended. `assistant` also clears the terminal-transcript state:
   *  the last event is a completed assistant message, not a stranded call. */
  observeProgress(key: string, kind?: "assistant" | "other"): void;
  /** A tool call was issued; `tool` carries the resume-marker payload. */
  observeToolCall(
    key: string,
    tool?: { toolCallId?: string; toolName?: string; argsPreview?: string },
  ): void;
  /** Provider stream heartbeat (assistant deltas): wire liveness. */
  observeStreamActivity(key: string, partialText?: string): void;
  /** A tool result landed: the transcript's last event awaits continuation. */
  observeToolResult(key: string, toolCallId?: string): void;
  /** The last transcript event is a provider error with no continuation. */
  observeTranscriptError(key: string): void;
  observeTurnStart(key: string): void;
  observeTurnComplete(key: string): void;
  /** Keyring/quota feed: every LLM failure (classified internally) and success.
   *  `meta` carries the keyring's provider/model identity so unclassified
   *  failures can be root-caused from the record alone. */
  recordLlmFailure(detail?: string, meta?: { provider?: string; model?: string }): void;
  recordLlmSuccess(): void;
  /** Run one detect pass synchronously (scheduled loop + test seam). */
  check(): void;
  getSnapshot(): WatchdogSnapshot;
  /** Wake-delivery feed (timer's retry queue → this engine, via the
   *  global-state seam). See WATCHDOG_WAKE_DELIVERY_FEED_KEY. */
  recordWakeOutcomeTimeout(timerId: string, reason: string, timeouts: number): void;
  recordWakeUndelivered(timerId: string, reason: string, attempts: number): void;
  recordWakeDelivered(timerId: string): void;
}

export interface ConditionSink {
  open: boolean;
  lastEscalatedAt: number;
  /** Highest REWARN_MILESTONES value fired for the current open episode
   *  (0 = none). Reset ONLY when the episode latch re-arms (success
   *  streak) — a transient close must not re-arm the ladder mid-episode. */
  lastMilestone: number;
  /** / escalation-injection budget: total barks this condition has
   *  produced this session (never resets). Past the budget, only the final
   *  milestone (500) still escalates. */
  escalations: number;
}

/** Compact duration for whisper text (e.g. "75m"). */
export function formatWatchdogDuration(ms: number): string {
  if (ms < 60000) return `${Math.floor(ms / 1000)}s`;
  if (ms < 3600000) return `${Math.floor(ms / 60000)}m`;
  return `${Math.floor(ms / 3600000)}h`;
}
