/**
 * Three Memory Stores - session start and pre-run subject capture.
 *
 * Owns the event handlers that prepare the stores for a session: the turn's
 * subject terms (captured before the run so recall can ask about them), the
 * disk stores loaded at `session_start`, and the analytics pre-population of
 * tool reliability stats.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../../lib/core/logger.js";
import {
  registerSessionStartHandler,
  SessionPhase,
} from "../../../../lib/state/session-start-queue.js";
// getSessionFile lives on the canonical SessionManager wrapper
// (lib/state/session-manager.ts); use safeSessionManagerTyped(), which
// returns the typed SessionManager | undefined directly.
import { safeSessionManagerTyped } from "../../../../lib/state/extension-state.js";
import { readFile as readFilePromise } from "node:fs/promises";
import { asyncExists } from "../../../../lib/utils/async-fs.js";
import { legacyMemoryFilePath, metricsFilePath } from "../../../../lib/config/braid-paths.js";
import { readEpisodeStore } from "../episodes-disk.js";
import type { MemoryStoresState } from "../types.js";
import { sanitizeEpisode, subjectTermsFromPrompt } from "../episodes.js";
import { loadHeuristics } from "../heuristics.js";
import { getState } from "../state.js";

const log = createLogger("three-memory-stores");

export function registerSessionStartHandlers(pi: ExtensionAPI): void {
  // What the turn is about, captured before the run starts. Every recall this
  // extension fires is asked on behalf of that turn; the stores only take part
  // in the question through `buildRecallQuery`, and this is its subject.
  pi.on("before_agent_start", async (event: any, ctx: ExtensionContext) => {
    try {
      const state = getState(ctx);
      state.lastTurnSubject = subjectTermsFromPrompt(event?.prompt ?? "");
    } catch (err) {
      log.warn("[three-mem-before-start] error:", err);
    }
  });

  // Event: session_start
  registerSessionStartHandler(
    pi,
    SessionPhase.MemoryState,
    async (_event: any, ctx: ExtensionContext) => {
      const state = getState(ctx);
      const sm = safeSessionManagerTyped(ctx);
      state.currentSessionId = sm?.getSessionFile?.() ?? `session-${Date.now()}`;

      if (state.episodes.length === 0) {
        const loaded = await loadPastEpisodes(state);
        if (loaded > 0) log.info(`Loaded ${loaded} past episodes from disk`);
      }

      if (state.heuristics.length === 0) {
        // The procedural store is a file: rules an earlier session wrote come
        // back, and an empty store stays empty instead of being refilled with
        // constants no session ever used.
        const persisted = await loadHeuristics(state);
        if (persisted > 0) log.info(`Loaded ${persisted} persisted heuristics`);
      }

      // R9: Load analytics data to pre-populate tool stats
      const analyticsPath = metricsFilePath();
      try {
        if (await asyncExists(analyticsPath)) {
          const raw = await readFilePromise(analyticsPath, "utf-8");
          for (const line of raw.trim().split("\n").filter(Boolean).slice(-20)) {
            try {
              const entry = JSON.parse(line);
              if (entry.toolMetrics) {
                for (const [toolName, metrics] of Object.entries(entry.toolMetrics)) {
                  const m = metrics as { successCount?: number; totalCalls?: number };
                  if (m.successCount !== undefined && m.totalCalls !== undefined) {
                    const key = `${toolName}:*`;
                    if (!state.toolStats.has(key)) {
                      state.toolStats.set(key, {
                        tool: toolName,
                        taskType: "*",
                        successes: 0,
                        attempts: 0,
                        lastAttempt: 0,
                        avgDuration: 0,
                      });
                    }
                    const stat = state.toolStats.get(key)!;
                    stat.successes += m.successCount;
                    stat.attempts += m.totalCalls;
                  }
                }
              }
            } catch {
              /* skip malformed */
            }
          }
          log.debug(`Loaded analytics entries for tool reliability pre-population`);
        }
      } catch {
        // Analytics file absent/unreadable — reliability stats simply start
        // empty; nothing downstream requires the pre-population.
      }

      state.sessionStartTime = Date.now();
      state.currentSessionTools = [];
      state.lastSkillType = "";
      state.skillTransitionCount = 0;
      state.recentErrors = [];
    },
  );
}

/**
 * Sanitize an episode's string fields by decoding literal `\uXXXX` escape
 * sequences that may have been written by a previous code path that
 * double-encoded unicode. The agent-facing `recall_search` and
 * `episodes_search` displays otherwise show literal `\u2192` instead of
 * the real character `->`. We apply this at load time so existing data
 * files are healed without requiring a destructive migration.
 *
 * Both the load-time sanitizer (handlers/session-start.ts:loadPastEpisodes)
 * and the write-time sanitizer (in addEpisode) call this; episodes.ts is the
 * canonical home for Episode-related helpers, and index.ts re-exports
 * sanitizeEpisode for callers that prefer the index module.
 */

async function loadPastEpisodes(state: MemoryStoresState): Promise<number> {
  let loaded = 0;

  // Current path wins; the legacy file below is the fallback. The read is the
  // store's own, so the row version and the accounting live in one place:
  // a row this build cannot use is counted there and logged, not dropped here.
  const { episodes: stored } = await readEpisodeStore();
  for (const ep of stored) {
    const sanitized = sanitizeEpisode(ep);
    if (!state.episodes.some((e) => e.id === sanitized.id)) {
      state.episodes.push(sanitized);
      loaded++;
    }
  }

  // Backward compat: load episodic items from the legacy memory file path.
  // The source resolves off the live root, so a pinned run reads its own
  // predecessor instead of the default tree's store; a refused root throws
  // into this catch and the migration is simply skipped.
  try {
    const legacyMemPath = legacyMemoryFilePath();
    if (await asyncExists(legacyMemPath)) {
      const parsed = JSON.parse(await readFilePromise(legacyMemPath, "utf-8"));
      const episodicItems: Array<any> = Array.isArray(parsed.memories)
        ? parsed.memories.filter((m: any) => m.type === "episodic")
        : [];
      for (const item of episodicItems) {
        if (state.episodes.some((e) => e.id === item.id)) continue;
        state.episodes.push({
          id: item.id || `mig-${Date.now()}-${loaded}`,
          task: item.content?.substring(0, 200) || "",
          solution: item.content || "",
          outcome: "partial",
          similarity: 0.5,
          timestamp: item.timestamp || Date.now() - 86400000,
          toolSequence: [],
          tags: ["loaded-from-disk"],
          project: item.project ?? "unknown",
          sessionId: item.sessionId ?? "migrated",
        });
        loaded++;
      }
    }
  } catch {
    // Migration source unreadable — migration is opportunistic; fresh
    // writes to the new store are unaffected.
  }

  return loaded;
}
