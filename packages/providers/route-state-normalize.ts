/**
 * Tolerant parsing of the persisted route-state document, plus the schema and
 * string helpers its normalizers share with the store.
 *
 * A sibling part of the route-state module (`./route-state.ts` is the entry
 * and the store; no runtime state lives here). Holds `normalizeState` (the
 * envelope check and lenient per-entry normalization), the `dedupe` and
 * `sameStrings` helpers, and the `asRecord` / `asNumber` / `asString` guards.
 */

import { STATE_VERSION } from "./route-state-types";
import type {
  RouteFailbackRecord,
  RouteProbeRecord,
  RouteState,
  RouteStateEntry,
} from "./route-state-types";

/**
 * Validate the document envelope; entries are normalized leniently so one bad
 * entry never discards the rest. Returns null only when the envelope itself is
 * unusable.
 */
export function normalizeState(value: unknown): RouteState | null {
  const doc = asRecord(value);
  if (!doc) return null;
  if (doc.version !== STATE_VERSION) return null;
  const rawRoutes = asRecord(doc.routes);
  if (!rawRoutes) return null;
  const routes: Record<string, RouteStateEntry> = {};
  for (const [providerId, rawEntry] of Object.entries(rawRoutes)) {
    const entry = asRecord(rawEntry);
    if (entry) routes[providerId] = normalizeEntry(entry);
  }
  return {
    version: STATE_VERSION,
    rev: asNumber(doc.rev) ?? 0,
    savedAt: asNumber(doc.savedAt) ?? 0,
    routes,
  };
}

function normalizeEntry(raw: Record<string, unknown>): RouteStateEntry {
  const probe = asRecord(raw.lastProbe);
  const failback = asRecord(raw.failback);
  return {
    lastProbe: probe ? normalizeProbe(probe) : null,
    deathClass: asString(raw.deathClass) ?? null,
    deathAt: asNumber(raw.deathAt) ?? 0,
    deathKeyHash: asString(raw.deathKeyHash) ?? null,
    deathModelId: asString(raw.deathModelId) ?? null,
    deathStatus: asNumber(raw.deathStatus) ?? null,
    failback: failback ? normalizeFailback(failback) : null,
    warmModels: dedupe(
      Array.isArray(raw.warmModels)
        ? raw.warmModels.filter((m): m is string => typeof m === "string")
        : [],
    ),
  };
}

function normalizeProbe(raw: Record<string, unknown>): RouteProbeRecord {
  const probe: RouteProbeRecord = {
    state: asString(raw.state) ?? "unknown",
    at: asNumber(raw.at) ?? 0,
  };
  const headroom = asNumber(raw.headroomPct);
  if (headroom !== undefined) probe.headroomPct = headroom;
  const spend = asNumber(raw.spendUsd);
  if (spend !== undefined) probe.spendUsd = spend;
  const cap = asNumber(raw.capUsd);
  if (cap !== undefined) probe.capUsd = cap;
  const remaining = asNumber(raw.remainingUsd);
  if (remaining !== undefined) probe.remainingUsd = remaining;
  const reset = asNumber(raw.resetAt);
  if (reset !== undefined) probe.resetAt = reset;
  const reason = asString(raw.reason);
  if (reason !== undefined) probe.reason = reason;
  return probe;
}

function normalizeFailback(raw: Record<string, unknown>): RouteFailbackRecord {
  return { target: asString(raw.target) ?? "", at: asNumber(raw.at) ?? 0 };
}

export function dedupe(modelIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of modelIds) {
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function sameStrings(
  a: readonly string[],
  b: readonly string[],
): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
