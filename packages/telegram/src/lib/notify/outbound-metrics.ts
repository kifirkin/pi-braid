/**
 * The gate's counters: tracked acks, owner messages by source, suppressed
 * escalations and refusals by rule, plus the one-page metric line. Module
 * state lives here and is read or changed through the exported functions.
 */
import type {
  OutboundMetricsSnapshot,
  OutboundRefusalRule,
  OutboundSource,
} from "./outbound-types.js";

const HOUR_MS = 60 * 60 * 1000;

interface SentStamp {
  source: OutboundSource;
  at: number;
}

function emptySnapshot(): OutboundMetricsSnapshot {
  return {
    trackedAcks: 0,
    ownerMessagesLastHour: {},
    ownerMessagesTotal: {},
    escalationsSuppressed: 0,
    refusalsByRule: {},
    windowMs: HOUR_MS,
  };
}

let metrics: OutboundMetricsSnapshot = emptySnapshot();
let sentStamps: SentStamp[] = [];

/** Record one delivered owner-facing message (called by the gate). */
export function noteOwnerMessage(
  source: OutboundSource,
  at: number = Date.now(),
): void {
  metrics.ownerMessagesTotal[source] =
    (metrics.ownerMessagesTotal[source] ?? 0) + 1;
  sentStamps.push({ source, at });
  if (sentStamps.length > 512) sentStamps = sentStamps.slice(-256);
}

/** Record one tracked "Working…" ack. */
export function noteTrackedAck(): void {
  metrics.trackedAcks += 1;
}

/** Record one refusal (called by the gate; exported for the meter's callers). */
export function noteRefusal(rule: OutboundRefusalRule): void {
  metrics.refusalsByRule[rule] = (metrics.refusalsByRule[rule] ?? 0) + 1;
}

/** Record escalations folded into a digest rather than sent on their own. */
export function noteEscalationsSuppressed(count: number): void {
  if (!Number.isFinite(count) || count <= 0) return;
  metrics.escalationsSuppressed += Math.floor(count);
}

/** The counters, with the hourly view computed against `nowMs`. */
export function outboundMetricsSnapshot(
  nowMs: number = Date.now(),
): OutboundMetricsSnapshot {
  const hour: Partial<Record<OutboundSource, number>> = {};
  for (const stamp of sentStamps) {
    // The window is [now - 1h, now]: a send exactly an hour old has left it.
    if (nowMs - stamp.at >= HOUR_MS || stamp.at > nowMs) continue;
    hour[stamp.source] = (hour[stamp.source] ?? 0) + 1;
  }
  return { ...metrics, ownerMessagesLastHour: hour };
}

/** Reset every counter (fixtures). */
export function resetOutboundMetrics(): void {
  metrics = emptySnapshot();
  sentStamps = [];
}

const SOURCE_ORDER: OutboundSource[] = [
  "tool",
  "tracked",
  "summary",
  "turn-notify",
  "adherence-digest",
  "watchdog-signal",
  "outage-notify",
];

/**
 * One-page metric line. `hour`/`total` list only the sources that carried
 * traffic, in a stable order, so a log line stays comparable between runs.
 */
export function renderOutboundMetrics(nowMs: number = Date.now()): string {
  const snap = outboundMetricsSnapshot(nowMs);
  const list = (m: Partial<Record<OutboundSource, number>>): string => {
    const parts = SOURCE_ORDER.filter((s) => (m[s] ?? 0) > 0).map(
      (s) => `${s} ${m[s]}`,
    );
    return parts.length > 0 ? parts.join(" · ") : "none";
  };
  const refused = Object.entries(snap.refusalsByRule)
    .map(([rule, n]) => `${rule} ${n}`)
    .sort()
    .join(" · ");
  return (
    `outbound metrics: tracked acks ${snap.trackedAcks} · ` +
    `owner messages/hour ${list(snap.ownerMessagesLastHour)} · ` +
    `escalations suppressed ${snap.escalationsSuppressed} · ` +
    `refusals ${refused || "none"}`
  );
}
