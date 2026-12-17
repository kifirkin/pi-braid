/**
 * Browser tab registry - the single owner of the live tab map, the session
 * cleanup hooks and the connection lock, plus the accessors every other
 * module uses to reach them and the ensureTab/openNewTab connection lifecycle.
 */

import {
  CdpClient,
  isBrowserAvailable,
  killStaleScrapingChrome,
  spawnChrome,
  waitForChrome,
} from "./cdp.js";
import { browserProfileDir } from "../state-paths.js";

export const DEBUG_PORTS = [9222, 9225];

// Tab Registry
/** Single tab entry in the browser session */
export interface TabEntry {
  id: string;
  url: string;
  title: string;
  client: CdpClient;
  active: boolean;
  createdAt: number;
}

const tabs = new Map<string, TabEntry>();
const sessionCleanups: (() => void)[] = [];
let connectLock: Promise<TabEntry> | null = null; // prevents concurrent connections

/** Get the currently active tab, or undefined if none */
export function getActiveTab(): TabEntry | undefined {
  for (const tab of tabs.values()) {
    if (tab.active) return tab;
  }
  return undefined;
}

/** Get a tab by ID, or undefined */
export function getTab(id: string): TabEntry | undefined {
  return tabs.get(id);
}

/** Set a tab as active, unset all others */
export function setActiveTab(id: string): void {
  for (const tab of tabs.values()) {
    tab.active = tab.id === id;
  }
}

/** Add a new tab to the registry */
export function addTab(entry: TabEntry): void {
  // Unset active on all existing tabs before adding new one
  for (const tab of tabs.values()) tab.active = false;
  tabs.set(entry.id, entry);
}

/** Remove a tab from the registry */
export function removeTab(id: string): TabEntry | undefined {
  const tab = tabs.get(id);
  if (tab) {
    try {
      tab.client.disconnect();
    } catch {
      // Best-effort cleanup — socket may already be closed.
    }
    tabs.delete(id);
    return tab;
  }
  return undefined;
}

/** Get all tabs as an array */
export function getAllTabs(): TabEntry[] {
  return Array.from(tabs.values());
}

/** Switch to a different tab, activating it */
export function switchToTab(id: string): TabEntry | undefined {
  const tab = tabs.get(id);
  if (!tab) return undefined;
  setActiveTab(id);
  return tab;
}

/** Close a browser tab on the page and in the registry. */
export async function closeTab(id: string): Promise<TabEntry | undefined> {
  const target = getTab(id);
  if (!target) return undefined;
  try {
    await target.client.send("Page.close");
  } catch {
    // The tab may already be closed; registry cleanup still runs.
  }
  const tab = removeTab(id);
  if (!tab) return undefined;

  // If we closed the active tab, activate the most recent remaining tab
  if (tab.active && tabs.size > 0) {
    const remaining = Array.from(tabs.values()).sort(
      (a, b) => b.createdAt - a.createdAt,
    );
    if (remaining.length > 0) setActiveTab(remaining[0].id);
  }
  return tab;
}

/** Close the scraping Chrome this extension started, if it is still running. */
export function closeScrapingChrome(): number[] {
  const profileDir = browserProfileDir();
  if (profileDir === null) return [];
  const killed = new Set<number>();
  for (const port of DEBUG_PORTS) {
    for (const pid of killStaleScrapingChrome({ port, profileDir })) {
      killed.add(pid);
    }
  }
  return [...killed];
}

/** Open a URL in a new tab, connecting the CDP client */
export async function openNewTab(port: number, url: string): Promise<TabEntry> {
  const resp = await fetch(
    `http://localhost:${port}/json/new?url=` + encodeURIComponent(url),
    { method: "PUT" },
  );
  const data = (await resp.json()) as {
    id: string;
    url: string;
    title?: string;
    webSocketDebuggerUrl: string;
  };

  const client = new CdpClient();
  client.setTargetId(data.id);
  await client.connect(data.webSocketDebuggerUrl);
  await client.enableDomains();

  const entry: TabEntry = {
    id: data.id,
    url: data.url,
    title: data.title ?? url,
    client,
    active: true,
    createdAt: Date.now(),
  };

  addTab(entry);
  return entry;
}

/** Ensure we have at least one tab, auto-starting Chrome if needed */
export async function ensureTab(
  opts: { autoStart?: boolean; useProfile?: boolean } = {},
): Promise<TabEntry> {
  // Fast path: already have an active tab
  const active = getActiveTab();
  if (active && active.client.isConnected) return active;

  if (connectLock) return connectLock;

  // Acquire connection lock — prevents concurrent ensureTab calls. The
  // definite-assignment assertion is safe: a Promise executor runs
  // synchronously, so `resolveLock` is bound before this line returns.
  let resolveLock!: (entry: TabEntry) => void;
  connectLock = new Promise<TabEntry>((r) => {
    resolveLock = r;
  });

  try {
    // Reuse a running instance before spawning a new one.
    let port: number | null = null;
    for (const p of DEBUG_PORTS) {
      if (await isBrowserAvailable(p)) {
        port = p;
        break;
      }
    }

    // Auto-start if no Chrome
    if (port === null) {
      if (opts.autoStart !== false) {
        port = await spawnChrome({ useProfile: opts.useProfile });
        await waitForChrome(port);
      } else {
        throw new Error(
          "Chrome not reachable. Start it with:\n" +
            "  /Applications/Google\\ Chrome.app/Contents/MacOS/Google\\ Chrome --remote-debugging-port=9222\n" +
            "Or use /browser start --profile to launch with your cookies.",
        );
      }
    }

    const entry = await openNewTab(port, "about:blank");

    const cleanup = entry.client.onEvent((method, params) => {
      if (
        method === "Page.navigated" &&
        typeof params === "object" &&
        params !== null
      ) {
        const p = params as { frame?: { url?: string; title?: string } };
        if (p.frame?.url) {
          const tab = getTab(entry.id);
          if (tab) {
            tab.url = p.frame.url;
            if (p.frame.title) tab.title = p.frame.title;
          }
        }
      }
    });
    sessionCleanups.push(cleanup);

    resolveLock?.(entry);
    return entry;
  } catch (err) {
    resolveLock?.(null as any);
    throw err;
  } finally {
    connectLock = null;
  }
}

/** Disconnect every open tab and drop the registry. */
export function clearTabs(): void {
  for (const tab of getAllTabs()) {
    try {
      tab.client.disconnect();
    } catch {
      // Best-effort cleanup — sockets may already be closed.
    }
  }
  tabs.clear();
}

/** Run every registered session cleanup and reset the list. */
export function runSessionCleanups(): void {
  for (const cleanup of sessionCleanups) {
    try {
      cleanup();
    } catch {
      // One failing cleanup must not skip the rest.
    }
  }
  sessionCleanups.length = 0;
}
