/**
 * Pure resolvers for the braid.providers settings blocks: the legacy fallback
 * and lastResort keys, and the ordered route table (`braid.providers.routes`).
 * No I/O, no module state.
 */

// Legacy fallback resolvers (settings reader). The route-order rotation
// engine (below) owns the rotation order — braid.providers.routes alone.
// These resolvers stay exported because the settings reader still returns
// the legacy blocks and names them in its transition diagnostics, but they
// drive no rotate decision.

/** Validated braid.providers.fallback block. */
export interface FallbackConfig {
  provider: string;
  model: string;
}

/**
 * Pure resolver for braid.providers.fallback. Null unless BOTH fields are
 * non-empty strings — any malformed block keeps the feature inert (no warn:
 * the unset/malformed case must stay silent, byte-identical behavior).
 */
export function resolveFallbackConfig(raw: unknown): FallbackConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const provider = (raw as Record<string, unknown>).provider;
  const model = (raw as Record<string, unknown>).model;
  if (typeof provider !== "string" || !provider.trim()) return null;
  if (typeof model !== "string" || !model.trim()) return null;
  return { provider: provider.trim(), model: model.trim() };
}

/**
 * Pure resolver for braid.providers.lastResort: a map of source provider id →
 * last-resort leg provider id. Semantics: when the source provider's gateway
 * ring dies, the leg provider serves the dead turn's model id. Absent/
 * non-object/array → empty map; entries with non-string or empty keys/values
 * are skipped (inert, no warn). Keys/values are trimmed (same convention as
 * resolveFallbackConfig); an entry for a provider this build never sees die is
 * legal and inert (future producers).
 */
export function resolveLastResortMap(raw: unknown): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return map;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "string") continue;
    const source = key.trim();
    const leg = value.trim();
    if (!source || !leg) continue;
    map.set(source, leg);
  }
  return map;
}

/**
 * A route's optional non-billable status capability. The URL and auth header
 * are route config (owner-owned); how the response is READ is the probe
 * layer's business (see probe.ts).
 */
export interface RouteProbe {
  /** Status endpoint URL. */
  url: string;
  /** Header carrying `Bearer <key>`; absent ⇒ the bearer default. */
  authHeader?: string;
  /**
   * Floor (USD) a reported spendable balance is measured against; absent ⇒
   * the probe layer's default. Validated here, applied by the probe runner.
   */
  balanceFloorUsd?: number;
}

/** One entry of the ordered braid.providers.routes array (the route table). */
export interface RouteConfig {
  /** Registered provider id (resolvable through pi's model registry). */
  provider: string;
  /** Env prefix of this route's credential namespace, handed to the key ring. */
  keys: string;
  /**
   * Optional dead-model-id → this provider's id map. Absent ⇒ the route serves
   * only ids it shares natively with the other routes.
   */
  models?: Record<string, string>;
  /**
   * Optional extra model ids attributed to this route. The attribution surface
   * is this list PLUS the ids the `models` map resolves to, so a turn served
   * after a redirect is attributed to the route that answered it.
   */
  modelIds?: string[];
  /**
   * Whether this route's requests take the Venice gateway payload tweak
   * (`venice_parameters` + system message first). Absent ⇒ the composition
   * root's default for the route's registration path, which is off for a
   * configured route and on for the default pair.
   */
  venicePayload?: boolean;
  /**
   * Optional ceiling on the output tokens this route's endpoint accepts.
   * Applied to every model entry this package builds for the route, so a
   * model entry never advertises an output budget the endpoint refuses: the
   * catalogue states what the vendor allows, the endpoint enforces what it
   * takes, and the route is the only place that knows the endpoint. Absent ⇒
   * each model keeps its catalogue value.
   */
  maxOutputTokens?: number;
  /** Absent ⇒ no probe is ever run for this route. */
  probe?: RouteProbe;
  /**
   * Optional endpoint base URL override for routes this package builds itself
   * (`agent-zero`, `venice-direct`, `venice`, `commandcode`). Absent ⇒ the
   * route's own env override, then its built-in public default. Must be an
   * `http://` or `https://` URL; invalid entries are skipped with a named
   * diagnostic.
   */
  baseUrl?: string;
}

