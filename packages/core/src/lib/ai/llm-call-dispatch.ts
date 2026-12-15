/**
 * Completion dispatch for auxiliary LLM calls: reads the published extension
 * context, resolves the session id, streams through the session model registry
 * with the compat transport as the degraded fallback, and holds the test-only
 * completion override. Re-exported by ./llm-call.ts.
 */

import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  ModelThinkingLevel,
  ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
// Degraded transport only: see completeAuxCall below. Compat resolves the
// credential from the model and the apiKey argument and nothing else, which is
// exactly the case it is reserved for (no published context, so no registry to
// resolve headers or the session id through).
import { completeSimple } from "@earendil-works/pi-ai/compat";
// Auxiliary calls dispatch through the session's model registry (see the
// completion-dispatch block below): pi-ai's compat entrypoint resolves an api
// key from the model and nothing else, so registry-resolved headers, configured
// provider headers, and the session id never reach a compat request. Compat is
// kept only as the degraded fallback for the no-context case. The registry is
// also where braid's own providers are registered (pi.registerProvider), so it
// is the one handle that reaches both built-in and custom providers.
import { createLogger } from "../core/logger.js";
import {
  getExtensionCtxProvider,
  hasWarnedAuxDegradedTransport,
  markAuxDegradedTransportWarned,
} from "../state/global-state.js";

const log = createLogger("llm-call");

// ── Completion dispatch ──────────────────────────────────────────────────────
//
// An auxiliary request is dispatched exactly like a session request: through
// ctx.modelRegistry, so pi-core resolves the credential, the configured and
// provider-declared headers, and the transport before the provider object
// sees it. `streamSimple` rather than `complete` because the options built
// below are provider-neutral (`reasoning` among them) and only the simple
// path maps them per API (thinking-level clamping, max-token clamping).
//
// lib/ai has no ctx of its own, so the registry is read from the extension
// context the enforcement session-start handler publishes (global-state.ts),
// per attempt: a retry can outlive the session that started it.

/** The slice of the published extension context this module reads. */
interface AuxCallContext {
  modelRegistry?: {
    streamSimple(
      model: Model<Api>,
      context: Context,
      options: ModelsSimpleStreamOptions,
    ): { result(): Promise<AssistantMessage> };
  };
  sessionManager?: { getSessionId?: () => string };
}

/** Read the published extension context, or null when none was published. */
function readAuxContext(): AuxCallContext | null {
  const provider = getExtensionCtxProvider();
  if (!provider) return null;
  try {
    return (provider() as AuxCallContext | null) ?? null;
  } catch {
    return null;
  }
}

/**
 * Session id for the request (per-conversation routing and prompt-cache
 * affinity). Undefined when no session manager is readable, never a sentinel:
 * an invented id would route the request to a conversation that does not
 * exist. Which header the id becomes is the provider's own business.
 */
export function resolveSessionId(): string | undefined {
  try {
    const id = readAuxContext()?.sessionManager?.getSessionId?.();
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Production completion. Primary path: the session's model registry, the same
 * path the session's own requests take, so pi-core resolves the credential,
 * the configured and provider-declared headers, the session id (which a
 * provider may turn into a routing header), and the transport.
 *
 * Degraded path: pi-ai's compat entrypoint, used only when nothing has
 * published a context. Compat resolves the credential from the model and the
 * apiKey argument and carries nothing else: no session id, no configured
 * provider headers. Auxiliary calls must still complete when the publisher
 * never ran (the publisher is the enforcement extension's session-start
 * handler, and enforcement is disableable), but the degradation is announced
 * once per process by warnDegradedTransportOnce so it is never mistaken for
 * the full path.
 */
async function completeAuxCall(
  model: Model<Api>,
  context: Context,
  options: ModelsSimpleStreamOptions,
): Promise<AssistantMessage> {
  const registry = readAuxContext()?.modelRegistry;
  if (registry) {
    return registry.streamSimple(model, context, options).result();
  }
  warnDegradedTransportOnce();
  return completeSimple(model, context, options as unknown as Parameters<typeof completeSimple>[2]);
}

/**
 * Announce the degraded transport exactly once per process, naming the
 * publisher that did not run and what the fallback does not carry. Silence
 * after the first line keeps a degraded session from flooding the log; the
 * latch is process-global (global-state.ts) so it survives session boundaries
 * and module re-evaluation on /reload.
 */
function warnDegradedTransportOnce(): void {
  if (hasWarnedAuxDegradedTransport()) return;
  markAuxDegradedTransportWarned();
  log.warn(
    "No session context published for auxiliary LLM calls (the enforcement " +
      "extension publishes it at session_start; enforcement is disableable). " +
      "Falling back to pi-ai's compat transport: the request carries the " +
      "model's credential only, without the session id or configured provider " +
      "headers. Auxiliary calls are degraded until the publisher runs.",
  );
}

// Test-only injection point: production dispatches through the registry
// (above). Behavioral tests
// (timeout, signal abort, retry behavior) need to stub that call without a
// real provider, and the injection is opt-in: production behavior is
// identical unless `__setCompleteSimpleForTest` is called. The setter is
// intentionally a module-private mutation (not a parameter on callLlm)
// because adding test-only parameters to the public API would pollute the
// surface and invite callers to "configure" test hooks by accident.
//
// Usage in tests:
//   import { __setCompleteSimpleForTest, __resetCompleteSimpleForTest } from "...";
//   __setCompleteSimpleForTest(async (model, ctx, opts) => {
//     // hang until aborted, then return error
//     return new Promise((resolve) => {
//       opts.signal.addEventListener("abort", () => resolve({ ... }));
//     });
//   });
//   // ... run test ...
//   __resetCompleteSimpleForTest();
//
// The setter only takes effect for the current process. There is no
// global state mutation across test files unless they import the
// module in the same process - which is fine for the test runner we
// use (one process per .mjs file via spawnSync).

/** One provider-neutral completion call. */
export type CompletionFn = (
  model: Model<Api>,
  context: Context,
  options: ModelsSimpleStreamOptions,
) => Promise<AssistantMessage>;

// The override slot is for test injection only; production uses the registry.
let _completionOverride: CompletionFn | null = null;

export function _resolveCompletion(): CompletionFn {
  return _completionOverride ?? completeAuxCall;
}

/**
 * @internal Test-only: override the completion call for behavioral testing.
 * Pass `null` to reset to the production implementation. NOT for use
 * in production code paths.
 */
export function __setCompleteSimpleForTest(fn: CompletionFn | null): void {
  _completionOverride = fn ?? null;
}

/**
 * Cast our locally-typed `simpleOptions` to the options shape the registry's
 * `streamSimple` expects.
 *
 * Why this exists: `reasoning` is typed `ModelThinkingLevel`, which includes
 * "off", while the SDK's stream-options `ThinkingLevel` does not list it.
 * pi-ai's runtime takes "off" and maps it (off if the model supports it,
 * else the lowest available level like "minimal"), so the value is sound at
 * runtime. One helper keeps the boundary explicit and findable; when the
 * SDK's stream-options type gains "off", this becomes an identity cast.
 */
export function toSimpleStreamOptions(opts: {
  apiKey: string | undefined;
  maxTokens: number;
  temperature: number;
  maxRetries: number;
  reasoning?: ModelThinkingLevel;
  signal: AbortSignal;
  sessionId?: string;
}): ModelsSimpleStreamOptions {
  return opts as unknown as ModelsSimpleStreamOptions;
}
