/**
 * Watchdog stall episodes: classification and the bounded remediation ladder.
 *
 * Owns the per-session stall map: the turn-progress observers that feed it
 * (session start, tool call, tool result, stream activity, turn boundary),
 * the classification gate (alive / silent / dead), the first-fire advisory
 * escalation, the confirmed-dead resume-marker plus abort remediation, and
 * the terminal hand-backs. One tracker is created per engine instance.
 */

import {
  formatWatchdogDuration,
  RESUME_MARKER_ARGS_CAP,
  RESUME_MARKER_TEXT_CAP,
  STALL_REWARN_COOLDOWN_MULT,
  STALL_SERVICE_FIRE,
  type StallClassificationKind,
  type StallResumeMarker,
  type WatchdogConfig,
  type WatchdogEngineDeps,
} from "./engine-types.js";

export interface StallSession {
  key: string;
  streaming: boolean;
  lastActivityAt: number;
  escalatedAt: number;
  open: boolean;
  /** Last provider stream event (assistant delta); undefined = never seen. */
  lastStreamActivityAt: number | undefined;
  /** The transcript's last event is a tool result or an error, with no
   *  continuation yet (the dead shape). */
  transcriptTerminal: boolean;
  transcriptTerminalKind: "tool-result" | "error" | undefined;
  /** Last tool call observed with no observed result (resume payload). */
  pendingToolCall: { toolName: string; toolCallId?: string; argsPreview?: string } | undefined;
  /** Bounded tail of the partial assistant output seen on the wire. */
  partialOutput: string | undefined;
  /** Escalation fires in the current episode (threshold crossing + re-warns). */
  fires: number;
  /** Abort attempted (terminal, ladder stopped). */
  remediated: boolean;
  /** No durable seat accepted the marker (terminal, ladder stopped). */
  unready: boolean;
  /** Terminal hand-back already surfaced: no further warnings/actuation. */
  episodeEnded: boolean;
}

export interface StallTrackerHooks {
  fireEscalation: (text: string, tg: string) => void;
  cooldownMs: number;
  streamSilenceMs: number;
}

export interface StallTracker {
  stalls: Map<string, StallSession>;
  classifyStall(s: StallSession): StallClassificationKind;
  streamSilentForMs(s: StallSession): number | undefined;
  evaluateStalls(): void;
  observeSessionStart(key: string): void;
  observeProgress(key: string, kind?: "assistant" | "other"): void;
  observeToolCall(
    key: string,
    tool?: { toolCallId?: string; toolName?: string; argsPreview?: string },
  ): void;
  observeStreamActivity(key: string, partialText?: string): void;
  observeToolResult(key: string, toolCallId?: string): void;
  observeTranscriptError(key: string): void;
  observeTurnStart(key: string): void;
  observeTurnComplete(key: string): void;
}

