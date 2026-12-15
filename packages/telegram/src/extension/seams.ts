/**
 * Process-global outbound seams published for other packages: the watchdog
 * tg-signal sender and the provider-outage notify sender.
 */
import type { OutboundSender, OutboundSource } from "../lib/notify/outbound.js";
import { WATCHDOG_TG_SIGNAL_KEY, PROVIDER_OUTAGE_NOTIFY_KEY } from "./env.js";

export interface OutboundSeamsOptions {
  machineOutbound: OutboundSender;
  resolveChatId: () => number | string;
}

export function publishOutboundSeams(opts: OutboundSeamsOptions): void {
  const { machineOutbound, resolveChatId } = opts;
  // Publish the watchdog tg-signal sender so the core watchdog can push a
  // 1-line remote canary ping on escalations (stall/quota; tunnel-down needs
  // no ping — tg is down). The adherence meter rides the same seam with a
  // structured body (parseMode HTML) and reports how many escalations it
  // folded into the message. Best-effort: returns false on any failure so the
  // caller treats the optional signal as skipped, never fatal.
  // global slot "__braid_watchdog_tg_signal" (key constant in ./env.ts)
  (globalThis as Record<string, unknown>)[WATCHDOG_TG_SIGNAL_KEY] = async (
    text: string,
    opts?: {
      parseMode?: "HTML" | "Markdown";
      source?: string;
      suppressed?: number;
    },
  ): Promise<boolean> => {
    if (!resolveChatId()) return false;
    const source: OutboundSource =
      opts?.source === "adherence-digest"
        ? "adherence-digest"
        : "watchdog-signal";
    try {
      const result = await machineOutbound.send({
        text,
        source,
        ...(opts?.parseMode ? { parseMode: opts.parseMode } : {}),
        ...(opts?.suppressed ? { suppressed: opts.suppressed } : {}),
      });
      return result.ok;
    } catch {
      return false;
    }
  };

  // Publish the provider-outage notify sender (same route, same chat
  // resolution). The watcher renders the text; this side only resolves the
  // configured chat and sends. Delivery is read off the client result, so a
  // refused send reports false and the watcher can release its dedupe claim
  // for another process or a later episode.
  // global slot "__braid_provider_outage_notify" (key constant in ./env.ts)
  (globalThis as Record<string, unknown>)[PROVIDER_OUTAGE_NOTIFY_KEY] = async (
    text: string,
  ): Promise<boolean> => {
    if (!resolveChatId()) return false;
    const result = await machineOutbound.send({
      text,
      source: "outage-notify",
      rich: true,
    });
    return result.ok === true;
  };
}
