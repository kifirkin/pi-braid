/**
 * The /browser manager - one command over the browser intents (connect,
 * start, disconnect, tabs) plus the tab-list opt-in note.
 */

import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { getSelectListTheme } from "@earendil-works/pi-coding-agent";
import { Container, SelectList, type SelectItem } from "@earendil-works/pi-tui";
import { isBrowserAvailable, spawnChrome, waitForChrome } from "./cdp.js";
import type { BrowserSettings } from "./settings.js";
import {
  DEBUG_PORTS,
  clearTabs,
  closeScrapingChrome,
  ensureTab,
  getActiveTab,
  getAllTabs,
  runSessionCleanups,
  switchToTab,
} from "./tabs.js";

// The manager: one command for every browser intent.

/** The sentence the manager shows when the tab list is switched off. */
const TABS_OFF =
  "The tab list is off: set braid.contrib.browserAdvanced to true in " +
  "~/.pi/agent/settings.json and restart.";

const USAGE =
  "Usage: /browser [connect|start [--profile]|disconnect|tabs]\n" +
  "No argument opens the manager (text in RPC mode).";

/** The first debug port Chrome answers on, or null when none does. */
async function reachablePort(): Promise<number | null> {
  for (const port of DEBUG_PORTS) {
    if (await isBrowserAvailable(port)) return port;
  }
  return null;
}

/** Endpoint, connection state and active tab, then the tab-list note when off. */
async function browserFacts(settings: BrowserSettings): Promise<string[]> {
  const open = getAllTabs();
  let state: string;
  if (open.length > 0) {
    state = `connected, ${open.length} tab(s)`;
  } else {
    const port = await reachablePort();
    state =
      port === null
        ? "not connected"
        : `Chrome reachable on :${port}, no tab registered`;
  }
  const active = getActiveTab();
  const endpoint =
    `http://127.0.0.1:${DEBUG_PORTS[0]}` +
    (DEBUG_PORTS.length > 1
      ? ` (or :${DEBUG_PORTS.slice(1).join(", :")})`
      : "");
  const facts = [
    `endpoint  ${endpoint}`,
    `state     ${state}`,
    `active    ${active ? active.url || "(blank tab)" : "(none)"}`,
  ];
  if (!settings.advanced) facts.push(TABS_OFF);
  return facts;
}

/** The four intents, plus one row per open tab when the tab list is enabled. */
function browserRows(settings: BrowserSettings): SelectItem[] {
  const rows: SelectItem[] = [
    {
      value: "connect",
      label: "connect",
      description: "Connect to Chrome, starting it if it is not running",
    },
    {
      value: "start",
      label: "start",
      description: "Spawn Chrome with remote debugging",
    },
    {
      value: "start --profile",
      label: "start --profile",
      description: "Spawn Chrome with your cookies and logins",
    },
    {
      value: "disconnect",
      label: "disconnect",
      description: "Close every tab braid holds and drop the connection",
    },
  ];
  if (settings.advanced) {
    for (const tab of getAllTabs()) {
      rows.push({
        value: `tab:${tab.id}`,
        label: `tab:${tab.title || tab.url || tab.id}`,
        description: `${tab.url}${tab.active ? " (active)" : ""} · ${tab.id}`,
      });
    }
  }
  return rows;
}

async function startBrowser(
  ctx: ExtensionCommandContext,
  useProfile: boolean,
): Promise<void> {
  try {
    const running = await reachablePort();
    if (running !== null) {
      ctx.ui.notify(`Chrome already running on :${running}`, "info");
      return;
    }
    ctx.ui.notify("Starting Chrome…", "info");
    const port = await spawnChrome({ useProfile });
    await waitForChrome(port);
    clearTabs();
    ctx.ui.notify(
      `Chrome started on :${port}` + (useProfile ? " (with your profile)" : ""),
      "info",
    );
  } catch (err) {
    ctx.ui.notify(
      `Start failed: ${(err as Error).message.split("\n")[0]}`,
      "error",
    );
  }
}

async function connectBrowser(ctx: ExtensionCommandContext): Promise<void> {
  try {
    const tab = await ensureTab();
    ctx.ui.notify(`Connected: ${tab.url || "(unknown)"}`, "info");
    if (ctx.hasUI) {
      ctx.ui.setStatus(
        "browser",
        ctx.ui.theme.fg("success", `Browser: ${tab.url || "(unknown)"}`),
      );
    }
  } catch (err) {
    ctx.ui.notify(
      `Connect failed: ${(err as Error).message.split("\n")[0]}`,
      "error",
    );
  }
}