export function createStallTracker(
  config: WatchdogConfig,
  deps: WatchdogEngineDeps,
  hooks: StallTrackerHooks,
): StallTracker {
  const { now, quietWhisper, tgSignal, log = () => {} } = deps;
  const { fireEscalation, cooldownMs, streamSilenceMs } = hooks;
  const stalls = new Map<string, StallSession>();

  // Escalation paths (per condition)

  function escalateTurnStall(s: StallSession): void {
    const dur = formatWatchdogDuration(now() - s.lastActivityAt);
    const label = s.key.length > 48 ? `${s.key.slice(0, 45)}…` : s.key;
    fireEscalation(
      `Watchdog: turn stall detected — the active turn has had no tool-call and no turn-complete for >${dur} ` +
        `(session ${label}). Diagnose the stall, log what you find, and take the safe action ` +
        `(finish/abort the turn or resume the interrupted step) before continuing.`,
      `[watchdog] turn stall >${dur} — agent alive?`,
    );
  }

  // Stall classification + bounded ladder

  function newStallSession(key: string): StallSession {
    return {
      key,
      streaming: false,
      lastActivityAt: now(),
      escalatedAt: Number.NEGATIVE_INFINITY,
      open: false,
      lastStreamActivityAt: undefined,
      transcriptTerminal: false,
      transcriptTerminalKind: undefined,
      pendingToolCall: undefined,
      partialOutput: undefined,
      fires: 0,
      remediated: false,
      unready: false,
      episodeEnded: false,
    };
  }

  function ensureStall(key: string): StallSession {
    let s = stalls.get(key);
    if (!s) {
      s = newStallSession(key);
      stalls.set(key, s);
    }
    return s;
  }

  /** Progress (a tool call, a tool result, a message, a turn boundary) closes
   *  the episode and re-arms the ladder for the next one. */
  function closeStallEpisode(s: StallSession): void {
    s.open = false;
    s.fires = 0;
    s.remediated = false;
    s.unready = false;
    s.episodeEnded = false;
  }

  function streamSilentForMs(s: StallSession): number | undefined {
    return s.lastStreamActivityAt === undefined ? undefined : now() - s.lastStreamActivityAt;
  }

  function isWakeDue(key: string): boolean {
    try {
      return deps.isWakeDue?.(key) === true;
    } catch {
      return false;
    }
  }

  /** The classification gate: live wire activity is not a stall; wire silence
   *  plus a terminal transcript (and no due wake) is dead; anything else is
   *  silent-ambiguous and stays advisory. */
  function classifyStall(s: StallSession): StallClassificationKind {
    if (s.remediated) return "remediated";
    if (s.unready) return "unready";
    const silentFor = streamSilentForMs(s);
    const silent = silentFor === undefined || silentFor > streamSilenceMs;
    if (!silent) return "alive";
    if (s.transcriptTerminal && !isWakeDue(s.key)) return "dead";
    return "silent";
  }

  function boundHead(text: string | undefined, cap: number): string | undefined {
    if (!text) return undefined;
    return text.length > cap ? `${text.slice(0, cap - 1)}…` : text;
  }

  function boundTail(text: string | undefined, cap: number): string | undefined {
    if (!text) return undefined;
    return text.length > cap ? `…${text.slice(-(cap - 1))}` : text;
  }

  function buildResumeMarker(s: StallSession): StallResumeMarker {
    return {
      sessionKey: s.key,
      detectedAt: now(),
      stallAgeMs: now() - s.lastActivityAt,
      streamSilentForMs: streamSilentForMs(s),
      transcriptTerminal: s.transcriptTerminal,
      transcriptTerminalKind: s.transcriptTerminalKind,
      pendingToolCall: s.pendingToolCall ? { ...s.pendingToolCall } : undefined,
      partialOutput: s.partialOutput,
      fires: s.fires,
    };
  }

  /** Out-of-band owner page (the tg-signal seam); must never throw. */
  function pageOwner(text: string): void {
    try {
      tgSignal?.(text);
    } catch {
      // optional — never fatal
    }
  }

  /**
   * Rung 3 of the ladder: persist before cancel (a cancel without a durable
   * checkpoint is kill-and-forget), cancel once, hand back to the owner. A
   * missing half — no seat accepted the marker, or no abort seam is wired —
   * degrades to the unready hand-back instead of aborting.
   */
  function remediateStall(s: StallSession): void {
    const marker = buildResumeMarker(s);
    const silentFor = marker.streamSilentForMs;
    const silenceLabel = silentFor === undefined ? "unknown" : formatWatchdogDuration(silentFor);
    const terminalLabel = s.transcriptTerminalKind ?? "terminal";
    let persisted = false;
    try {
      persisted = deps.persistResumeMarker?.(s.key, marker) === true;
    } catch (err) {
      log("warn", `watchdog: resume marker persist failed: ${(err as Error).message}`);
    }
    const canAbort = typeof deps.abortTurn === "function";
    if (!persisted || !canAbort) {
      s.unready = true;
      s.episodeEnded = true;
      const why = !persisted
        ? "no durable resume seat accepted the marker"
        : "no abort seam is wired";
      log("warn", `watchdog: turn stall UNREADY (${why}) — abort withheld for ${s.key}`);
      pageOwner(
        `[watchdog] dead turn unready — no provider stream activity for ${silenceLabel}, ` +
          `transcript terminal (${terminalLabel}), but ${why}; abort withheld rather than killing and forgetting. ` +
          `A manual quit + resume replays the pending step.`,
      );
      return;
    }
    s.remediated = true;
    s.episodeEnded = true;
    try {
      deps.abortTurn?.(s.key);
    } catch (err) {
      log("warn", `watchdog: abort of the stalled turn failed: ${(err as Error).message}`);
    }
    log(
      "warn",
      `watchdog: turn stall remediated — resume marker persisted, abort dispatched for ${s.key}`,
    );
    pageOwner(
      `[watchdog] dead turn aborted — no provider stream activity for ${silenceLabel}, ` +
        `transcript terminal (${terminalLabel}), no wake due. Resume marker written to the session; ` +
        `the next turn resumes from it instead of re-running the dead step.`,
    );
    quietWhisper(
      `Watchdog: the stalled turn was aborted after ${silenceLabel} of wire silence; a resume marker ` +
        `was written to this session (pending tool call + partial output). Resume from the marker.`,
    );
  }

  function evaluateStalls(): void {
    const threshold = config.stallMult * config.baseMs;
    for (const s of stalls.values()) {
      const age = now() - s.lastActivityAt;
      if (s.streaming && age > threshold) {
        if (s.episodeEnded) continue; // terminal hand-back already surfaced
        const cls = classifyStall(s);
        if (!s.open) {
          // Threshold crossing: fire 1 = rung 1 (notify) + rung 2 (classify).
          s.open = true;
          s.fires = 1;
          s.escalatedAt = now();
          log(
            "warn",
            `watchdog: turn stall first fire (${s.key}) — classification ${cls}` +
              ` (wire silence ${streamSilentForMs(s) ?? "?"}ms, transcript terminal ${s.transcriptTerminal})`,
          );
          escalateTurnStall(s);
          continue;
        }
        if (now() - s.escalatedAt < STALL_REWARN_COOLDOWN_MULT * cooldownMs) continue;
        s.fires++;
        if (cls === "dead" && s.fires >= STALL_SERVICE_FIRE) {
          remediateStall(s);
          continue;
        }
        // Advisory re-warn: the counter-less long cooldown (sparse but
        // periodic), unchanged for episodes that never confirm dead.
        escalateTurnStall(s);
        s.escalatedAt = now();
      } else if (s.open) {
        closeStallEpisode(s);
      }
    }
  }

  function observeSessionStart(key: string): void {
    stalls.set(key, newStallSession(key));
  }

  function observeProgress(key: string, kind?: "assistant" | "other"): void {
    const s = ensureStall(key);
    s.lastActivityAt = now();
    if (kind === "assistant") {
      s.transcriptTerminal = false;
      s.transcriptTerminalKind = undefined;
    }
    if (s.open) closeStallEpisode(s); // progress resolved the stall
  }

  function observeToolCall(
    key: string,
    tool?: { toolCallId?: string; toolName?: string; argsPreview?: string },
  ): void {
    const s = ensureStall(key);
    // "uses last-tool-call, not wall clock" — a fresh tool call resets the
    // stall clock even if the wall clock is old.
    s.lastActivityAt = now();
    s.transcriptTerminal = false;
    s.transcriptTerminalKind = undefined;
    if (tool?.toolName) {
      s.pendingToolCall = {
        toolName: tool.toolName,
        toolCallId: tool.toolCallId,
        argsPreview: boundHead(tool.argsPreview, RESUME_MARKER_ARGS_CAP),
      };
    }
    if (s.open) closeStallEpisode(s);
  }

  function observeStreamActivity(key: string, partialText?: string): void {
    const s = ensureStall(key);
    s.lastStreamActivityAt = now();
    s.transcriptTerminal = false;
    s.transcriptTerminalKind = undefined;
    if (partialText) s.partialOutput = boundTail(partialText, RESUME_MARKER_TEXT_CAP);
  }

  function observeToolResult(key: string, toolCallId?: string): void {
    const s = ensureStall(key);
    s.lastActivityAt = now();
    s.transcriptTerminal = true;
    s.transcriptTerminalKind = "tool-result";
    // Clear the pending call when ids match, or when either side carries no
    // id (an unmatchable result is the only candidate).
    const pendingId = s.pendingToolCall?.toolCallId;
    if (!toolCallId || !pendingId || pendingId === toolCallId) s.pendingToolCall = undefined;
    if (s.open) closeStallEpisode(s);
  }

  function observeTranscriptError(key: string): void {
    const s = ensureStall(key);
    s.transcriptTerminal = true;
    s.transcriptTerminalKind = "error";
  }

  function observeTurnStart(key: string): void {
    const s = ensureStall(key);
    s.streaming = true;
    s.lastStreamActivityAt = now(); // the wire clock starts with the new call
    s.transcriptTerminal = false;
    s.transcriptTerminalKind = undefined;
    s.pendingToolCall = undefined;
    s.partialOutput = undefined;
    closeStallEpisode(s);
  }

  function observeTurnComplete(key: string): void {
    const s = ensureStall(key);
    s.streaming = false;
    s.lastActivityAt = now();
    s.transcriptTerminal = false;
    s.transcriptTerminalKind = undefined;
    s.pendingToolCall = undefined;
    s.partialOutput = undefined;
    closeStallEpisode(s);
  }

  return {
    stalls,
    classifyStall,
    streamSilentForMs,
    evaluateStalls,
    observeSessionStart,
    observeProgress,
    observeToolCall,
    observeStreamActivity,
    observeToolResult,
    observeTranscriptError,
    observeTurnStart,
    observeTurnComplete,
  };
}
