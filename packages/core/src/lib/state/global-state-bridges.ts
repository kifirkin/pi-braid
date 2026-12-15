/**
 * Provider, context-manager, and auxiliary-LLM bridges: the key-ring feedback
 * handler, the route-exhaustion slot, the emergency offload runner, the
 * extension context provider, and the once-per-process degraded-transport
 * latch. Re-exported by ./global-state.ts.
 */

import { defineSlot, describeValue, type SlotRefusal } from "./slot.js";

// The pi-braid-providers extension owns the API key rings; core's callLlm and
// contrib's vision wrapper make direct LLM calls that never emit message_end,
// so a 429/403 from them must feed back into the ring that owns that
// provider/model to rotate off a dead key (the ring would otherwise serve the
// same dead key forever on those paths). providers publishes its handler into
// this process-global slot at extension load (providers/ring-lifecycle.ts
// publishKeyRingFeedback).
//
// globalThis (not a module-level let) because the two packages cannot import
// each other — providers stays standalone (no pi-core import) and has no
// exports map — and the slot must survive /reload. KEY_RING_FEEDBACK_KEY is
// THE one deliberate cross-package seam; keep the literal in sync with
// packages/providers/ring-lifecycle.ts.
export const KEY_RING_FEEDBACK_KEY = "__braid_key_ring_feedback_handler";

/**
 * Ring-feedback handler invoked on direct LLM-call outcomes. Structurally
 * implemented by providers/ring-lifecycle.ts createKeyRingFeedbackHandler();
 * modelId/providerId are the model that made the call (providers resolves the
 * owning ring from them — no module-global last-writer-wins).
 */
export interface KeyRingFeedbackHandler {
  reportFailure(modelId: string, providerId: string | undefined, errText: string): void;
  reportSuccess(modelId: string, providerId: string | undefined): void;
}

/** Read the ring-feedback handler published by the providers extension. */
export function getKeyRingFeedbackHandler(): KeyRingFeedbackHandler | null {
  const h = (globalThis as Record<string, unknown>)[KEY_RING_FEEDBACK_KEY];
  return h && typeof h === "object" ? (h as KeyRingFeedbackHandler) : null;
}

/** Override/clear the ring-feedback handler. Test + registration helper. */
export function setKeyRingFeedbackHandler(handler: KeyRingFeedbackHandler | null): void {
  (globalThis as Record<string, unknown>)[KEY_RING_FEEDBACK_KEY] = handler ?? null;
}

/** Clear the slot. Test helper. */
export function resetKeyRingFeedbackHandler(): void {
  (globalThis as Record<string, unknown>)[KEY_RING_FEEDBACK_KEY] = null;
}

// The other half of the ring's story crosses here too. Only the providers
// package can answer "does this route have a usable key left"; core is where
// the agent is told. providers publishes the routes whose every key is spent
// into a process-global Map (providers/ring-health.ts publishRouteExhaustion)
// and core reads it where it speaks (the turn-start whisper in
// extensions/self/auto-recovery). Same crossing as KEY_RING_FEEDBACK_KEY
// above with the direction reversed: providers writes, core reads.
//
// The record is counts and two clocks. No policy lives here: no throttle, no
// latch, no sentence, so the layer that owns the speaking owns all three. The
// literal MUST stay in sync with packages/providers/ring-health.ts
// ROUTE_EXHAUSTION_SLOT_KEY.
const routeExhaustionSlot = defineSlot<Map<string, ExhaustedRoute>>({
  key: "__braid_route_exhaustion",
  version: 1,
  owner: "packages/providers/ring-health.ts",
  parse: parseExhaustedRoutes,
});

export const ROUTE_EXHAUSTION_SLOT_KEY = routeExhaustionSlot.key;

/** One route out of usable keys, as the ring last reported it. */
export interface ExhaustedRoute {
  /** The route's configured id, as the request that spent it named it. */
  routeId: string;
  /** Usable keys at the observation that wrote the record. */
  usable: number;
  /** Keys the ring holds. */
  total: number;
  /** Epoch ms the earliest spent key returns, or null when none is timed. */
  nextRetryAt: number | null;
  /** Epoch ms of the observation that wrote the record. */
  observedAt: number;
}

