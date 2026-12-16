/**
 * Native CDP (Chrome DevTools Protocol) client - no external deps.
 * Uses Node.js built-in WebSocket to connect to Chrome at localhost:9222.
 *
 * The implementation lives in two sibling modules: `cdp-client.ts` owns the
 * WebSocket client and reachability check; `cdp-chrome.ts` owns the scraping
 * Chrome lifecycle (process selection, stale-chrome reset, spawn, wait).
 * This file is the entry point re-exporting the public surface.
 */

export { CdpClient, isBrowserAvailable } from "./cdp-client.js";
export type { KillSelectionOptions } from "./cdp-chrome.js";
export {
  killStaleScrapingChrome,
  prepareScrapingProfile,
  selectKillablePids,
  spawnChrome,
  waitForChrome,
} from "./cdp-chrome.js";
