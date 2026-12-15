/**
 * Process-global seams an auxiliary call reports through: the emergency
 * offload runner, key-ring feedback and route usability. Re-exported by
 * ./llm-call.ts.
 */

import { createLogger } from "../core/logger.js";
import {
  getContextEmergencyOffloadRunner,
  getExtensionCtxProvider,
  getKeyRingFeedbackHandler,
} from "../state/global-state.js";

const log = createLogger("llm-call");

/**
 * Run the published emergency offloader (context-manager's
 * context-emergency.ts) against the current session context. Lossy-safe:
 * when the runner or ctx provider has not been published (extension not
 * loaded), or either throws, this returns 0 — the caller then takes the
 * normal error path. Returns the number of oversized toolResults stubbed
 * (0 = nothing shrank — the caller must NOT retry).
 */
export function runEmergencyOffloadForCall(): Promise<number> {
  const runner = getContextEmergencyOffloadRunner();
  const provider = getExtensionCtxProvider();
  if (!runner || !provider) return Promise.resolve(0);
  let ctx: unknown;
  try {
    ctx = provider();
  } catch {
    return Promise.resolve(0);
  }
  if (!ctx) return Promise.resolve(0);
  return Promise.resolve(runner(ctx, "llm-retry")).then(
    (r) => (r && r.offloaded > 0 ? r.offloaded : 0),
    () => 0,
  );
}

/**
 * Feed a failed callLlm back into the key ring that owns this model, so a
 * direct (non-message_end) 429/403 exhausts + rotates instead of leaving no
 * trace in the ring. The providers extension publishes a handler
 * into a process-global slot at load; with no handler registered (e.g. the
 * providers extension isn't loaded) this is a silent no-op — lossy-safe.
 * Attribution is per-call (this model's own id/provider); the handler resolves
 * the owning ring, so two providers' rings can never be confused.
 */
export function reportLlmFailureToKeyRing(
  model: { id: string; provider?: string },
  errText: unknown,
): void {
  const handler = getKeyRingFeedbackHandler();
  if (!handler) return;
  try {
    handler.reportFailure(model.id, model.provider, String(errText ?? ""));
  } catch {
    // non-fatal — the ring must never break an LLM call
  }
}

/**
 * Feed a successful callLlm back so the serving key's backoff is healed
 * (mirrors handleMessageEnd's success path). No-op when no handler is
 * published, and the handler itself skips foreign models / healthy keys.
 */
export function reportLlmSuccessToKeyRing(model: { id: string; provider?: string }): void {
  const handler = getKeyRingFeedbackHandler();
  if (!handler) return;
  try {
    handler.reportSuccess(model.id, model.provider);
  } catch {
    // non-fatal
  }
}

/**
 * (provider, model) pairs whose unusable answer was already reported this
 * process. Bounded by the route table times the model ids in play, and cleared
 * when the module is re-evaluated (/reload), which is the sense in which the
 * notice is once per process.
 */
const reportedUnusableModels = new Set<string>();

/**
 * The skip notice, once per (provider, model) per process, through the same
 * log channel every other auxiliary-call diagnostic uses. Repeats are silent,
 * so a session that keeps re-resolving an unusable model writes one line.
 */
function reportUnusableModelOnce(model: { id: string; provider?: string }): void {
  const provider = model.provider ?? "unknown";
  const key = `${provider}/${model.id}`;
  if (reportedUnusableModels.has(key)) return;
  reportedUnusableModels.add(key);
  log.info(
    `Skipping auxiliary model ${provider}/${model.id}: the provider reports it ` +
      `unusable right now (no usable key, or a request it just rejected).`,
  );
}

/**
 * The one yes/no question core asks the providers seam before re-using a
 * (provider, model) pair for an auxiliary call: can this pair serve a request
 * right now? The handler owns the answer, so core learns no route vocabulary:
 * it asks and skips, it does not interpret.
 *
 * Fail-open by construction: with nothing published, no query method, or a
 * throwing query, the answer is true, so auxiliary calls behave exactly as they
 * did before the seam existed. A false answer is reported once.
 */
export function isModelRouteUsable(model: { id: string; provider?: string }): boolean {
  const handler = getKeyRingFeedbackHandler();
  const query = handler && (handler as { routeUsable?: unknown }).routeUsable;
  if (typeof query !== "function") return true;
  let usable: boolean;
  try {
    usable =
      (query as (modelId: string, providerId: string | undefined) => boolean).call(
        handler,
        model.id,
        model.provider,
      ) !== false;
  } catch {
    return true; // the seam must never break an auxiliary call
  }
  if (!usable) reportUnusableModelOnce(model);
  return usable;
}