/**
 * The publisher's Map shape, validated record by record. A record this module
 * cannot read is not a route it may report, so it is skipped; a value that is
 * not a Map at all is refused, because the reader cannot tell what it is.
 */
function parseExhaustedRoutes(value: unknown): Map<string, ExhaustedRoute> | SlotRefusal {
  if (!(value instanceof Map)) {
    return {
      refuse: `expected a Map<string, ExhaustedRoute>, found ${describeValue(value)}`,
    };
  }
  const routes = new Map<string, ExhaustedRoute>();
  for (const raw of value.values()) {
    if (!raw || typeof raw !== "object") continue;
    const record = raw as Record<string, unknown>;
    const { routeId, usable, total, nextRetryAt, observedAt } = record;
    if (typeof routeId !== "string" || !routeId) continue;
    if (typeof usable !== "number" || !Number.isFinite(usable)) continue;
    if (typeof total !== "number" || !Number.isFinite(total)) continue;
    if (typeof observedAt !== "number" || !Number.isFinite(observedAt)) continue;
    routes.set(routeId, {
      routeId,
      usable,
      total,
      nextRetryAt:
        typeof nextRetryAt === "number" && Number.isFinite(nextRetryAt) ? nextRetryAt : null,
      observedAt,
    });
  }
  return routes;
}

/**
 * The routes out of usable keys, as the publishing process last observed them.
 * Empty when no publisher ran in this process (providers not loaded) or when
 * no route is spent. The slot refuses a value it cannot parse; this reader is
 * on a turn-start path, so it reports no routes and names the refusal rather
 * than throwing into the turn. Copies are returned, so a reader cannot edit
 * the publisher's records in place.
 */
export function readExhaustedRoutes(): ExhaustedRoute[] {
  let routes: Map<string, ExhaustedRoute> | undefined;
  try {
    routes = routeExhaustionSlot.tryGet();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(
      `[braid] route exhaustion slot unreadable; reporting no exhausted routes: ${reason}`,
    );
    return [];
  }
  return routes ? [...routes.values()] : [];
}

//
// The emergency offloader (context-manager/handlers/context-emergency.ts)
// must be callable from code that lives OUTSIDE the context-manager extension
// tree: llm-call's retry path (lib/ai), the heartbeat consolidation gate, and
// the providers pre-send guard. Those consumers cannot import the extension
// module directly (layering + heavy import chain), so — like KEY_RING_FEEDBACK_
// KEY above — context-manager publishes a runner into a process-global slot
// and consumers read it lossy-safe (absent → no-op).

export const CONTEXT_EMERGENCY_OFFLOAD_RUNNER_KEY = "__braid_context_emergency_offload_runner";

/** What one emergency offload run did (consumers decide on retry). */
export interface ContextEmergencyOffloadResult {
  /** Entries actually stubbed this run (0 = nothing shrank → do NOT retry). */
  offloaded: number;
  /** In-context chars freed by stubbing. */
  charsSaved: number;
  /** Whether the run hit an error and left the context untouched. */
  error?: string;
}

/**
 * Run the emergency size-driven offload against the CURRENT session context.
 * Implemented by context-manager (needs ctx to read session state + settings);
 * reason is a short label for the log line ("llm-retry", "heartbeat-gate",
 * "compaction-413", "pre-send"). Must never throw (publish side wraps).
 */
export type ContextEmergencyOffloadRunner = (
  ctx: unknown,
  reason: string,
) => ContextEmergencyOffloadResult | Promise<ContextEmergencyOffloadResult>;

/** Publish the emergency-offload runner (called by context-manager at load). */
export function setContextEmergencyOffloadRunner(runner: ContextEmergencyOffloadRunner): void {
  (globalThis as Record<string, unknown>)[CONTEXT_EMERGENCY_OFFLOAD_RUNNER_KEY] = runner;
}

