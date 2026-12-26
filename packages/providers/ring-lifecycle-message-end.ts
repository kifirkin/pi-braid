/**
 * The message_end handler: the single ring-lifecycle path for the agent loop.
 * Handles WAF sanitization and repeat notes, shape/capacity/transport/key
 * classes, key exhaustion and self-heal markers, and route-walk consultation
 * through the rotation hooks.
 */

import { createThrottledLogger, providerLog } from "./log";
import { lastServedKeySlot } from "./ring-lifecycle-auth";
import { classifyFailure } from "./ring-lifecycle-classify";
import {
  SELF_HEAL_RETRY_MARKER,
  UNAVAILABLE_RETRY_MARKER,
  WAF_RETRY_MARKER,
  canReclassifyForTurnRetry,
  sanitizeWafError,
} from "./ring-lifecycle-markers";
import {
  isBackendUnavailable,
  isLocalRingExhaustionError,
  isWafBlockError,
  llmErrorWaf,
} from "./ring-lifecycle-predicates";
import { resolveRingMetaForMessage } from "./ring-lifecycle-registry";

/** Throttled sink for the stale-active-slot skip (a key failure whose slot rotated). */
const staleSlotSkipLog = createThrottledLogger();

/** Optional hooks for the route-order rotation engine (see that section above). */
export interface MessageEndHooks {
  rotation?: {
    /**
     * Called for a death the walk is consulted for: any key-rotation error
     * whose ring reports zero usable keys, any shape-class (HTTP 4xx) rejection,
     * and any capacity-class refusal (a full serving cell) — the last two do not
     * touch the ring at all. providerId is the route that died; modelId is the
     * dead turn's own model id, so the engine can re-serve the SAME id over
     * another route.
     */
    onRingExhausted(
      providerId: string,
      errText: string,
      modelId: string,
    ): string | null | Promise<string | null>;
    /**
     * Count one edge/WAF block for this (route, model id) and report whether
     * the route has now refused the SAME request repeatedly (see
     * `RotationEngine.noteWafBlock`). Optional: absent, every WAF block keeps
     * today's same-route retry — byte-identical to a build without the engine.
     */
    noteWafBlock?(providerId: string, modelId: string): boolean;
  };
}

/**
 * message_end logic — the single ring-lifecycle path.
 *
 * message_end is the ONLY event with reliable per-request identity: the
 * message is the turn's full AssistantMessage carrying `provider` and `model`
 * (verified in pi-agent-core's shipped dist). All key-ring rotation happens
 * here, per event:
 *   - non-error turn (stop / tool_calls / length / aborted): markSuccess() so
 *     a key that served a real request has its backoff healed.
 *   - stopReason "error" matching quota/auth/403: exhaust the active key and
 *     persist the state so restarts skip it, and return a
 *     replacement AssistantMessage carrying the self-heal retry marker when a
 *     fresh key remains — pi-core applies the replacement and re-runs the turn
 *     on the next key (see the module header).
 * Each event rotates ONLY the ring belonging to its own turn — no module
 * global, so interleaved turns can never mark/exhaust the wrong ring.
 *
 * `hooks.rotation` (wired in index.ts) is consulted for the classes the walk
 * owns: the ring dead (usable===0) branch of a key-rotation error, any
 * shape-class (HTTP 4xx) rejection — the latter without touching the ring —
 * and an edge/WAF block that repeats for the same (route, model id), which is
 * a per-request refusal and not a transient edge. Without the hook the function
 * is byte-identical to a build without the engine. When the engage is async
 * (real setModel is), the function returns a Promise of the same result union —
 * the runner awaits message_end handlers.
 */
