/**
 * Shared module-level state for the polyfill extension.
 *
 * completionCtx is the last context a run or a command handed the extension.
 * Argument completion receives only the typed prefix - no ctx - so the model
 * list it offers comes from here. Captured on session start and before each
 * run, the points where the registry is bound.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

let completionCtx: ExtensionContext | undefined;

/** Capture the context argument completion reads the model registry from. */
export function setCompletionCtx(ctx: ExtensionContext | undefined): void {
  completionCtx = ctx;
}

/** The last captured context, if any. */
export function getCompletionCtx(): ExtensionContext | undefined {
  return completionCtx;
}
