/**
 * Provider dispatch guard: gates a provider's stream/streamSimple calls behind
 * the outage breaker.
 */

// Provider dispatch guard

/** Minimal function shape a wrapped dispatch must answer; see guardStreams. */
type AnyFn = (...args: never[]) => unknown;

function asFn(value: unknown): AnyFn | undefined {
  return typeof value === "function" ? (value as AnyFn) : undefined;
}

export interface ProviderCallGuard {
  admit(at?: number): boolean;
  blockedText(at?: number): string;
}

/** Copy one dispatch object, gating its stream/streamSimple calls. */
function guardStreams(streams: object, guard: ProviderCallGuard): object {
  const wrapped: Record<string, unknown> = {
    ...(streams as Record<string, unknown>),
  };
  for (const method of ["stream", "streamSimple"] as const) {
    const original = asFn(wrapped[method]);
    if (!original) continue;
    wrapped[method] = (...args: never[]): unknown => {
      if (!guard.admit()) throw new Error(guard.blockedText());
      return original(...args);
    };
  }
  return wrapped;
}

/** One call-dispatch object (pi-ai's ProviderStreams) with its chat calls gated. */
export function withBreakerStreams<T extends object>(
  streams: T,
  guard: ProviderCallGuard,
): T {
  return guardStreams(streams, guard) as T;
}

/**
 * The same provider with its chat dispatch gated. `api` is either one
 * ProviderStreams object or a map of api id to ProviderStreams (pi-ai's
 * Provider.api union); both shapes are handled, every other field is carried
 * through untouched, and deferred/cancel paths deliberately stay unwrapped
 * (the agent loop never uses them).
 */
export function withBreakerApi<P extends object>(
  provider: P,
  guard: ProviderCallGuard,
): P {
  const api = (provider as { api?: unknown }).api;
  if (!api || typeof api !== "object") return provider;
  const record = api as Record<string, unknown>;
  if (
    typeof record.stream === "function" ||
    typeof record.streamSimple === "function"
  ) {
    return { ...provider, api: guardStreams(record, guard) } as P;
  }
  const wrapped: Record<string, unknown> = {};
  for (const [apiId, streams] of Object.entries(record)) {
    wrapped[apiId] =
      streams && typeof streams === "object"
        ? guardStreams(streams, guard)
        : streams;
  }
  return { ...provider, api: wrapped } as P;
}