export interface RoutesConfig {
  /** Valid entries, in array order (order is the rotation order). */
  routes: RouteConfig[];
  /** Named, non-silent diagnostics for skipped entries (index + field). */
  diagnostics: string[];
}

/**
 * Pure resolver for braid.providers.routes. Entries are validated in order:
 * `provider` and `keys` must be non-empty strings, `provider` must be unique
 * within the array, `models` (when present) must map non-empty model ids to
 * non-empty strings, `modelIds` (when present) must be an array of non-empty
 * strings, `venicePayload` (when present) must be a boolean, `maxOutputTokens`
 * (when present) must be a positive integer, `baseUrl` (when present) must be
 * an http(s) URL string, and `probe` (when present) must carry a non-empty
 * `url` and, if given, a non-empty `authHeader`.
 * A route whose ceiling is rejected is skipped whole rather than registered
 * without it: a route that silently lost its ceiling fails every request the
 * ceiling existed to make succeed. Any invalid entry is SKIPPED with a
 * named diagnostic that carries its index and field — never dropped silently.
 * An `undefined` raw
 * value means "routes not configured" (empty, no diagnostic); any other
 * non-array value is a malformed whole-config and yields empty routes plus one
 * diagnostic. Never throws, no side effects, no module state.
 */
export function resolveRoutesConfig(raw: unknown): RoutesConfig {
  const routes: RouteConfig[] = [];
  const diagnostics: string[] = [];
  if (raw === undefined) return { routes, diagnostics };
  if (!Array.isArray(raw)) {
    diagnostics.push("routes: must be an array of route entries");
    return { routes, diagnostics };
  }
  const seen = new Set<string>();
  raw.forEach((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      diagnostics.push(`routes[${index}]: must be an object`);
      return;
    }
    const rec = entry as Record<string, unknown>;
    const providerRaw = rec.provider;
    if (typeof providerRaw !== "string" || !providerRaw.trim()) {
      diagnostics.push(`routes[${index}].provider: must be a non-empty string`);
      return;
    }
    const provider = providerRaw.trim();
    if (seen.has(provider)) {
      diagnostics.push(`routes[${index}].provider: duplicate of "${provider}"`);
      return;
    }
    const keysRaw = rec.keys;
    if (typeof keysRaw !== "string" || !keysRaw.trim()) {
      diagnostics.push(`routes[${index}].keys: must be a non-empty string`);
      return;
    }
    const keys = keysRaw.trim();
    let models: Record<string, string> | undefined;
    if (rec.models !== undefined) {
      const rawModels = rec.models;
      if (
        !rawModels ||
        typeof rawModels !== "object" ||
        Array.isArray(rawModels)
      ) {
        diagnostics.push(
          `routes[${index}].models: must be an object of model-id to provider-model-id strings`,
        );
        return;
      }
      models = {};
      let invalid = false;
      for (const [key, value] of Object.entries(
        rawModels as Record<string, unknown>,
      )) {
        if (!key.trim() || typeof value !== "string" || !value.trim()) {
          diagnostics.push(
            `routes[${index}].models["${key}"]: must map a non-empty model id to a non-empty string`,
          );
          invalid = true;
        } else {
          models[key.trim()] = value.trim();
        }
      }
      if (invalid) return;
    }
    let modelIds: string[] | undefined;
    if (rec.modelIds !== undefined) {
      if (!Array.isArray(rec.modelIds)) {
        diagnostics.push(
          `routes[${index}].modelIds: must be an array of non-empty model ids`,
        );
        return;
      }
      const ids: string[] = [];
      let invalid = false;
      rec.modelIds.forEach((id, idIndex) => {
        if (typeof id !== "string" || !id.trim()) {
          diagnostics.push(
            `routes[${index}].modelIds[${idIndex}]: must be a non-empty string`,
          );
          invalid = true;
        } else {
          ids.push(id.trim());
        }
      });
      if (invalid) return;
      modelIds = ids;
    }
    let venicePayload: boolean | undefined;
    if (rec.venicePayload !== undefined) {
      if (typeof rec.venicePayload !== "boolean") {
        diagnostics.push(`routes[${index}].venicePayload: must be a boolean`);
        return;
      }
      venicePayload = rec.venicePayload;
    }
    let maxOutputTokens: number | undefined;
    if (rec.maxOutputTokens !== undefined) {
      const rawCeiling = rec.maxOutputTokens;
      if (
        typeof rawCeiling !== "number" ||
        !Number.isInteger(rawCeiling) ||
        rawCeiling <= 0
      ) {
        diagnostics.push(
          `routes[${index}].maxOutputTokens: must be a positive integer`,
        );
        return;
      }
      maxOutputTokens = rawCeiling;
    }
    let probe: RouteProbe | undefined;
    if (rec.probe !== undefined) {
      const rawProbe = rec.probe;
      if (
        !rawProbe ||
        typeof rawProbe !== "object" ||
        Array.isArray(rawProbe)
      ) {
        diagnostics.push(
          `routes[${index}].probe: must be an object carrying a non-empty url`,
        );
        return;
      }
      const probeRecord = rawProbe as Record<string, unknown>;
      if (typeof probeRecord.url !== "string" || !probeRecord.url.trim()) {
        diagnostics.push(
          `routes[${index}].probe.url: must be a non-empty string`,
        );
        return;
      }
      if (
        probeRecord.authHeader !== undefined &&
        (typeof probeRecord.authHeader !== "string" ||
          !probeRecord.authHeader.trim())
      ) {
        diagnostics.push(
          `routes[${index}].probe.authHeader: must be a non-empty string`,
        );
        return;
      }
      if (
        probeRecord.balanceFloorUsd !== undefined &&
        (typeof probeRecord.balanceFloorUsd !== "number" ||
          !Number.isFinite(probeRecord.balanceFloorUsd) ||
          probeRecord.balanceFloorUsd < 0)
      ) {
        diagnostics.push(
          `routes[${index}].probe.balanceFloorUsd: must be a non-negative finite number`,
        );
        return;
      }
      // Field order is load-bearing: an entry without the optional fields must
      // resolve to exactly the same object shape every time, so each is
      // added only when present.
      const routeProbe: RouteProbe = { url: probeRecord.url.trim() };
      if (probeRecord.authHeader !== undefined) {
        routeProbe.authHeader = (probeRecord.authHeader as string).trim();
      }
      if (probeRecord.balanceFloorUsd !== undefined) {
        routeProbe.balanceFloorUsd = probeRecord.balanceFloorUsd as number;
      }
      probe = routeProbe;
    }
    let baseUrl: string | undefined;
    if (rec.baseUrl !== undefined) {
      if (typeof rec.baseUrl !== "string" || !rec.baseUrl.trim()) {
        diagnostics.push(
          `routes[${index}].baseUrl: must be an http(s) URL string`,
        );
        return;
      }
      const candidate = rec.baseUrl.trim();
      let parsed: URL;
      try {
        parsed = new URL(candidate);
      } catch {
        diagnostics.push(
          `routes[${index}].baseUrl: must be an http:// or https:// URL`,
        );
        return;
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        diagnostics.push(
          `routes[${index}].baseUrl: must be an http:// or https:// URL`,
        );
        return;
      }
      baseUrl = candidate;
    }
    seen.add(provider);
    // Field order is load-bearing: an entry without the optional fields must
    // resolve to exactly the same object shape every time.
    const route: RouteConfig = { provider, keys };
    if (models) route.models = models;
    if (modelIds) route.modelIds = modelIds;
    if (venicePayload !== undefined) route.venicePayload = venicePayload;
    if (maxOutputTokens !== undefined) route.maxOutputTokens = maxOutputTokens;
    if (probe) route.probe = probe;
    if (baseUrl !== undefined) route.baseUrl = baseUrl;
    routes.push(route);
  });
  return { routes, diagnostics };
}