export function handleMessageEnd(
  event: any,
  hooks?: MessageEndHooks,
): { message: any } | undefined | Promise<{ message: any } | undefined> {
  const message = event?.message;
  const meta = resolveRingMetaForMessage(message?.provider, message?.model);
  if (!meta) return; // foreign model — not one of our key rings
  const { ring, providerId: providerLabel, errorLog } = meta;

  if (message.stopReason !== "error") {
    // Recovery: a successful turn after a throttled error burst clears the
    // throttler and surfaces one info line (mirrors telegram 16d), then heals
    // the ring's own key (markSuccess resets the key-ring throttlers too).
    if (errorLog.streak() > 0) {
      providerLog(
        "info",
        "providers/ring-lifecycle",
        `[pi-braid-providers] ${providerLabel} provider errors cleared — key ring recovered.`,
      );
      errorLog.reset();
    }
    ring.markSuccess();
    return;
  }

  const errText = String(message.errorMessage || "").toLowerCase();

  // Local transient ring exhaustion: the auth resolver refused before any
  // request was sent because every key is inside its backoff window. The ring
  // already knows that state and pi-ai's retry classifier already sees the
  // retryable provider-error phrase in the message, so nothing here changes: no
  // key is exhausted (no key served this turn), no marker is needed, and no
  // walk is consulted. Charging this text to the active key would re-penalize
  // an innocent key and spiral the shared backoff state.
  if (isLocalRingExhaustionError(errText)) return;

  // WAF / infra block: NOT a key problem. Do not exhaust and write no key-ring
  // state — the key is healthy; the request was stopped at the edge. The FIRST
  // consecutive block for a (route, model id) keeps today's answer: retry the
  // SAME route. A block that repeats for the same pair is not a transient edge
  // — the route is refusing this request — so the walk moves the turn; the key
  // ring is untouched either way. Distinct throttled sink so the flood stays
  // quiet while remaining loud once per window like the others.
  if (isWafBlockError(errText)) {
    const modelId = typeof message.model === "string" ? message.model : "";
    const repeat = hooks?.rotation?.noteWafBlock
      ? hooks.rotation.noteWafBlock(providerLabel, modelId)
      : false;
    llmErrorWaf.occurrence(
      "warn",
      "providers/ring-lifecycle",
      `[pi-braid-providers] Agent LLM edge/WAF block (${message.provider ?? message.model}): ${sanitizeWafError(message.errorMessage)} ` +
        (repeat
          ? `— the same route refused this request at the edge again; NOT key-rotation, moving the turn to another configured route.`
          : `— transient infra, NOT key-rotation; retrying on the same key.`),
    );
    // The raw HTML dump never survives: both branches return the compact
    // marker, because the returned message is what pi-core stores/displays.
    const sanitized = sanitizeWafError(message.errorMessage);
    if (repeat && hooks?.rotation) {
      const engaged = hooks.rotation.onRingExhausted(
        providerLabel,
        String(message.errorMessage ?? ""),
        modelId,
      );
      // A walk that found nothing (no other route can serve the id, or the
      // episode already moved elsewhere) leaves the sanitized error WITHOUT the
      // same-route retry marker: the route refused this request twice, so
      // re-sending it there is the livelock this path exists to end.
      const assemble = (marker: string | null): { message: any } => ({
        message: {
          ...message,
          errorMessage:
            marker && canReclassifyForTurnRetry(errText)
              ? `${sanitized}${marker}`
              : sanitized,
        },
      });
      if (engaged instanceof Promise) return engaged.then(assemble);
      return assemble(engaged);
    }
    if (canReclassifyForTurnRetry(errText)) {
      return {
        message: {
          ...message,
          errorMessage: `${sanitized}${WAF_RETRY_MARKER}`,
        },
      };
    }
    return { message: { ...message, errorMessage: sanitized } };
  }

  // Failure class
  // Each class keeps its own recovery, and the walk is consulted per CLASS, not
  // per ring health: a route that refuses a request is a fact about the
  // (route, request) pair, and the ring's keys are innocent.
  const failure = classifyFailure(errText);

  // The walk consultation, factored so the key-class and the shape-class paths
  // assemble the turn's replacement message identically: the hook decides the
  // target, the engine owns the marker text, and the reclassifiability gate is
  // the same for both.
  const consultWalk = (
    rotation: NonNullable<MessageEndHooks["rotation"]>,
  ): { message: any } | undefined | Promise<{ message: any } | undefined> => {
    const engaged = rotation.onRingExhausted(
      providerLabel,
      String(message.errorMessage ?? ""),
      typeof message.model === "string" ? message.model : "",
    );
    const assemble = (marker: string | null): { message: any } | undefined => {
      if (marker && canReclassifyForTurnRetry(errText)) {
        return {
          message: {
            ...message,
            errorMessage: `${String(message.errorMessage ?? "")}${marker}`,
          },
        };
      }
      return undefined;
    };
    if (engaged instanceof Promise) return engaged.then(assemble);
    return assemble(engaged);
  };

  // Shape rejection: the route refused THIS request. No key is exhausted and NO
  // key-ring state is written — the walk moves the request to another route, or
  // stops and says why. Without an engine the branch is skipped entirely:
  // byte-identical to a build without the feature.
  if (failure.class === "shape") {
    if (!hooks?.rotation) return;
    return consultWalk(hooks.rotation);
  }

  // Capacity refusal: the cell serving this model id is full. Nothing about the
  // key ring is written — the same predicate backs reportKeyRingFailure, so the
  // direct-call path leaves the key healthy too — and the walk moves the SAME
  // logical model id onto another route's model surface, or stops and names the
  // recorded model death. Skipped entirely without an engine: byte-identical to
  // a build without the feature.
  if (failure.class === "capacity") {
    if (!hooks?.rotation) return;
    return consultWalk(hooks.rotation);
  }

  // The backend serving this model is temporarily unavailable, in words pi's
  // retry vocabulary does not know (it lists "service" and "provider", not
  // "model"). The walk is consulted first when one is wired, because another
  // route may serve the same model id; a walk with nowhere to move, or no
  // engine at all, still leaves a turn worth retrying, so the marker goes on and
  // pi-core's own retry bound is what stops the ladder.
  if (
    (failure.class === "none" || failure.class === "transport") &&
    isBackendUnavailable(errText)
  ) {
    const retry = () =>
      canReclassifyForTurnRetry(errText)
        ? {
            message: {
              ...message,
              errorMessage: `${String(message.errorMessage ?? "")}${UNAVAILABLE_RETRY_MARKER}`,
            },
          }
        : undefined;
    if (!hooks?.rotation) return retry();
    const walked = consultWalk(hooks.rotation);
    if (walked instanceof Promise)
      return walked.then((result) => result ?? retry());
    return walked ?? retry();
  }

  // Transport: the route never answered, so neither the ring nor the walk has
  // anything to decide. The turn keeps its real error, no marker claims a
  // refusal, and pi-core's turn retry plus the connectivity watchdog own the
  // failure. Stated here rather than left to the `key` guard below so a later
  // edit to that guard cannot absorb this class. The backend-unavailable branch
  // above is the exception it has to be: this wording classifies transport, but
  // pi's retry vocabulary does not recognise it, so "pi-core owns the retry"
  // would be a promise nobody keeps.
  if (failure.class === "transport") return;

  // Key class only from here on. Same predicate the direct-call feed-back path
  // uses (reportKeyRingFailure) — one classification governs both paths;
  // payload (context-window) and unrecognized failures keep their own paths.
  if (failure.class !== "key") return;

  // Throttled: the first erroring turn in a burst is loud with full detail;
  // repeats within the window are silent. The key is still
  // exhausted every time so retryCount escalates the backoff toward max — on
  // the slot that actually served this turn: resolveKeyRingAuth records the
  // active-slot index at auth-resolution time, and if the ring's active index
  // moved since (another turn's exhaustion/rotation, a peer merge), the current
  // active key is innocent and exhausting it would punish a healthy credential.
  // A legitimate 401/403 that follows a resolve still matches its slot and
  // keeps the existing exhaust-and-rotate behavior.
  const served = lastServedKeySlot(ring);
  const activeMoved =
    served !== null && ring.health().activeIndex !== served.activeIndex;
  errorLog.occurrence(
    "warn",
    "providers/ring-lifecycle",
    `[pi-braid-providers] Agent LLM error (${message.provider ?? message.model}): "${errText.slice(0, 160)}" — ` +
      (activeMoved
        ? `key failure after the active slot moved; leaving the current active key untouched.`
        : `exhausting active key + persisting state.`),
  );
  if (activeMoved && served !== null) {
    staleSlotSkipLog.occurrence(
      "warn",
      "providers/ring-lifecycle",
      `[pi-braid-providers] ${providerLabel}: key failure arrived after the active slot moved ` +
        `(served slot ${served.activeIndex}, active slot ${ring.health().activeIndex}) — ` +
        `leaving the current active key untouched instead of charging an unrelated key.`,
    );
  } else {
    ring.exhaustActiveKey();
  }

  // Self-healing: a fresh key remains => hand the turn a
  // retryable marker so pi-core's turn-level retry re-runs this turn. The re-run
  // re-resolves auth per streamSimple, so getActiveKey (which skips the just-
  // exhausted key) serves the next key — the ring auto-flips instead of stalling.
  // No usable key left => fallback (below) or the loud ALL-KEYS-EXHAUSTED
  // warn + turn ends with the real error (pi-core bound: settings.retry.maxRetries).
  const ringHealth = ring.health();
  if (ringHealth.usable > 0 && canReclassifyForTurnRetry(errText)) {
    return {
      message: {
        ...message,
        errorMessage: `${String(message.errorMessage ?? "")}${SELF_HEAL_RETRY_MARKER}`,
      },
    };
  }

  // Route rotation: the dead ring has zero usable keys AND an engine is
  // wired. The hook walks the route table (the episode chain bounds it: one
  // engage per route per episode, continued only by the death of the route the
  // walk serves) and returns the route-generic retry marker when an engage
  // succeeded — pi-core's retry then re-runs the turn on the rotated route.
  // Without a hook the branch is skipped entirely: byte-identical behavior. The
  // marker is appended only when the raw error is reclassifiable; a
  // NON_RETRYABLE error keeps history honest while the rotation still covers
  // future turns.
  if (ringHealth.usable === 0 && hooks?.rotation) {
    return consultWalk(hooks.rotation);
  }

  return undefined;
}
