/**
 * Outage-watch message rendering (pure): owner down/recovery lines, the
 * blocked-call terminal text, stall lines and the session label.
 */

// Message rendering (pure)

/** Notifier outcome carried into the breaker's terminal text. */
export type NotifyOutcome = "pending" | "sent" | "recent" | "failed" | "absent";

const NOTIFY_LABEL: Record<NotifyOutcome, string> = {
  pending: "Owner alert pending",
  sent: "Owner alert sent",
  recent: "Owner alert already sent on this host",
  failed: "Owner alert failed",
  absent: "No owner alert channel (Telegram not configured)",
};

/** Local wall-clock HH:MM:SS. Tests pin TZ when they compare text. */
export function formatOutageClock(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function humanizeDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return `${minutes} min`;
}

export function excerpt(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The observable facts a down transition carries (all caller-supplied). */
export interface DownFacts {
  providerId: string;
  failures: number;
  firstFailureAt: number;
  openedAt: number;
  nextProbeAt: number;
  lastError?: string;
  notify: NotifyOutcome;
  /** Sessions with at least one failure and no success since. */
  sessionsFailing: number;
}

/**
 * The terminal text a blocked provider call throws. It MUST stay outside
 * pi-core's retryable-provider-error vocabulary (network/5xx/throttle words)
 * so the turn ends here instead of re-running into the outage; the guard
 * test and the live proof both assert that property.
 */
export function renderBlockedText(facts: DownFacts): string {
  const since = formatOutageClock(facts.firstFailureAt);
  const next = formatOutageClock(facts.nextProbeAt);
  return (
    `Provider route "${facts.providerId}" is paused by the connectivity ` +
    `watchdog: ${facts.failures} consecutive transport failures since ${since}. ` +
    `Attempts are paused until the next health check at ${next}. ` +
    `${NOTIFY_LABEL[facts.notify]}. ` +
    `This is a watchdog decision, not a request rejection; a later turn ` +
    `retries automatically once the route answers again.`
  );
}

/** The owner-facing down message (Telegram plain text). */
export function renderOwnerDownText(facts: DownFacts): string {
  const since = formatOutageClock(facts.firstFailureAt);
  const next = formatOutageClock(facts.nextProbeAt);
  const hint = facts.lastError
    ? ` Last failure: ${excerpt(facts.lastError)}.`
    : "";
  const sessions =
    facts.sessionsFailing > 0
      ? ` Sessions failing right now: ${facts.sessionsFailing}.`
      : "";
  return (
    `[braid] Provider route "${facts.providerId}" DOWN since ${since} ` +
    `(${facts.failures} consecutive transport failures).${hint}${sessions} ` +
    `Attempts to this route fail fast until it answers again; next check ` +
    `~${next}. No restart needed: recovery is automatic.`
  );
}

/** The owner-facing recovery message. */
export function renderOwnerUpText(facts: {
  providerId: string;
  downSince: number;
  recoveredAt: number;
}): string {
  return (
    `[braid] Provider route "${facts.providerId}" RECOVERED at ` +
    `${formatOutageClock(facts.recoveredAt)} (was down ` +
    `${humanizeDuration(facts.recoveredAt - facts.downSince)}). ` +
    `The health check passed; retries resume automatically.`
  );
}

/** One session's stall fact. */
export interface StallFacts {
  sessionLabel: string;
  providerId: string;
  failingForMs: number;
  consecutive: number;
}

/** The stall log line (and Telegram line) for one session. */
export function renderStallText(facts: StallFacts): string {
  const consecutive =
    facts.consecutive > 0
      ? `, ${facts.consecutive} consecutive on the route`
      : "";
  return (
    `[braid] Session ${facts.sessionLabel}: LLM attempts failing for ` +
    `${humanizeDuration(facts.failingForMs)} (route "${facts.providerId}"` +
    `${consecutive}). The outage watchdog is tracking it; no action needed ` +
    `yet.`
  );
}

/** Basename of a session file, trimmed; falls back to the raw key. */
export function sessionLabel(key: string): string {
  const base = key.split(/[\\/]/).pop() ?? key;
  const trimmed = base.replace(/\.jsonl$/, "");
  return trimmed.length > 32 ? `${trimmed.slice(0, 31)}…` : trimmed;
}
