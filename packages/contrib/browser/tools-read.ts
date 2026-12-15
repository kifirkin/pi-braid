/**
 * Browser read tools - cookie listing and readable page-content extraction.
 */

import { truncateHead } from "@earendil-works/pi-coding-agent";
import type { Static } from "typebox";
import { MAX_OUTPUT_BYTES, MAX_OUTPUT_LINES } from "./output.js";
import { contentParams, cookiesParams } from "./params.js";
import { extractReadableContent } from "./readability.js";
import { ensureTab } from "./tabs.js";

export async function browserCookies(_input: Static<typeof cookiesParams>) {
  const tab = await ensureTab();
  const client = tab.client;

  // Try Network.getAllCookies first (more reliable)
  let cookies: Array<{
    name: string;
    value: string;
    domain: string;
    path: string;
    httpOnly: boolean;
    secure: boolean;
    session: boolean;
    expires?: number;
  }>;
  try {
    const networkResult = (await client.send("Network.getAllCookies")) as {
      cookies: typeof cookies;
    };
    cookies = networkResult.cookies;
  } catch {
    // Fallback to Page.getCookies with empty URLs (gets all)
    try {
      const pageResult = (await client.send("Page.getCookies", {
        urls: [],
      })) as {
        cookies: typeof cookies;
      };
      cookies = pageResult.cookies;
    } catch {
      return {
        content: [
          {
            type: "text" as const,
            text: "ERROR: Could not retrieve cookies - CDP access limited",
          },
        ],
        details: { url: tab.url, tabId: tab.id, count: 0 },
        isError: true,
      };
    }
  }

  if (cookies.length === 0)
    return {
      content: [{ type: "text" as const, text: "(no cookies for this page)" }],
      details: { url: tab.url, tabId: tab.id, count: 0 },
    };

  const lines = cookies.map((c) => {
    const flags = [
      c.httpOnly ? "HttpOnly" : "",
      c.secure ? "Secure" : "",
      c.session ? "Session" : "",
    ]
      .filter(Boolean)
      .join(", ");
    return `${c.name}=${c.value}\n  domain: ${c.domain}  path: ${c.path}${flags ? `  [${flags}]` : ""}`;
  });

  return {
    content: [{ type: "text" as const, text: lines.join("\n\n") }],
    details: { url: tab.url, tabId: tab.id, count: cookies.length },
  };
}

export async function browserContent(input: Static<typeof contentParams>) {
  const tab = await ensureTab();
  const client = tab.client;

  if (input.url && input.url !== tab.url) {
    await client.send("Page.navigate", { url: input.url });
    tab.url = input.url;
    await new Promise((r) => setTimeout(r, 3000));
  }

  const doc = (await client.send("DOM.getDocument", {
    depth: -1,
    pierce: true,
  })) as {
    root: { nodeId: number };
  };
  const htmlResult = (await client.send("DOM.getOuterHTML", {
    nodeId: doc.root.nodeId,
    pierce: true,
  })) as { outerHTML: string };

  const { title, content } = extractReadableContent(
    htmlResult.outerHTML,
    tab.url,
  );
  const wordCount = content.split(/\s+/).filter(Boolean).length;
  const paragraphCount = content.split(/\n\n+/).filter(Boolean).length;
  const truncated = truncateHead(content, {
    maxLines: MAX_OUTPUT_LINES,
    maxBytes: MAX_OUTPUT_BYTES,
  });
  let output = `URL: ${tab.url}\nTitle: ${title}\n\n${truncated.content}`;
  if (truncated.truncated)
    output += `\n\n[Content truncated: ${truncated.outputLines}/${truncated.totalLines} lines]`;

  return {
    content: [{ type: "text" as const, text: output }],
    details: {
      url: tab.url,
      tabId: tab.id,
      wordCount,
      paragraphCount,
      truncated: truncated.truncated,
    },
  };
}
