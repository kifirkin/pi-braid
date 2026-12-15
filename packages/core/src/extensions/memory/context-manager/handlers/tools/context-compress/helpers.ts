/**
 * Shared helpers for the context_compress tool: tag resolution, usage capture,
 * and small optional-selector readers.
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { analyzeSession } from "../../../analysis.js";
import { metricsDir } from "../../../../../../lib/config/braid-paths.js";

// Helpers

/**
 * Resolve a tag name to a branch entry index by scanning the session branch
 * for entries whose label matches `tagName`. Returns -1 if not found.
 */
export function resolveTagToIndex(ctx: any, tagName: string): number {
  try {
    const sm = ctx.sessionManager;
    if (!sm) return -1;
    const branch = sm.getBranch() ?? [];
    for (let i = 0; i < branch.length; i++) {
      const label = sm.getLabel?.(branch[i].id);
      if (label === tagName) return i;
    }
    return -1;
  } catch {
    return -1;
  }
}

/**
 * Capture current context usage for pre/post feedback.
 */
export function captureUsage(
  ctx: any,
): { percent: number; tokens: number; contextWindow: number } | null {
  try {
    const audit = analyzeSession(ctx);
    return audit.usage;
  } catch {
    return null;
  }
}

/**
 * One line per backstop fire.
 *
 * The backstop fired silently, so "how often does it fire in real sessions" was
 * not answerable from any log: the site only called the drain. A JSON line makes
 * the question countable (wc -l on the file, or any reader over it), and the
 * write is wrapped because a counter that can break a turn is worse than an
 * uncounted fire.
 */
export function recordBackstopFire(usage: { tokens: number; contextWindow: number }): void {
  try {
    const dir = metricsDir();
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      join(dir, "context-backstop.jsonl"),
      `${JSON.stringify({
        at: new Date().toISOString(),
        event: "backstop-fire",
        tokens: usage.tokens,
        contextWindow: usage.contextWindow,
        ratio: Number((usage.tokens / usage.contextWindow).toFixed(4)),
        session: process.env.PI_SESSION_ID ?? null,
      })}\n`,
    );
  } catch {
    // Uncounted is better than a torn turn.
  }
}

// Blank optional selectors.
//
// Some clients emit every schema property and send "" for the ones they do
// not use. A blank string is "absent": a tag lookup or a percent parse on ""
// would otherwise reject a call that named nothing. Blank NUMERIC selectors
// are harder - the framework validates arguments before any handler runs and
// converts "" to 0 - so a numeric optional cannot tell a blank from a typed
// 0; the archive range guard reads the {0,0} index pair as the blank
// signature instead.

/** The non-blank string a selector names, or undefined when it names none. */
export function optionalString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v : undefined;
}

/** The finite number a selector names, or undefined when it names none. */
export function optionalNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