/**
 * Read the published emergency-offload runner. Null when context-manager has
 * not loaded (or was reloaded without re-publishing) — callers treat this as
 * "cannot shrink" and proceed with their normal failure path.
 */
export function getContextEmergencyOffloadRunner(): ContextEmergencyOffloadRunner | null {
  const fn = (globalThis as Record<string, unknown>)[CONTEXT_EMERGENCY_OFFLOAD_RUNNER_KEY];
  return typeof fn === "function" ? (fn as ContextEmergencyOffloadRunner) : null;
}

/** Clear the slot. Test helper. */
export function resetContextEmergencyOffloadRunner(): void {
  delete (globalThis as Record<string, unknown>)[CONTEXT_EMERGENCY_OFFLOAD_RUNNER_KEY];
}

/**
 * ExtensionContext provider. Modules under lib/ have no ctx of their own, so
 * the enforcement session-start handler publishes a closure over the CURRENT
 * session's ctx. Consumers: the emergency-offload retry path in llm-call.ts,
 * and the auxiliary LLM path's registry/auth lookup in the same module.
 * Single-session design, same as the LLM call listeners in ./global-state-process.ts.
 *
 * The name is general because the slot carries the whole context, not one
 * consumer's slice of it: a second consumer must not need a second slot.
 */
export const EXTENSION_CTX_PROVIDER_KEY = "__braid_extension_ctx_provider";

/** Publish the ctx provider (called by enforcement's session-start handler). */
export function setExtensionCtxProvider(provider: () => unknown): void {
  (globalThis as Record<string, unknown>)[EXTENSION_CTX_PROVIDER_KEY] = provider;
}

/** Read the published ctx provider (null when enforcement has not loaded). */
export function getExtensionCtxProvider(): (() => unknown) | null {
  const fn = (globalThis as Record<string, unknown>)[EXTENSION_CTX_PROVIDER_KEY];
  return typeof fn === "function" ? (fn as () => unknown) : null;
}

/** Clear the slot. Test helper. */
export function resetExtensionCtxProvider(): void {
  delete (globalThis as Record<string, unknown>)[EXTENSION_CTX_PROVIDER_KEY];
}

/**
 * Emergency-offload spellings of the accessors above. Same one slot: the
 * context-emergency retry path was built against these names, and a test that
 * publishes through one name must be visible through the other.
 */
export function setContextEmergencyCtxProvider(provider: () => unknown): void {
  setExtensionCtxProvider(provider);
}

/** @see setContextEmergencyCtxProvider */
export function getContextEmergencyCtxProvider(): (() => unknown) | null {
  return getExtensionCtxProvider();
}

/** @see setContextEmergencyCtxProvider */
export function resetContextEmergencyCtxProvider(): void {
  resetExtensionCtxProvider();
}

//
// llm-call.ts dispatches auxiliary calls through the published extension
// context (ctx.modelRegistry). When nothing has published a context it
// degrades to pi-ai's compat transport, which carries the model's credential
// but neither the session id nor configured provider headers. That degradation
// is announced once per process, never per call. globalThis-backed rather than
// a module-level `let`: the extension module tree is re-evaluated on /reload,
// so a module-level flag would be lost and the same degradation announced
// again.
const AUX_DEGRADED_TRANSPORT_WARNED_KEY = "__braid_aux_degraded_transport_warned";

/** True once the auxiliary-call degraded-transport warning has been emitted. */
export function hasWarnedAuxDegradedTransport(): boolean {
  return (globalThis as Record<string, unknown>)[AUX_DEGRADED_TRANSPORT_WARNED_KEY] === true;
}

/** Record that the auxiliary-call degraded-transport warning has been emitted. */
export function markAuxDegradedTransportWarned(): void {
  (globalThis as Record<string, unknown>)[AUX_DEGRADED_TRANSPORT_WARNED_KEY] = true;
}

/** Clear the latch. Test helper. */
export function resetAuxDegradedTransportWarning(): void {
  delete (globalThis as Record<string, unknown>)[AUX_DEGRADED_TRANSPORT_WARNED_KEY];
}
