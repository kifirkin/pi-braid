/**
 * Browser page tools - navigation, DOM snapshot and JavaScript evaluation.
 */

import { truncateHead } from "@earendil-works/pi-coding-agent";
import type { Static } from "typebox";
import type { CdpClient } from "./cdp.js";
import { MAX_OUTPUT_BYTES, MAX_OUTPUT_LINES } from "./output.js";
import { evalParams, navigateParams, snapshotParams } from "./params.js";
import { ensureTab, getTab, type TabEntry } from "./tabs.js";
import {
  resolveNavigateSettleMs,
  resolveSnapshotDepth,
  resolveSnapshotIndent,
} from "./tool-inputs.js";

// Helpers

function formatEvalResult(value: unknown): string {
  if (value === undefined) return "(no return value)";
  if (value === null) return "null";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((v, i) => {
        if (typeof v === "object" && v !== null)
          return `${i}: ${JSON.stringify(v)}`;
        return `${i}: ${v}`;
      })
      .join("\n");
  }
  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
      .join("\n");
  }
  return String(value);
}

// Tool implementations

/**
 * Send CDP command with retry and better error handling.
 */
async function sendWithRetry(
  client: CdpClient,
  method: string,
  params?: Record<string, unknown>,
  retries = 2,
): Promise<unknown> {
  let lastError: Error | null = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await client.send(method, params);
    } catch (err) {
      lastError = err as Error;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 100 * Math.pow(2, attempt)));
      }
    }
  }
  throw lastError;
}

