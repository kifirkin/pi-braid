/**
 * Browser Extension - Native CDP browser automation, zero external deps.
 *
 * Tools:
 * - browser_navigate: Navigate to URL
 * - browser_snapshot: Get DOM accessibility snapshot
 * - browser_eval: Execute JavaScript with structured output
 * - browser_screenshot: Capture viewport screenshot
 * - browser_cookies: List cookies for current tab
 * - browser_content: Extract readable page content as markdown
 *
 * Commands:
 * - /browser: one manager. No argument opens it; verbs are connect, start
 *   [--profile], disconnect and tabs.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../logger.js";
import { readToggleVerdict } from "../module-toggle.js";
import {
  evalParams,
  navigateParams,
  screenshotParams,
  snapshotParams,
} from "./params.js";
import { registerAdvancedTools } from "./register-advanced.js";
import { registerBrowserCommand } from "./manager.js";
import { makeBrowserRenderer, type BrowserToolResult } from "./renderer.js";
import { browserScreenshot } from "./screenshot.js";
import { readBrowserSettings } from "./settings.js";
import { clearTabs, closeScrapingChrome, runSessionCleanups } from "./tabs.js";
import { browserEval, browserNavigate, browserSnapshot } from "./tools-page.js";

const log = createLogger("browser");

export type { TabEntry } from "./tabs.js";
export {
  addTab,
  closeTab,
  getActiveTab,
  getAllTabs,
  getTab,
  removeTab,
  setActiveTab,
  switchToTab,
} from "./tabs.js";
export { saveScreenshotToFile } from "./screenshot.js";

// Registration: core (always loaded)

function registerCoreTools(pi: ExtensionAPI): void {
  const r = makeBrowserRenderer;
  pi.registerTool({
    name: "browser_navigate",
    exposure: "deferred",
    label: "Browser Navigate",
    description:
      "Navigate a browser tab to a URL. Auto-starts Chrome if not running.",
    parameters: navigateParams,
    async execute(_id, params) {
      return browserNavigate(params);
    },
    ...r("browser_navigate"),
  });
  pi.registerTool({
    name: "browser_snapshot",
    exposure: "deferred",
    label: "Browser Snapshot",
    description:
      "Get a DOM snapshot of the current page. " +
      "Use interactive=true to show only interactive elements.",
    parameters: snapshotParams,
    async execute(_id, params) {
      return browserSnapshot(params);
    },
    ...r("browser_snapshot", {
      successDetailKey: "nodeCount",
      successUnit: "nodes",
    }),
  });
  pi.registerTool({
    name: "browser_eval",
    exposure: "deferred",
    label: "Browser Eval",
    description:
      "Execute JavaScript in the current browser tab. " +
      "Returns structured key-value output for objects and arrays.",
    parameters: evalParams,
    async execute(_id, params) {
      return browserEval(params);
    },
    ...r("browser_eval"),
  });
  pi.registerTool({
    name: "browser_screenshot",
    exposure: "deferred",
    label: "Browser Screenshot",
    description:
      "Capture a screenshot of the current browser viewport. " +
      "Returns a bounded JPEG (quality 75 by default, long edge <= 1440px, DPR-neutralized) " +
      "saved to disk — the tool result contains only a text summary plus the saved file path " +
      "(details.filePath), never the image data. " +
      "Read the image by passing that path to the describe_image tool (params.image_path). " +
      "Params may override format (jpeg/png) and quality (1-100).",
    parameters: screenshotParams,
    async execute(_id, params): Promise<BrowserToolResult> {
      return browserScreenshot(params);
    },
    ...r("browser_screenshot"),
  });
}

// Extension entry
export default function browserExtension(pi: ExtensionAPI) {
  const toggle = readToggleVerdict(["browser"]);
  if (toggle.disabled) {
    log.info(
      `[browser] disabled via settings (braid.contrib.${toggle.key}: false).`,
    );
    return;
  }

  const settings = readBrowserSettings();

  // session_shutdown cleanup (always runs)
  pi.on("session_shutdown", async () => {
    clearTabs();
    runSessionCleanups();
    closeScrapingChrome();
  });

  // Core: always loaded (4 tools + the manager command)
  registerCoreTools(pi);
  registerBrowserCommand(pi, settings);

  if (settings.advanced) {
    // Advanced: 7 tools; the manager carries their tab rows.
    registerAdvancedTools(pi);
    log.info("Browser extension registered (core + advanced).");
  } else {
    log.info(
      "Browser extension registered (core only). " +
        "Set braid.contrib.browserAdvanced: true to enable 7 advanced tools " +
        "(cookies, content, tabs_*).",
    );
  }
}

// Cleanup on disconnect or shutdown
