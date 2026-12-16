/**
 * The scraping browser's process lifecycle: the debugging port, the idle
 * close delay, and the close that stops a Chrome nobody owns. The idle timer
 * is the one piece of module-level mutable state in the adapter; it lives
 * here beside the function that resets it.
 */

import { killStaleScrapingChrome } from "../../browser/cdp.js";
import { browserProfileDir } from "../../state-paths.js";

export const PORT = 9222;

/**
 * How long the scraping Chrome is kept after the last capture. A board renders
 * its variants back to back, so one job reuses one browser; a browser left
 * running past the job is a process nobody owns, and the owner finds it hours
 * later. Two minutes is longer than a variant sequence and shorter than the gap
 * between two tasks.
 */
export const BROWSER_IDLE_CLOSE_MS = 120_000;

let idleClose: ReturnType<typeof setTimeout> | null = null;

/** Best effort: the profile may be underivable, and a browser that already
 *  exited is the goal, not an error. */
function closeScrapingChrome(): void {
  const profileDir = browserProfileDir();
  if (profileDir === null) return;
  try {
    killStaleScrapingChrome({ port: PORT, profileDir });
  } catch {
    // The next spawn replaces it anyway.
  }
}

/**
 * Close the scraping Chrome once no capture has run for `ms`. A later capture
 * pushes the close out instead of racing it; the timer is unref'd so it never
 * holds the process open. Exported so a test can drive it with mock timers and
 * a fake close, and so the close can be replaced by one that is observable.
 */
export function scheduleBrowserIdleClose(
  close: () => void = closeScrapingChrome,
  ms: number = BROWSER_IDLE_CLOSE_MS,
): void {
  if (idleClose !== null) clearTimeout(idleClose);
  idleClose = setTimeout(() => {
    idleClose = null;
    close();
  }, ms);
  idleClose.unref?.();
}