export async function browserNavigate(input: Static<typeof navigateParams>) {
  let tab: TabEntry;
  try {
    tab = await ensureTab();
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    return {
      content: [
        { type: "text" as const, text: `Connection failed: ${errorMsg}` },
      ],
      details: { error: errorMsg },
      isError: true,
    };
  }

  // If specific tab_id requested, use that instead
  if (input.tab_id) {
    const targetTab = getTab(input.tab_id);
    if (!targetTab) {
      return {
        content: [
          { type: "text" as const, text: `Tab not found: ${input.tab_id}` },
        ],
        details: { tabId: input.tab_id },
        isError: true,
      };
    }
    tab = targetTab;
  }

  // Quick reachability pre-check for http/https URLs
  // Returns immediately if unreachable instead of waiting for full navigation timeout
  if (/^https?:\/\//i.test(input.url)) {
    try {
      const controller = new AbortController();
      const pingTimeout = setTimeout(() => controller.abort(), 10000);
      await fetch(input.url, { method: "HEAD", signal: controller.signal });
      clearTimeout(pingTimeout);
    } catch {
      return {
        content: [
          {
            type: "text" as const,
            text: `✗ Unreachable: ${input.url} — server did not respond within 10s`,
          },
        ],
        details: { url: input.url, error: "unreachable" },
        isError: true,
      };
    }
  }

  const client = tab.client;

  // Re-enable Page domain before navigating
  try {
    await client.send("Page.enable");
    await new Promise((r) => setTimeout(r, 200));
  } catch {
    // Already enabled or transient CDP hiccup — navigation proceeds
    // regardless; a stale Page domain self-corrects on the next send.
  }

  // Navigate with retry
  try {
    const navResult = await sendWithRetry(client, "Page.navigate", {
      url: input.url,
    });
    tab.url = input.url;
    // Wait briefly for initial page load, then return control to agent
    await new Promise((r) =>
      setTimeout(r, resolveNavigateSettleMs(input.timeout)),
    );
    const navInfo = navResult as Record<string, unknown>;
    return {
      content: [
        { type: "text" as const, text: `✓ Navigated to: ${input.url}` },
      ],
      details: {
        url: tab.url,
        tabId: tab.id,
        navId: navInfo?.loaderId ?? null,
      } as Record<string, unknown>,
      isError: false,
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    return {
      content: [
        { type: "text" as const, text: `Navigation failed: ${errorMsg}` },
      ],
      details: { url: tab.url, tabId: tab.id, error: errorMsg },
      isError: true,
    };
  }
}

export async function browserSnapshot(input: Static<typeof snapshotParams>) {
  const tab = await ensureTab();
  const client = tab.client;
  // Resolved once: a blank depth arrives as 0 (see tool-inputs.ts), and CDP
  // documents -1 for the whole subtree or an integer larger than 0, so a 0
  // there asks Chrome to retrieve no children at all.
  const domDepth = resolveSnapshotDepth(input.depth);

  await client.send("DOM.getDocument", {
    depth: domDepth,
    pierce: true,
  });
  const tree = (await client.send("DOM.getFlattenedDocument", {
    depth: domDepth,
    pierce: true,
  })) as {
    nodes: Array<{
      nodeName: string;
      value?: string;
      attributes?: string[];
      childNodeCount: number;
    }>;
  };

  const lines: string[] = [];
  if (tab.url) lines.push(`URL: ${tab.url}`);
  const interactiveTags = new Set([
    "A",
    "BUTTON",
    "INPUT",
    "SELECT",
    "TEXTAREA",
    "LABEL",
    "SUMMARY",
  ]);

  function getAttrs(attrs?: string[]): string {
    if (!attrs) return "";
    const parts: string[] = [];
    for (let i = 0; i < attrs.length - 1; i += 2) {
      const k = attrs[i],
        v = attrs[i + 1];
      if (
        [
          "id",
          "class",
          "type",
          "placeholder",
          "name",
          "aria-label",
          "role",
        ].includes(k)
      )
        parts.push(`${k}="${v}"`);
    }
    return parts.length > 0 ? ` [${parts.join(", ")}]` : "";
  }

  const indentCap = resolveSnapshotIndent(input.depth);
  let prevDepth = 0;
  for (const node of tree.nodes) {
    const depth = Math.min(
      node.childNodeCount > 0 ? prevDepth + 1 : prevDepth,
      indentCap,
    );
    if (node.nodeName === "#document") continue;
    if (node.nodeName === "#text") {
      const val = node.value?.trim();
      if (val) lines.push(`${"  ".repeat(depth)}"${val}"`);
    } else {
      const tag = node.nodeName.toLowerCase();
      const attrs = getAttrs(node.attributes);
      const interactive = interactiveTags.has(node.nodeName);
      const prefix = interactive ? "●" : "○";
      if (!input.interactive || interactive)
        lines.push(`${"  ".repeat(depth)}${prefix} <${tag}${attrs}>`);
    }
    prevDepth = depth;
  }

  const text = lines.join("\n");
  const truncated = truncateHead(text, {
    maxLines: MAX_OUTPUT_LINES,
    maxBytes: MAX_OUTPUT_BYTES,
  });
  let output = truncated.content;
  if (truncated.truncated)
    output += `\n\n[Output truncated: ${truncated.outputLines}/${truncated.totalLines} lines]`;

  const tagCounts: Record<string, number> = {};
  let interactiveCount = 0;
  for (const node of tree.nodes) {
    if (node.nodeName === "#text") {
      continue;
    }
    const tag = node.nodeName.toLowerCase();
    tagCounts[tag] = (tagCounts[tag] ?? 0) + 1;
    if (interactiveTags.has(node.nodeName)) interactiveCount++;
  }

  return {
    content: [{ type: "text" as const, text: output }],
    details: {
      url: tab.url,
      tabId: tab.id,
      nodeCount: tree.nodes.length,
      interactiveCount,
      elementTypeCounts: tagCounts,
    },
  };
}

export async function browserEval(input: Static<typeof evalParams>) {
  const tab = await ensureTab();
  const client = tab.client;

  const startTime = Date.now();
  // Wrap in block scope to isolate variable declarations between calls — prevents
  // "Identifier 'ta' has already been declared" errors from const/let reuse
  // without affecting completion value or top-level await
  const result = (await client.send("Runtime.evaluate", {
    expression: `{\n${input.code}\n}`,
    returnByValue: true,
  })) as {
    result?: { type: string; value?: unknown; description?: string };
    exceptionDetails?: unknown;
  };
  const execTimeMs = Date.now() - startTime;

  if (result.exceptionDetails) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Error: ${JSON.stringify(result.exceptionDetails)}`,
        },
      ],
      isError: true,
      details: { url: tab.url, tabId: tab.id, execTimeMs },
    } as {
      content: { type: "text"; text: string }[];
      details: Record<string, unknown>;
      isError?: boolean;
    };
  }

  const output = formatEvalResult(
    result.result?.value ?? result.result?.description,
  );
  const resultType = result.result?.type ?? "unknown";
  const truncated = truncateHead(output, {
    maxLines: MAX_OUTPUT_LINES,
    maxBytes: MAX_OUTPUT_BYTES,
  });
  return {
    content: [{ type: "text" as const, text: truncated.content }],
    details: {
      url: tab.url,
      tabId: tab.id,
      resultType,
      execTimeMs,
      truncated: truncated.truncated,
    },
  };
}
