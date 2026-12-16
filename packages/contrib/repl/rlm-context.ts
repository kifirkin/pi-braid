/**
 * RLM context helper (`ctx`): the collection view over loaded data with
 * chunk/search/filter/map/reduce accessors and the recursive `subCall` that
 * re-enters the REPL at the next depth under the same call budget.
 */

import { _require, replState, type ReplCallable } from "./shared.js";

export function createRlmContext(
  data: unknown,
  depth: number,
  maxCalls: number,
) {
  const items: unknown[] = Array.isArray(data) ? data : [];
  return {
    data,
    get length(): number {
      return items.length || (data !== null && data !== undefined ? 1 : 0);
    },
    get isEmpty(): boolean {
      return this.length === 0;
    },
    get items(): unknown[] {
      return items.length > 0 ? items : [data];
    },
    get(n: number): unknown {
      return this.items[n] ?? null;
    },
    first(n = 1): unknown[] {
      return this.items.slice(0, n);
    },
    last(n = 1): unknown[] {
      return this.items.slice(-n);
    },
    chunk(size: number): unknown[][] {
      const chunks: unknown[][] = [];
      for (let i = 0; i < this.items.length; i += size)
        chunks.push(this.items.slice(i, i + size));
      return chunks;
    },
    search(query: string) {
      const queryLower = query.toLowerCase();
      const results: Array<{ item: unknown; score: number; matched: string }> =
        [];
      const searchIn = (item: unknown): void => {
        if (item === null || item === undefined) return;
        if (typeof item === "string") {
          const idx = item.toLowerCase().indexOf(queryLower);
          if (idx >= 0)
            results.push({
              item,
              score: queryLower.length / item.length,
              matched: item.slice(
                Math.max(0, idx - 20),
                idx + queryLower.length + 20,
              ),
            });
        } else if (typeof item === "object")
          Object.values(item as Record<string, unknown>).forEach(searchIn);
      };
      searchIn(data);
      return results.sort((a, b) => b.score - a.score);
    },
    filter(predicate: string | ((item: unknown) => boolean)): unknown[] {
      if (typeof predicate === "function")
        return this.items.filter(predicate as (item: unknown) => boolean);
      try {
        const fn = new Function("item", `return ${predicate}`) as (
          item: unknown,
        ) => boolean;
        return this.items.filter(fn);
      } catch {
        return this.items;
      }
    },
    map(transform: string | ((item: unknown) => unknown)): unknown[] {
      if (typeof transform === "function")
        return this.items.map(transform as (item: unknown) => unknown);
      try {
        const fn = new Function("item", `return ${transform}`) as (
          item: unknown,
        ) => unknown;
        return this.items.map(fn);
      } catch {
        return this.items;
      }
    },
    reduce(
      reducer: string | ((acc: unknown, item: unknown) => unknown),
      initial?: unknown,
    ): unknown {
      if (typeof reducer === "function")
        return initial !== undefined
          ? this.items.reduce(
              reducer as (acc: unknown, item: unknown) => unknown,
              initial,
            )
          : this.items.reduce(
              reducer as (acc: unknown, item: unknown) => unknown,
            );
      try {
        const fn = new Function("acc", "item", `return ${reducer}`) as (
          acc: unknown,
          item: unknown,
        ) => unknown;
        return initial !== undefined
          ? this.items.reduce(fn, initial)
          : this.items.reduce(fn);
      } catch {
        return initial;
      }
    },
    access(path: string): unknown {
      try {
        let current: unknown = data;
        for (const part of path.split(".")) {
          if (current === null || current === undefined) return undefined;
          current = (current as Record<string, unknown>)[part];
        }
        return current;
      } catch {
        return undefined;
      }
    },
    summary() {
      if (Array.isArray(data))
        return { type: "array", length: data.length, sample: data[0] };
      if (data !== null && typeof data === "object")
        return {
          type: "object",
          length: Object.keys(data as Record<string, unknown>).length,
          keys: Object.keys(data as Record<string, unknown>),
        };
      return { type: typeof data, length: 1 };
    },
    depth,
    maxCalls,
    history: replState.rlmHistory,
    subCall(code: string): unknown {
      if (replState.rlmDepth >= maxCalls)
        throw new Error(`Max recursion depth (${maxCalls}) exceeded`);
      replState.rlmDepth++;
      try {
        const subCtx = createRlmContext(
          replState.lastResult,
          replState.rlmDepth,
          maxCalls,
        );
        let fn: ReplCallable;
        try {
          fn = new Function("ctx", "require", code) as unknown as ReplCallable;
        } catch (err: unknown) {
          if (err instanceof SyntaxError && /import|export/.test(err.message)) {
            throw new Error(
              "subCall does not support `import` or `export` statements. " +
                "Use require() or access data via ctx.",
              { cause: err },
            );
          }
          throw new Error(
            `Failed to parse subCall code: ${(err as Error).message}`,
            { cause: err },
          );
        }
        return fn(subCtx, _require);
      } finally {
        replState.rlmDepth--;
      }
    },
  };
}
