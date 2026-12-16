/**
 * Model-id → context-window index for the pre-send payload guard: the catalog
 * entries' normalized keys, the ambiguity rule, and the exact-then-normalized
 * lookup the guard resolves a request's window through.
 */

/** One catalog model's id/window pair, as the catalog declares them. */
export interface CatalogWindowEntry {
  id?: unknown;
  contextWindow?: unknown;
}

/** The guard's window lookup over one catalog. */
export interface ContextWindowIndex {
  resolve(modelId: string): number | undefined;
}

/**
 * Normalized form of a model id: lowercase, dots → dashes.
 *
 * A route may spell a catalog id with dots (`deepseek-v4.1-flash`) while the
 * catalog spells it with dashes (`deepseek-v4-1-flash`); it is the same model
 * with the same window, so the join has to survive the spelling.
 */
export function normalizeModelId(modelId: string): string {
  return modelId.toLowerCase().replace(/\./g, "-");
}

/**
 * Build the model-id → context-window index from one catalog: the exact id
 * (unchanged), plus a normalized key for every catalog id. A dot-form request
 * id resolves into the normalized key of the dash-form catalog id it names.
 *
 * Ambiguity rule: when two catalog models share a normalized key but declare
 * different windows, neither is added to the normalized index. Resolving a
 * collision by picking one would shrink requests for a large-window model
 * against a small window's budget — worse than not shrinking. Exact ids keep
 * resolving, including the two that collided, so a precise spelling is never
 * lost. Lookup order is exact, then normalized; an id neither index knows
 * stays `undefined` and the caller's guard no-ops.
 */
export function buildContextWindowIndex(
  models: readonly CatalogWindowEntry[],
): ContextWindowIndex {
  const exact = new Map<string, number>();
  for (const model of models) {
    const id = model?.id;
    const window = model?.contextWindow;
    if (typeof id !== "string" || id === "") continue;
    if (typeof window !== "number" || !Number.isFinite(window) || window <= 0)
      continue;
    exact.set(id, window);
  }
  const normalized = new Map<string, number>();
  const ambiguous = new Set<string>();
  for (const [id, window] of exact) {
    const key = normalizeModelId(id);
    // Another catalog id is spelled exactly like this key (a dash id, when the
    // id itself is already normalized): the two windows would answer the same
    // lookup. `owner` is this id's own window when the id is its own key.
    const owner = exact.get(key);
    if (owner !== undefined && owner !== window) {
      ambiguous.add(key);
      continue;
    }
    const prior = normalized.get(key);
    if (prior !== undefined && prior !== window) {
      ambiguous.add(key);
      continue;
    }
    // Every id gets a normalized entry, including one already in normalized
    // form: that identity entry is what a dot-form request id resolves into.
    normalized.set(key, window);
  }
  for (const key of ambiguous) normalized.delete(key);
  return {
    resolve(modelId: string): number | undefined {
      return exact.get(modelId) ?? normalized.get(normalizeModelId(modelId));
    },
  };
}
