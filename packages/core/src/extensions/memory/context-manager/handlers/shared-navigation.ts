// Context-Manager Navigation Helpers
// Per-session navigation-adoption counters and entry-target resolution shared
// by the navigation and compression tools.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSessionManager } from "../../../../lib/state/session-manager.js";
import type { NavigationAdoption } from "./shared-state.js";
import { getCmState, isInternal } from "./shared-state.js";

// Navigation Adoption Counters
// Per-session counters measuring whether the agent STEERS with
// loss-preferring navigation (tag/checkout/log/archive/slide) instead of
// destructive compact. Fixed 7 kinds — no free-form counters. LONG-
// RUNNING-SESSIONS.md success metrics: "navigation adoption per long
// session ... trending up, compaction-per-session trending down". The block
// is lazily initialized by recordNavigationAction so an untouched session
// stays free of the field.

export type NavigationActionKind =
  | "tag"
  | "checkout"
  | "log"
  | "archive"
  | "slide"
  | "compact"
  | "deep_clean";

const NAVIGATION_KIND_FIELD: Record<NavigationActionKind, keyof NavigationAdoption> = {
  tag: "tags",
  checkout: "checkouts",
  log: "logs",
  archive: "archives",
  slide: "slides",
  compact: "compacts",
  deep_clean: "deepCleans",
};

/**
 * Lazily initialize the session navigation-adoption counter block and
 * increment one fixed kind. Callers invoke this ONLY after the action has
 * truly succeeded (the archive was declared, the compact was scheduled, the
 * tag was written) — abort/error/no-op paths must never reach this helper so
 * the counters measure real steering, not intent.
 */
export function recordNavigationAction(ctx: ExtensionContext, kind: NavigationActionKind): void {
  const state = getCmState(ctx);
  if (!state.navigationAdoption) {
    state.navigationAdoption = {
      tags: 0,
      checkouts: 0,
      logs: 0,
      archives: 0,
      slides: 0,
      compacts: 0,
      deepCleans: 0,
    };
  }
  state.navigationAdoption[NAVIGATION_KIND_FIELD[kind]]++;
}

/**
 * One-line navigation-adoption summary for context_inspect detail=detailed.
 * Loss-preferring navigation (tag/checkout/archive/slide, plus deep-cleans)
 * is visually separated from destructive compacts. Returns null when no
 * navigation action has succeeded yet (must not show an empty line).
 */
export function formatNavigationAdoptionLine(na?: NavigationAdoption): string | null {
  if (!na) return null;
  return (
    `navigation: ${na.tags} tags / ${na.checkouts} checkouts / ${na.logs} logs · ` +
    `archives ${na.archives} / slides ${na.slides} (deep-cleans ${na.deepCleans}) vs compacts ${na.compacts}`
  );
}

// Navigation helpers.
// Contract: resolveTarget returns null for any target that does not resolve
// to a real entry in the current session — passing a non-existent target to
// sm.branchWithSummary() fails upstream ("Entry not found"), and aborting on
// it kills the turn with a half-checked-out session. The caller is responsible
// for proposing a recovery via getRecoveryFallback() rather than dead-ending
// the turn.
export function resolveTarget(ctx: ExtensionContext, target?: string): string | null {
  if (!target) return null;
  const sm = getSessionManager(ctx);
  const tree = sm.getTree();
  if (tree.length === 0) return null;

  if (target.toLowerCase() === "root") {
    return tree[0].entry.id;
  }

  // Accept an 8+ hex-char ID only if it actually exists in the current
  // session — a blind accept would let cross-session IDs leak through and
  // fail upstream.
  if (/^[0-9a-f]{8,}$/i.test(target)) {
    for (const node of tree) {
      if (node.entry.id === target) return target;
    }
    return null;
  }

  // Label lookup.
  for (const node of tree) {
    if (sm.getLabel(node.entry.id) === target) return node.entry.id;
  }
  return null;
}

/**
 * Get a recovery target when the requested target is not in the current
 * session. Priority: (1) most recent tag, (2) the most recent non-internal
 * user/assistant message, (3) the session root. Returns null when the
 * session is empty.
 *
 * Used by `context_navigate` checkout to avoid the "Entry not found"
 * dead-end that was corrupting the session.
 */
export function getRecoveryFallback(
  ctx: ExtensionContext,
  _requested: string,
): { id: string; label: string; reason: string } | null {
  const sm = getSessionManager(ctx);
  const branch = sm.getBranch();
  if (branch.length === 0) return null;

  // Priority 1: most recent tag in the current branch.
  for (let i = branch.length - 1; i >= 0; i--) {
    const label = sm.getLabel(branch[i].id);
    if (label) {
      return { id: branch[i].id, label, reason: "most-recent-tag" };
    }
  }

  // Priority 2: session root.
  const tree = sm.getTree();
  if (tree.length > 0) {
    return { id: tree[0].entry.id, label: "root", reason: "session-root" };
  }

  return null;
}

export function findByLabel(ctx: ExtensionContext, label: string): string | null {
  const sm = getSessionManager(ctx);
  const tree = sm.getTree();
  for (const node of tree) {
    if (sm.getLabel(node.entry.id) === label) return node.entry.id;
  }
  return null;
}

export function resolveDefaultTarget(ctx: ExtensionContext): string | null {
  const sm = getSessionManager(ctx);
  const branch = sm.getBranch();
  let targetId: string | null = null;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === "message") {
      const msg = entry.message;
      if (msg?.role === "toolResult") {
        if (!isInternal(String(msg.toolName ?? ""))) {
          targetId = entry.id;
          break;
        }
      } else if (msg?.role === "assistant") {
        const hasInternal =
          Array.isArray(msg.content) &&
          msg.content.some(
            (c: { type?: string; name?: string }) =>
              c.type === "toolCall" && isInternal(String(c.name ?? "")),
          );
        if (!hasInternal) {
          targetId = entry.id;
          break;
        }
      }
    }
    break;
  }
  if (!targetId && branch.length > 0) targetId = sm.getLeafId();
  return targetId;
}
