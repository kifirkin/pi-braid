/**
 * Outage-watch state and public interface types: breaker and session state,
 * transition facts, watcher dependencies and the watcher handle.
 */

import type { ProvidersLogLevel } from "../log";
import type {
  OutageConfig,
  OutageRouteTarget,
  ProviderOutageNotifySender,
} from "./config";
import type { ProviderCallGuard } from "./guard";
import type { DownFacts, NotifyOutcome } from "./render";

// Breaker state

export interface RouteState {
  consecutive: number;
  firstFailureAt: number;
  lastFailureAt: number;
  lastError: string;
  open: boolean;
  openedAt: number;
  nextProbeAt: number;
  notify: NotifyOutcome;
}

export interface SessionSpan {
  providerId: string;
  firstFailureAt: number;
  lastFailureAt: number;
  consecutiveErrors: number;
  logged: boolean;
}

interface TransitionDown {
  kind: "down";
  providerId: string;
  failures: number;
  firstFailureAt: number;
  openedAt: number;
  nextProbeAt: number;
  lastError: string;
}

interface TransitionUp {
  kind: "up";
  providerId: string;
  downSince: number;
  recoveredAt: number;
  /** What proved recovery: a real call or the bounded probe. */
  via: "call" | "probe";
}

export type Transition = TransitionDown | TransitionUp;

export interface OutageWatchDeps {
  targets: readonly OutageRouteTarget[];
  config?: OutageConfig;
  now?: () => number;
  /** Notifier override (tests); default reads the process-global slot. */
  sender?: ProviderOutageNotifySender | null;
  /** Probe override (tests); default is the bounded HTTP probe. */
  probe?: (url: string, timeoutMs: number) => Promise<boolean>;
  claimPath?: string;
  /** Log sink override (tests); default routes through providerLog. */
  log?: (level: ProvidersLogLevel, scope: string, message: string) => void;
  /** Timer injection (tests); default is setInterval/unref. */
  scheduleTick?: (fn: () => void, ms: number) => () => void;
}

export interface ProviderOutageWatch {
  /** Gate for one route's provider dispatch. */
  guard(providerId: string): ProviderCallGuard;
  /** True when the provider call may proceed (consumes a half-open slot). */
  admit(providerId: string, at?: number): boolean;
  /** The terminal text for a call the gate refused. */
  blockedText(providerId: string, at?: number): string;
  /** message_end feed: one call per assistant message of a tracked route. */
  observe(
    message: {
      provider?: unknown;
      stopReason?: unknown;
      errorMessage?: unknown;
    },
    sessionKey: string,
    at?: number,
  ): void;
  /** Snapshot for diagnostics/tests: open routes and their facts. */
  openRoutes(): DownFacts[];
  stop(): void;
}
