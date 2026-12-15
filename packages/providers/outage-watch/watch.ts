/**
 * Out-of-loop connectivity watch: the breaker state machine, transition
 * notifications, stall scanning and the bounded recovery probe tick.
 */

import { providerLog, type ProvidersLogLevel } from "../log";
import { claimNotify, releaseNotifyClaim } from "./claims";
import { classifyConnectivityFailure } from "./classify";
import {
  DEFAULT_OUTAGE_CONFIG,
  defaultOutageClaimPath,
  readOutageNotifySender,
  type OutageConfig,
  type OutageRouteTarget,
  type ProviderOutageNotifySender,
} from "./config";
import type { ProviderCallGuard } from "./guard";
import { httpReachable } from "./probe";
import {
  excerpt,
  formatOutageClock,
  humanizeDuration,
  renderBlockedText,
  renderOwnerDownText,
  renderOwnerUpText,
  renderStallText,
  sessionLabel,
  type DownFacts,
  type NotifyOutcome,
  type StallFacts,
} from "./render";
import type {
  OutageWatchDeps,
  ProviderOutageWatch,
  RouteState,
  SessionSpan,
  Transition,
} from "./types";

const TICK_MS = 5_000;
const LOG_SCOPE = "providers/outage";

/**
 * Build the watcher. All state is closure-local (never module-level: the
 * extension factory re-runs on reload and a fresh watcher must not inherit a
 * dead one's episodes).
 */
