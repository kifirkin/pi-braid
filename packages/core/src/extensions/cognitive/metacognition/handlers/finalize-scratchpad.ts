// Scratchpad helpers for the finalize tool: next pending plan item,
// unpersisted learning count, archive-done, and auto-persist learnings.
// Imported by finalize.ts.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getExtensionState } from "../../../../lib/state/extension-state.js";
import { createLogger } from "../../../../lib/core/logger.js";
import { handleArchiveDone } from "../../../memory/scratchpad/handlers.js";
import { mutateAndSave } from "../../../memory/scratchpad/utils.js";
import type { TaskScratchpad, KeyLearning } from "../../../memory/scratchpad/types.js";
import { getCognitiveMemory } from "../../../../lib/memory/index.js";
import type { CognitiveMemoryType } from "../../../../lib/memory/types.js";
import { deriveProjectIdFromCwd } from "../../../../lib/memory/past-insights.js";

const log = createLogger("finalize");

/**
 * Find the next pending task from scratchpad's plan items.
 * Returns the first incomplete plan step, or null if none.
 */
export function findNextWork(ctx?: ExtensionContext): { id: string; description: string } | null {
  if (!ctx) return null;

  try {
    const cache = getExtensionState<{ pad: TaskScratchpad | null }>(
      ctx,
      "scratchpad-cache",
      () => ({ pad: null }),
    );
    if (!cache?.pad) return null;

    const pending = cache.pad.plan.find((p) => p.doneTurn === 0);
    if (!pending) return null;

    return { id: pending.id, description: pending.text };
  } catch {
    return null;
  }
}

/**
 * Find unpersisted learnings in the scratchpad.
 * Returns the count of learnings with persisted===false, or null if scratchpad unavailable.
 */
export function findUnpersistedLearnings(ctx?: ExtensionContext): number | null {
  if (!ctx) return null;
  try {
    const cache = getExtensionState<{ pad: TaskScratchpad | null }>(
      ctx,
      "scratchpad-cache",
      () => ({ pad: null }),
    );
    if (!cache?.pad) return null;
    const unpersisted = cache.pad.key_learnings.filter((l) => !l.persisted);
    return unpersisted.length > 0 ? unpersisted.length : null;
  } catch {
    return null;
  }
}

/**
 * Archive done items to disk and clear from scratchpad after successful finalize.
 * Uses handleArchiveDone (append-only JSONL) instead of handleClearDone (wipe)
 * so the done history survives across sessions.
 * Fire-and-forget: failures are logged but not surfaced.
 */
export async function archiveScratchpadDone(ctx: ExtensionContext): Promise<void> {
  try {
    const cache = getExtensionState<{ pad: TaskScratchpad | null }>(
      ctx,
      "scratchpad-cache",
      () => ({ pad: null }),
    );
    if (cache?.pad) {
      await handleArchiveDone(cache.pad);
    }
  } catch (e) {
    log.debug(`archive done skipped: ${(e as Error).message}`);
  }
}

/**
 * Map scratchpad KeyLearning.category to CognitiveMemoryType.
 */
function mapCategoryToMemoryType(category: KeyLearning["category"]): CognitiveMemoryType {
  switch (category) {
    case "root_cause":
      return "error";
    case "pattern":
      return "pattern";
    case "fix":
      return "pattern";
    case "constraint":
      return "insight";
    case "codebase_fact":
      return "semantic";
  }
}

const DURABLE_LEARNING_TAGS = new Set(["durable", "cross-session", "standing"]);

/** Whether a scratchpad learning explicitly asks to outlive the session. */
export function isDurableLearning(learning: KeyLearning): boolean {
  return (learning.scope ?? []).some((tag) =>
    DURABLE_LEARNING_TAGS.has(String(tag).trim().toLowerCase()),
  );
}

/**
 * Auto-persist only explicitly durable scratchpad learnings to long-term
 * memory. Session-local learnings stay in the scratchpad: writing every
 * unpersisted learning to semantic memory bypassed the model's judgment and
 * polluted recall with status trivia. Called inside finalize before the
 * no-tools message. Fire-and-forget: failures are logged.
 */
export async function autoPersistLearnings(ctx: ExtensionContext): Promise<number> {
  try {
    const cache = getExtensionState<{ pad: TaskScratchpad | null }>(
      ctx,
      "scratchpad-cache",
      () => ({ pad: null }),
    );
    if (!cache?.pad) return 0;

    const unpersisted = cache.pad.key_learnings.filter((l) => !l.persisted);
    const durable = unpersisted.filter(isDurableLearning);
    if (durable.length === 0) return 0;

    const memory = getCognitiveMemory();
    const projectId = deriveProjectIdFromCwd(ctx.cwd ?? "");
    let persisted = 0;

    for (const learning of durable) {
      try {
        await memory.store(learning.content, mapCategoryToMemoryType(learning.category), {
          tags: learning.scope.length > 0 ? learning.scope : undefined,
          source: "finalize",
          importance: 0.5,
          projectId,
        });
        learning.persisted = true;
        persisted++;
      } catch (storeErr) {
        log.warn(`Auto-persist failed for learning ${learning.id}: ${(storeErr as Error).message}`);
      }
    }

    if (persisted > 0) await mutateAndSave(cache.pad);
    return persisted;
  } catch {
    return 0;
  }
}
