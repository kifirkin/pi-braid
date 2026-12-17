/**
 * Advanced browser tool registration - the seven opt-in tools (cookies,
 * content, tabs_*) registered when braid.contrib.browserAdvanced is on.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isBrowserAvailable, spawnChrome, waitForChrome } from "./cdp.js";
import {
  contentParams,
  cookiesParams,
  tabsCloseParams,
  tabsCreateParams,
  tabsListParams,
  tabsSwitchParams,
  tabsWaitParams,
} from "./params.js";
import { makeBrowserRenderer, type BrowserToolResult } from "./renderer.js";
import {
  DEBUG_PORTS,
  closeTab,
  getActiveTab,
  getAllTabs,
  getTab,
  openNewTab,
  setActiveTab,
  switchToTab,
} from "./tabs.js";
import { resolveTabsWaitTimeoutMs } from "./tool-inputs.js";
import { browserContent, browserCookies } from "./tools-read.js";

// Registration: advanced (opt-in via braid.contrib.browserAdvanced)

export function registerAdvancedTools(pi: ExtensionAPI): void {
  const r = makeBrowserRenderer;
  pi.registerTool({
    name: "browser_cookies",
    exposure: "deferred",
    label: "Browser Cookies",
    description: "List all cookies for the current browser page.",
    parameters: cookiesParams,
    async execute(_id, params): Promise<BrowserToolResult> {
      return browserCookies(params);
    },
    ...r("browser_cookies", {
      successDetailKey: "count",
      successUnit: "cookies",
    }),
  });
  pi.registerTool({
    name: "browser_content",
    exposure: "deferred",
    label: "Browser Content",
    description:
      "Extract readable text from a live web page (current tab or given URL) as markdown. " +
      "For local files, use document_parse instead.",
    parameters: contentParams,
    async execute(_id, params): Promise<BrowserToolResult> {
      return browserContent(params);
    },
    ...r("browser_content"),
  });

  // Tab management
  pi.registerTool({
    name: "browser_tabs_list",
    exposure: "deferred",
    label: "Browser Tabs List",
    description:
      "List all open browser tabs with their IDs, URLs, and active status.",
    parameters: tabsListParams,
    async execute(_id, _params) {
      const allTabs = getAllTabs();
      if (allTabs.length === 0) {
        return {
          content: [{ type: "text", text: "(no tabs open)" }],
          details: { count: 0, tabs: [] },
        };
      }
      const lines = allTabs.map((t, i) => {
        const status = t.active ? " [active]" : "";
        const title = t.title ? ` — ${t.title}` : "";
        return `[${i + 1}] ${t.id}${status}\n    URL: ${t.url}${title}`;
      });
      return {
        content: [{ type: "text", text: lines.join("\n\n") }],
        details: {
          count: allTabs.length,
          tabs: allTabs.map((t) => ({
            id: t.id,
            url: t.url,
            title: t.title,
            active: t.active,
          })),
        },
      };
    },
    ...r("browser_tabs_list", {
      successDetailKey: "count",
      successUnit: "tab(s)",
    }),
  });
  pi.registerTool({
    name: "browser_tabs_switch",
    exposure: "deferred",
    label: "Browser Tabs Switch",
    description:
      "Switch browser focus to a specific tab by ID. Subsequent tools operate on the switched tab.",
    parameters: tabsSwitchParams,
    async execute(_id, params): Promise<BrowserToolResult> {
      const tab = getTab(params.tab_id);
      if (!tab) {
        return {
          content: [{ type: "text", text: `Tab not found: ${params.tab_id}` }],
          isError: true,
          details: {},
        };
      }
      switchToTab(params.tab_id);
      return {
        content: [
          {
            type: "text",
            text: `Switched to tab ${params.tab_id}: ${tab.url}`,
          },
        ],
        details: { tabId: tab.id, url: tab.url },
      };
    },
    ...r("browser_tabs_switch"),
  });
  pi.registerTool({
    name: "browser_tabs_close",
    exposure: "deferred",
    label: "Browser Tabs Close",
    description:
      "Close a browser tab by ID. If closing the active tab, switches to the most recent remaining tab.",
    parameters: tabsCloseParams,
    async execute(_id, params): Promise<BrowserToolResult> {
      const tab = await closeTab(params.tab_id);
      if (!tab) {
        return {
          content: [{ type: "text", text: `Tab not found: ${params.tab_id}` }],
          isError: true,
          details: {},
        };
      }
      const active = getActiveTab();
      return {
        content: [
          {
            type: "text",
            text: `Closed tab ${params.tab_id}${active ? `, switched to ${active.id}` : ""}`,
          },
        ],
        details: { closedTabId: params.tab_id, activeTabId: active?.id },
      };
    },
    ...r("browser_tabs_close"),
  });
  pi.registerTool({
    name: "browser_tabs_create",
    exposure: "deferred",
    label: "Browser Tabs Create",
    description:
      "Open a URL in a new browser tab. Optionally switches to it (default: true).",
    parameters: tabsCreateParams,
    async execute(_id, params) {
      let port: number | null = null;
      for (const p of DEBUG_PORTS) {
        if (await isBrowserAvailable(p)) {
          port = p;
          break;
        }
      }
      if (!port) {
        port = await spawnChrome({});
        await waitForChrome(port);
      }
      const entry = await openNewTab(port, params.url);
      if (params.switch_to !== false) {
        setActiveTab(entry.id);
      } else {
        entry.active = false;
      }
      return {
        content: [
          { type: "text", text: `Opened: ${params.url}\nTab ID: ${entry.id}` },
        ],
        details: { tabId: entry.id, url: entry.url, active: entry.active },
      };
    },
    ...r("browser_tabs_create"),
  });
  pi.registerTool({
    name: "browser_tabs_wait",
    exposure: "deferred",
    label: "Browser Tabs Wait",
    description:
      "Wait for a browser tab to finish loading or match a URL pattern.",
    parameters: tabsWaitParams,
    async execute(_id, params): Promise<BrowserToolResult> {
      const tab = getTab(params.tab_id);
      if (!tab) {
        return {
          content: [{ type: "text", text: `Tab not found: ${params.tab_id}` }],
          isError: true,
          details: {},
        };
      }
      const timeoutMs = resolveTabsWaitTimeoutMs(params.timeout);
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (params.url_pattern && tab.url.includes(params.url_pattern)) {
          return {
            content: [
              {
                type: "text",
                text: `Tab ${params.tab_id} reached: ${tab.url}`,
              },
            ],
            details: { tabId: tab.id, url: tab.url },
          };
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      return {
        content: [
          {
            type: "text",
            text: `Timeout waiting for tab ${params.tab_id} (${params.url_pattern ? `pattern: ${params.url_pattern}` : "load"})`,
          },
        ],
        details: { tabId: tab.id, url: tab.url, timedOut: true },
      };
    },
    ...r("browser_tabs_wait"),
  });
}
