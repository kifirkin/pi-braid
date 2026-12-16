/**
 * Shared REPL runtime: the session state every part reads and mutates, the
 * ESM require bridge the handler and `ctx.subCall` both hand to evaluated
 * code, and the dynamic-function type they both cast `new Function` to.
 *
 * State lives in this module alone: `index.ts` (the handler) and
 * `rlm-context.ts` (`ctx.subCall`) import the same `replState` object and
 * `resetReplState`, so a reset or a `lastResult` write on one side is what the
 * other side reads. `_require` resolves from this file's directory, beside
 * `index.ts`, so module lookup is unchanged.
 */

import { createRequire } from "node:module";

/** The dynamic-function shape `new Function` produces in this module. */
export type ReplCallable = (...args: unknown[]) => unknown;

// Create require function for use inside Function() constructor in ESM context
export const _require = createRequire(import.meta.url);

// Shared state across all REPL calls in this session
export const replState = {
  context: {} as Record<string, unknown>,
  executionCount: 0,
  lastResult: undefined as unknown,
  rlmContext: undefined as unknown,
  rlmHistory: [] as Array<{ code: string; result: unknown }>,
  rlmDepth: 0,
  rlmMaxCalls: 10,
};

export function resetReplState(): void {
  replState.context = {};
  replState.executionCount = 0;
  replState.lastResult = undefined;
  replState.rlmContext = undefined;
  replState.rlmHistory = [];
  replState.rlmDepth = 0;
  replState.rlmMaxCalls = 10;
}