async function disconnectBrowser(ctx: ExtensionCommandContext): Promise<void> {
  clearTabs();
  runSessionCleanups();
  closeScrapingChrome();
  ctx.ui.notify("Browser disconnected", "info");
}

async function listBrowserTabs(
  ctx: ExtensionCommandContext,
  settings: BrowserSettings,
): Promise<void> {
  if (!settings.advanced) {
    ctx.ui.notify(TABS_OFF, "info");
    return;
  }
  try {
    await ensureTab();
    const allTabs = getAllTabs();
    if (allTabs.length === 0) {
      ctx.ui.notify("No tabs open", "info");
      return;
    }
    const lines = allTabs.map(
      (t, i) =>
        `${t.active ? "●" : "○"} [${i + 1}] ${t.title || t.url} (${t.id})`,
    );
    ctx.ui.notify(lines.join("\n"), "info");
  } catch (err) {
    ctx.ui.notify(
      `Tab list failed: ${(err as Error).message.split("\n")[0]}`,
      "error",
    );
  }
}

async function runBrowserAction(
  intent: string,
  ctx: ExtensionCommandContext,
  settings: BrowserSettings,
): Promise<void> {
  switch (intent) {
    case "connect":
      return connectBrowser(ctx);
    case "start":
      return startBrowser(ctx, false);
    case "start --profile":
      return startBrowser(ctx, true);
    case "disconnect":
      return disconnectBrowser(ctx);
    case "tabs":
      return listBrowserTabs(ctx, settings);
  }
  if (intent.startsWith("tab:")) {
    const id = intent.slice("tab:".length);
    const tab = switchToTab(id);
    if (!tab) {
      ctx.ui.notify(`Tab not found: ${id}`, "error");
      return;
    }
    ctx.ui.notify(`Switched to ${tab.url || tab.id}`, "info");
    return;
  }
  ctx.ui.notify(`Unknown browser action "${intent}".\n${USAGE}`, "warning");
}

async function browserManager(
  ctx: ExtensionCommandContext,
  settings: BrowserSettings,
): Promise<void> {
  const facts = await browserFacts(settings);
  if (ctx.mode !== "tui") {
    ctx.ui.notify([...facts, "", USAGE].join("\n"), "info");
    return;
  }

  const rows = browserRows(settings);
  const chosen = await ctx.ui.custom<string | undefined>(
    (tui, theme, _kb, done) => {
      const container = new Container();
      container.addChild(
        new (class {
          render(_width: number) {
            return [
              theme.fg("accent", theme.bold("Browser")),
              ...facts.map((line) => theme.fg("muted", `  ${line}`)),
              "",
            ];
          }
          invalidate() {}
        })(),
      );

      const list = new SelectList(
        rows,
        Math.min(rows.length + 2, 14),
        getSelectListTheme(),
      );
      list.onSelect = (item) => done(item.value);
      list.onCancel = () => done(undefined);
      container.addChild(list);

      return {
        render(width: number) {
          return container.render(width);
        },
        invalidate() {
          container.invalidate();
        },
        handleInput(data: string) {
          list.handleInput(data);
          tui.requestRender();
        },
        handleMouse(event: Parameters<SelectList["handleMouse"]>[0]) {
          const result = list.handleMouse?.(event);
          tui.requestRender();
          return result;
        },
      };
    },
  );

  if (chosen === undefined) return;
  await runBrowserAction(chosen, ctx, settings);
}

async function runBrowser(
  args: string | undefined,
  ctx: ExtensionCommandContext,
  settings: BrowserSettings,
): Promise<void> {
  const argv = (args ?? "").trim().split(/\s+/).filter(Boolean);
  const verb = (argv[0] ?? "").toLowerCase();

  switch (verb) {
    case "":
      return browserManager(ctx, settings);
    case "connect":
      return connectBrowser(ctx);
    case "start":
      return startBrowser(ctx, argv.slice(1).includes("--profile"));
    case "disconnect":
      return disconnectBrowser(ctx);
    case "tabs":
      return listBrowserTabs(ctx, settings);
    default:
      ctx.ui.notify(`Unknown browser action "${verb}".\n${USAGE}`, "warning");
  }
}

export function registerBrowserCommand(
  pi: ExtensionAPI,
  settings: BrowserSettings,
): void {
  pi.registerCommand("browser", {
    description:
      "One browser manager: connect, start Chrome, disconnect, list or switch tabs. " +
      "Usage: /browser [connect|start [--profile]|disconnect|tabs]",
    handler: async (args, ctx) => runBrowser(args, ctx, settings),
  });
}
