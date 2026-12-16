/**
 * The browser half: turn a URL or a local file into one snapshot per width,
 * plus a screenshot per width.
 *
 * Thin on purpose. It opens a tab, emulates a width, waits for layout to
 * settle, evaluates one collection script, captures a full-page PNG, and
 * repeats. Every decision about what a number means lives in `./audit.ts`,
 * which this module never imports: the adapter produces records, the ruler
 * measures them.
 *
 * The implementation lives in the sibling `adapter/*.ts` modules:
 * `target.ts` owns target resolution and DESIGN.md discovery; `lifecycle.ts`
 * owns the debugging port, the idle-close timer and its module-level state;
 * `capture.ts` owns the collection script, the waits and the per-width
 * capture loop. This file is the entry point re-exporting the module's public
 * surface.
 */

export {
  BROWSER_IDLE_CLOSE_MS,
  scheduleBrowserIdleClose,
} from "./adapter/lifecycle.js";
export { findDesignFile, resolveTarget } from "./adapter/target.js";
export { capturePage, waitForBrowser } from "./adapter/capture.js";
export type {
  CaptureOptions,
  CapturedWidth,
  CaptureResult,
} from "./adapter/capture.js";
