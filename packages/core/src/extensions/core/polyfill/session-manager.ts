/**
 * Session manager patches for the polyfill extension: SessionManager methods
 * context_navigate and context_compress need in --no-session mode.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getExtensionState } from "../../../lib/state/extension-state.js";

interface SessionManagerLike {
  getSessionFile(): string | null;
  getSessionDir(): string;
  getSessionId(): string;
  getHistory(): unknown[];
  getContext(): unknown;
  getTurnCount(): number;
  setTurnCount(n: number): void;
  // Session tree management methods (may not exist on all versions)
  getBranch?(sessionId?: string): unknown;
  getLeafId?(): string;
  getTree?(): unknown;
  getLabel?(nodeId?: string): string | null;
  setLabel?(nodeId: string, label: string): void;
  getChildren?(nodeId: string): unknown[];
  branchWithSummary?(label?: string): string;
  navigateTree?(targetId: string): void;
  abort?(reason?: string): void;
  getContextUsage?(): unknown;
}

/** Shared sessionManager reference - used by patchSessionManagerMethods */
function getPolyfillState(ctx?: ExtensionContext): { sessionManager: unknown } {
  if (ctx) return getExtensionState(ctx, "polyfill", () => ({ sessionManager: undefined }));
  return { sessionManager: undefined };
}

/**
 * Patch SessionManager methods onto the pi ExtensionAPI so context_navigate
 * (action="tag"/"checkout") and context_compress can work in --no-session mode.
 * work in --no-session mode (where AgentSession doesn't bind them).
 */
export function patchSessionManagerMethods(pi: any, ctx: any): void {
  const sm = ctx?.sessionManager as SessionManagerLike;
  if (!sm) return;

  getPolyfillState().sessionManager = sm;

  if (typeof pi.getBranch !== "function" && typeof sm.getBranch === "function") {
    pi.getBranch = () => sm.getBranch?.();
  }
  if (typeof pi.getLeafId !== "function" && typeof sm.getLeafId === "function") {
    pi.getLeafId = () => sm.getLeafId?.();
  }
  if (typeof pi.getTree !== "function" && typeof sm.getTree === "function") {
    pi.getTree = () => sm.getTree?.();
  }
  if (typeof pi.getLabel !== "function" && typeof sm.getLabel === "function") {
    pi.getLabel = (id: string) => sm.getLabel?.(id);
  }
  if (typeof pi.setLabel !== "function" && typeof sm.setLabel === "function") {
    pi.setLabel = (id: string, label: string) => sm.setLabel?.(id, label);
  }
  if (typeof pi.getChildren !== "function" && typeof sm.getChildren === "function") {
    pi.getChildren = (id: string) => sm.getChildren?.(id);
  }
  if (typeof pi.branchWithSummary !== "function" && typeof sm.branchWithSummary === "function") {
    pi.branchWithSummary = async (summary: string) => sm.branchWithSummary?.(summary);
  }
  if (typeof pi.navigateTree !== "function" && typeof sm.navigateTree === "function") {
    pi.navigateTree = async (id: string) => sm.navigateTree?.(id);
  }
  if (typeof pi.abort !== "function" && typeof sm.abort === "function") {
    pi.abort = (_reason?: string) => {
      sm.abort?.();
    };
  }
  if (typeof pi.getContextUsage !== "function" && typeof sm.getContextUsage === "function") {
    pi.getContextUsage = () => sm.getContextUsage?.();
  }
}