export function createOutageWatch(deps: OutageWatchDeps): ProviderOutageWatch {
  const config: OutageConfig = { ...DEFAULT_OUTAGE_CONFIG, ...deps.config };
  const now = deps.now ?? (() => Date.now());
  const log =
    deps.log ??
    ((level: ProvidersLogLevel, scope: string, message: string) =>
      providerLog(level, scope, message));
  const probe = deps.probe ?? httpReachable;
  const claimPath = deps.claimPath ?? defaultOutageClaimPath();
  if (!claimPath) {
    log(
      "warn",
      LOG_SCOPE,
      "no absolute state directory (PI_CODING_AGENT_DIR / os.homedir()): outage notifications run without the notify-floor claim file",
    );
  }
  const targets = new Map<string, OutageRouteTarget>();
  for (const t of deps.targets) targets.set(t.providerId, t);

  const routes = new Map<string, RouteState>();
  const sessions = new Map<string, SessionSpan>();
  const probing = new Set<string>();
  let timerStop: (() => void) | undefined;

  function stateOf(providerId: string): RouteState {
    let s = routes.get(providerId);
    if (!s) {
      s = {
        consecutive: 0,
        firstFailureAt: 0,
        lastFailureAt: 0,
        lastError: "",
        open: false,
        openedAt: 0,
        nextProbeAt: 0,
        notify: "pending",
      };
      routes.set(providerId, s);
    }
    return s;
  }

  function downFacts(providerId: string): DownFacts {
    const s = stateOf(providerId);
    return {
      providerId,
      failures: s.consecutive,
      firstFailureAt: s.firstFailureAt,
      openedAt: s.openedAt,
      nextProbeAt: s.nextProbeAt,
      lastError: s.lastError,
      notify: s.notify,
      sessionsFailing: activeSessionCount(),
    };
  }

  function activeSessionCount(): number {
    return sessions.size;
  }

  // notification

  function sender(): ProviderOutageNotifySender | null {
    if (deps.sender !== undefined) return deps.sender;
    return readOutageNotifySender();
  }

  /**
   * Send one transition line. Claim first so a fleet on one host produces
   * one message; a failed or refused send releases the claim. Returns the
   * notify outcome the breaker text should carry.
   */
  function publishTransition(
    kind: "down" | "up",
    text: string,
    providerId: string,
    at: number,
  ): NotifyOutcome {
    const send = sender();
    if (!send) {
      log(
        "warn",
        LOG_SCOPE,
        `provider route "${providerId}" ${kind}: no owner alert channel`,
      );
      return "absent";
    }
    if (
      claimPath &&
      !claimNotify(claimPath, providerId, kind, at, config.notifyFloorMs)
    ) {
      return "recent";
    }
    /** Release a claim: a no-op when there is no claim file to release. */
    const releaseClaim = (): void => {
      if (claimPath) releaseNotifyClaim(claimPath, providerId, at);
    };
    try {
      const delivered = send(text);
      if (delivered instanceof Promise) {
        // Fire-and-forget: the blocked text reads "pending" until it settles.
        void delivered
          .then((ok) => {
            const s = routes.get(providerId);
            if (s) s.notify = ok ? "sent" : "failed";
            if (!ok) releaseClaim();
          })
          .catch(() => {
            releaseClaim();
          });
        return "pending";
      }
      if (delivered) return "sent";
      releaseClaim();
      return "failed";
    } catch {
      releaseClaim();
      return "failed";
    }
  }

  function handleTransition(t: Transition): void {
    if (t.kind === "down") {
      const s = stateOf(t.providerId);
      const facts = downFacts(t.providerId);
      log(
        "warn",
        LOG_SCOPE,
        `provider route "${t.providerId}" DOWN: ${t.failures} consecutive ` +
          `transport failures since ${formatOutageClock(t.firstFailureAt)}; ` +
          `next probe ${formatOutageClock(t.nextProbeAt)}`,
      );
      s.notify = publishTransition(
        "down",
        renderOwnerDownText(facts),
        t.providerId,
        t.openedAt,
      );
      return;
    }
    const s = stateOf(t.providerId);
    log(
      "info",
      LOG_SCOPE,
      `provider route "${t.providerId}" recovered via ${t.via} after ` +
        `${humanizeDuration(t.recoveredAt - t.downSince)}`,
    );
    s.notify = publishTransition(
      "up",
      renderOwnerUpText(t),
      t.providerId,
      t.recoveredAt,
    );
  }

  // failure / success feed

  function recordConnectivityFailure(
    providerId: string,
    errText: string,
    at: number,
  ): void {
    const s = stateOf(providerId);
    s.lastError = excerpt(errText, 300);
    if (s.open) {
      // Cap the counter while open: it is informational by then, and a
      // three-digit display must never read as an HTTP status to pi-core's
      // classifiers (a "500 consecutive" would re-arm the retry pattern).
      s.consecutive = Math.min(s.consecutive + 1, 99);
      s.lastFailureAt = at;
      // Backoff: a failed half-open attempt moves the next probe out.
      s.nextProbeAt = Math.max(s.nextProbeAt, at + config.probeIntervalMs);
      return;
    }
    if (s.consecutive > 0 && at - s.firstFailureAt > config.failureWindowMs) {
      s.consecutive = 0; // a streak older than the window is not one streak
    }
    s.consecutive++;
    if (s.consecutive === 1) s.firstFailureAt = at;
    s.lastFailureAt = at;
    if (s.consecutive >= config.failureThreshold) {
      s.open = true;
      s.openedAt = at;
      s.nextProbeAt = at + config.probeIntervalMs;
      handleTransition({
        kind: "down",
        providerId,
        failures: s.consecutive,
        firstFailureAt: s.firstFailureAt,
        openedAt: s.openedAt,
        nextProbeAt: s.nextProbeAt,
        lastError: s.lastError,
      });
    }
  }

  function recordSuccess(
    providerId: string,
    at: number,
    via: "call" | "probe",
  ): void {
    const s = routes.get(providerId);
    if (!s) return;
    s.consecutive = 0;
    s.firstFailureAt = 0;
    s.lastError = "";
    if (!s.open) return;
    s.open = false;
    handleTransition({
      kind: "up",
      providerId,
      downSince: s.openedAt,
      recoveredAt: at,
      via,
    });
  }

  // sessions (stall visibility)

  function observeSession(
    sessionKey: string,
    providerId: string,
    ok: boolean,
    at: number,
  ): void {
    if (ok) {
      sessions.delete(sessionKey);
      return;
    }
    let span = sessions.get(sessionKey);
    if (!span) {
      span = {
        providerId,
        firstFailureAt: at,
        lastFailureAt: at,
        consecutiveErrors: 0,
        logged: false,
      };
      sessions.set(sessionKey, span);
    }
    span.providerId = providerId;
    span.lastFailureAt = at;
    span.consecutiveErrors++;
  }

  function scanStalls(at: number): void {
    const senderFn = sender();
    for (const [key, span] of [...sessions.entries()]) {
      const failingForMs = at - span.firstFailureAt;
      if (failingForMs >= config.stallThresholdMs && !span.logged) {
        span.logged = true;
        const facts: StallFacts = {
          sessionLabel: sessionLabel(key),
          providerId: span.providerId,
          failingForMs,
          consecutive: routes.get(span.providerId)?.consecutive ?? 0,
        };
        const text = renderStallText(facts);
        log("warn", LOG_SCOPE, text);
        if (senderFn) {
          try {
            const sent = senderFn(text);
            if (sent instanceof Promise) void sent.catch(() => {});
          } catch {
            // A stalled-session line is best effort; never break the tick.
          }
        }
      }
      // Forgettable once a full stall window passed without a new failure.
      if (at - span.lastFailureAt > config.stallThresholdMs) {
        sessions.delete(key);
      }
    }
  }

  // probe loop

  function hasWork(at: number): boolean {
    for (const s of routes.values()) if (s.open) return true;
    for (const span of sessions.values()) {
      if (at - span.lastFailureAt <= config.stallThresholdMs) return true;
    }
    return false;
  }

  function ensureTick(): void {
    if (timerStop || !config.enabled) return;
    const schedule =
      deps.scheduleTick ??
      ((fn: () => void, ms: number) => {
        const handle = setInterval(fn, ms);
        handle.unref?.();
        return () => clearInterval(handle);
      });
    timerStop = schedule(() => tick(), TICK_MS);
  }

  function tick(): void {
    const at = now();
    scanStalls(at);
    for (const [providerId, s] of routes.entries()) {
      if (!s.open || at < s.nextProbeAt || probing.has(providerId)) continue;
      const target = targets.get(providerId);
      if (!target?.url) continue;
      probing.add(providerId);
      void probe(target.url, config.probeTimeoutMs)
        .then((up) => {
          const doneAt = now();
          if (up) {
            recordSuccess(providerId, doneAt, "probe");
          } else {
            const cur = routes.get(providerId);
            if (cur?.open) {
              cur.nextProbeAt = doneAt + config.probeIntervalMs;
            }
          }
        })
        .catch(() => {
          const cur = routes.get(providerId);
          if (cur?.open) cur.nextProbeAt = now() + config.probeIntervalMs;
        })
        .finally(() => {
          probing.delete(providerId);
        });
    }
    if (!hasWork(at)) {
      timerStop?.();
      timerStop = undefined;
    }
  }

  function guardOf(providerId: string): ProviderCallGuard {
    return {
      admit: (at?: number) => admitRoute(providerId, at),
      blockedText: (at?: number) => blockedTextOf(providerId, at),
    };
  }

  function admitRoute(providerId: string, at?: number): boolean {
    if (!config.enabled) return true;
    const s = routes.get(providerId);
    if (!s || !s.open) return true;
    const t = at ?? now();
    if (t >= s.nextProbeAt) {
      s.nextProbeAt = t + config.probeIntervalMs; // consume the half-open slot
      return true;
    }
    return false;
  }

  function blockedTextOf(providerId: string, at?: number): string {
    const facts = downFacts(providerId);
    if (at !== undefined && facts.nextProbeAt < at) facts.nextProbeAt = at;
    return renderBlockedText(facts);
  }

  return {
    guard: guardOf,

    admit: admitRoute,

    blockedText: blockedTextOf,

    observe(message, sessionKey, at?): void {
      if (!config.enabled) return;
      const providerId =
        typeof message?.provider === "string" ? message.provider : "";
      if (!providerId || !targets.has(providerId)) return;
      const t = at ?? now();
      const ok = message?.stopReason !== "error";
      observeSession(sessionKey, providerId, ok, t);
      if (ok) {
        recordSuccess(providerId, t, "call");
        return;
      }
      const errText = String(message?.errorMessage ?? "");
      if (classifyConnectivityFailure(errText)) {
        recordConnectivityFailure(providerId, errText, t);
        ensureTick();
      }
    },

    openRoutes(): DownFacts[] {
      const out: DownFacts[] = [];
      for (const [providerId, s] of routes.entries()) {
        if (s.open) out.push(downFacts(providerId));
      }
      return out;
    },

    stop(): void {
      timerStop?.();
      timerStop = undefined;
    },
  };
}
