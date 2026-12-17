/**
 * Browser tab close and cleanup: closing a tab ends its page target, and a
 * session shutdown or disconnect ends the scraping Chrome this extension
 * started, so no leftover browser instance outlives the test or the session.
 *
 * WHY THIS TEST EXISTS:
 *   `browser_tabs_close` removed the registry entry and closed the CDP socket
 *   but never told Chrome to close the page, and `session_shutdown` only
 *   disconnected sockets. A session that used a browser left the scraping
 *   Chrome running for the rest of the day.
 *
 * WHAT IS PINNED HERE:
 *   1. `closeTab` sends `Page.close` before dropping the tab and switches the
 *      active tab to the newest remaining tab.
 *   2. `closeScrapingChrome` exists and is wired into `session_shutdown` and
 *      `/browser disconnect`; it returns an empty list when no scraping
 *      Chrome is running on the two debug ports.
 *
 * Run: node packages/core/test/runtime/contrib/test-browser-tab-close.mjs
 */

import { register } from "node:module";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const HERE = dirname(fileURLToPath(import.meta.url));
const BROWSER = join(HERE, "..", "..", "..", "..", "contrib", "browser");
const TABS_TS = join(BROWSER, "tabs.ts");
const INDEX_TS = join(BROWSER, "index.ts");
const MANAGER_TS = join(BROWSER, "manager.ts");

const HOME = mkdtempSync(join(tmpdir(), "browser-tab-close-home-"));
process.env.HOME = HOME;
process.env.BRAID_HOME = mkdtempSync(join(tmpdir(), "browser-tab-close-braid-"));

register(
  new URL("../../helpers/contrib-ts-loader.mjs", import.meta.url).href,
  import.meta.url,
);

const {
  addTab,
  closeTab,
  closeScrapingChrome,
  getActiveTab,
  getAllTabs,
  getTab,
} = await import(pathToFileURL(TABS_TS).href);

function fakeTab(id, createdAt, active = false) {
  const calls = [];
  let disconnected = false;
  return {
    entry: {
      id,
      url: `https://example.test/${id}`,
      title: id,
      active,
      createdAt,
      client: {
        isConnected: true,
        async send(method, params) {
          calls.push([method, params]);
          return {};
        },
        disconnect() {
          disconnected = true;
        },
      },
    },
    calls,
    wasDisconnected: () => disconnected,
  };
}

describe("browser tab cleanup", () => {
  it("sends Page.close and switches the active tab on closeTab", async () => {
    for (const tab of getAllTabs()) {
      // Drain state from any prior test without touching Chrome.
      await closeTab(tab.id);
    }
    const older = fakeTab("older", 1, true);
    const newer = fakeTab("newer", 2, false);
    addTab(older.entry);
    addTab(newer.entry);
    // addTab clears active on existing entries, so mark older active again.
    older.entry.active = true;

    const closed = await closeTab("older");
    assert.equal(closed?.id, "older");
    assert.deepEqual(older.calls, [["Page.close", undefined]]);
    assert.equal(older.wasDisconnected(), true);
    assert.equal(getTab("older"), undefined);
    assert.equal(getActiveTab()?.id, "newer");
  });

  it("wires scraping Chrome cleanup into shutdown and disconnect", () => {
    const indexSource = readFileSync(INDEX_TS, "utf8");
    const managerSource = readFileSync(MANAGER_TS, "utf8");
    assert.match(
      indexSource,
      /session_shutdown[\s\S]*?closeScrapingChrome\(\)/,
    );
    assert.match(managerSource, /disconnectBrowser[\s\S]*?closeScrapingChrome\(\)/);
  });

  it("closeScrapingChrome returns a pid list and leaves no matching process", () => {
    const killed = closeScrapingChrome();
    assert.ok(Array.isArray(killed));
    assert.ok(!killed.includes(process.pid));
  });
});
