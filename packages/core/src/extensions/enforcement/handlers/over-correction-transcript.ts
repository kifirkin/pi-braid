/**
 * Over-correction gate transcript readers and acceptance-signal check: the
 * inbound message collector, the latest real user message lookup, and the
 * hot acceptance signal predicate. Read-only over the session transcript and
 * the shared acceptance signal.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSessionIdSafe } from "../../../lib/state/extension-state.js";
import { getAcceptanceSignal } from "../../../lib/state/global-state.js";
import type { SessionEntry } from "../../../lib/state/session-manager.js";

/** An acceptance signal older than this is cold (10 minutes). */
export const ACCEPTANCE_HOT_WINDOW_MS = 10 * 60 * 1000;

// Transcript helpers

export interface InboundMessage {
  text: string;
  atMs: number;
  fromUser: boolean;
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (c): c is { type: string; text?: string } =>
        !!c && typeof c === "object" && (c as { type?: unknown }).type === "text",
    )
    .map((c) => (typeof c.text === "string" ? c.text : ""))
    .join("\n");
}

function tsMs(ts: string | undefined): number {
  const t = Date.parse(ts ?? "");
  return Number.isFinite(t) ? t : 0;
}

/** The last `limit` inbound messages (real user + injected/peer), oldest first. */
export function collectInbound(branch: SessionEntry[], limit: number): InboundMessage[] {
  const out: InboundMessage[] = [];
  for (let i = branch.length - 1; i >= 0 && out.length < limit; i--) {
    const entry = branch[i] as {
      type?: string;
      timestamp?: string;
      message?: unknown;
      content?: unknown;
    };
    if (entry?.type === "message") {
      const msg = entry.message as { role?: unknown; content?: unknown } | undefined;
      if (!msg || msg.role !== "user") continue;
      const text = textFromContent(msg.content);
      if (!text) continue;
      out.push({ text, atMs: tsMs(entry.timestamp), fromUser: true });
    } else if (entry?.type === "custom_message") {
      const text = textFromContent(entry.content);
      if (!text) continue;
      // Machine-generated whispers are system signals, not injected/peer
      // traffic — they carry the universal envelope and never accuse.
      if (text.trimStart().startsWith("[braid-whisper")) continue;
      out.push({ text, atMs: tsMs(entry.timestamp), fromUser: false });
    }
  }
  return out.reverse();
}

/** The latest real user message, or null. */
export function latestUserMessage(branch: SessionEntry[]): InboundMessage | null {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i] as { type?: string; timestamp?: string; message?: unknown };
    if (entry?.type !== "message") continue;
    const msg = entry.message as { role?: unknown; content?: unknown } | undefined;
    if (!msg || msg.role !== "user") continue;
    const text = textFromContent(msg.content);
    if (!text) continue;
    return { text, atMs: tsMs(entry.timestamp), fromUser: true };
  }
  return null;
}

/** Acceptance signal is hot: present, recent, and from this session. */
export function acceptanceHot(ctx: ExtensionContext, nowMs: number): boolean {
  const signal = getAcceptanceSignal();
  if (!signal) return false;
  if (nowMs - signal.atMs > ACCEPTANCE_HOT_WINDOW_MS) return false;
  const sid = getSessionIdSafe(ctx);
  if (signal.sessionId && signal.sessionId !== "?" && sid !== "?" && signal.sessionId !== sid) {
    return false;
  }
  return true;
}
