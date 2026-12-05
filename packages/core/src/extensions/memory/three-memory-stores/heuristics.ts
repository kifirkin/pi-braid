/**
 * Heuristics Store - adaptive procedural rules that evolve from experience.
 *
 * Paper: 2604.14475 Evo-MedAgent
 * Heuristics are priority-tagged rules learned from success/failure feedback.
 *
 * The rules outlive the session that learned them: the store is a file beside
 * the episode store, read at session start and written on every change. Before
 * that, `heuristics_add` wrote into process state and the session start handler
 * re-seeded the four builtins, so a rule an agent learned was gone by the next
 * session and the procedural store only ever held the same four constants.
 */

import * as fs from "node:fs/promises";
import path from "node:path";
import { createLogger } from "../../../lib/core/logger.js";
import { heuristicsFilePath } from "../../../lib/config/braid-paths.js";

// The store path lives beside the other two in braid-paths; re-exported here so the
// procedural store's public surface keeps naming it.
export { heuristicsFilePath };
import { fileMutationQueue } from "../../../lib/utils/file-mutation-queue.js";
import { withStoreLock } from "../../../lib/memory/store-lock.js";
import type { MemoryStoresState, HeuristicRule } from "./types.js";
import { nextId } from "../../../lib/utils/id.js";
import { pushBounded } from "../../../lib/utils/bounded.js";

const log = createLogger("three-memory-stores:heuristics");

/** On-disk shape of the procedural store. */
interface HeuristicStoreFile {
  version: 1;
  rules: HeuristicRule[];
}

/** Same safety cap the in-memory store uses. */
const HEURISTIC_STORE_CAP = 500;

/** Lock guarding read-merge-write on the procedural store. */
export function heuristicsLockFilePath(): string {
  return `${heuristicsFilePath()}.lock`;
}

/** Reading, capped and de-duplicated on (condition, action). */
export async function readHeuristicStore(): Promise<HeuristicRule[]> {
  try {
    const parsed = JSON.parse(await fs.readFile(heuristicsFilePath(), "utf-8")) as
      | Partial<HeuristicStoreFile>
      | undefined;
    const rules = Array.isArray(parsed?.rules) ? parsed.rules : [];
    return rules
      .filter(
        (rule) => rule && typeof rule.condition === "string" && typeof rule.action === "string",
      )
      .slice(-HEURISTIC_STORE_CAP);
  } catch (err) {
    if ((err as { code?: string }).code !== "ENOENT") {
      log.warn(`heuristic store unreadable: ${err}`);
    }
    return [];
  }
}

/**
 * Load the persisted rules into the session store. Returns how many were added.
 *
 * Duplicate protection is on the rule's text, not its id: a rule reloaded from
 * disk and the same rule re-registered by this session are one rule, and the
 * builtins seeded right after this call must not appear twice.
 */
export async function loadHeuristics(state: MemoryStoresState): Promise<number> {
  const stored = await readHeuristicStore();
  let added = 0;
  for (const rule of stored) {
    if (findRule(state, rule.condition, rule.action)) continue;
    state.heuristics.push(rule);
    added++;
  }
  return added;
}

/**
 * Persist the session's rules. Merge-on-write: re-read the file under the lock,
 * union by (condition, action), cap, and write atomically, so a second live
 * process's rules survive this process's snapshot.
 */
export async function persistHeuristics(state: MemoryStoresState): Promise<void> {
  const write = async () => {
    const stored = await readHeuristicStore();
    const union = [...stored];
    for (const rule of state.heuristics) {
      const existing = union.find(
        (candidate) => candidate.condition === rule.condition && candidate.action === rule.action,
      );
      if (!existing) {
        union.push(rule);
        continue;
      }
      // The session's copy carries the current priority/usage; keep the id the
      // file already has so a rule's identity is stable across sessions.
      existing.priority = rule.priority;
      existing.successRate = rule.successRate;
      existing.uses = rule.uses;
      existing.successes = rule.successes;
      existing.lastUsed = rule.lastUsed;
    }
    const capped = union.slice(-HEURISTIC_STORE_CAP);
    const payload: HeuristicStoreFile = { version: 1, rules: capped };
    await fs.mkdir(path.dirname(heuristicsFilePath()), { recursive: true });
    await fileMutationQueue.write(heuristicsFilePath(), payload);
  };
  try {
    await withStoreLock(heuristicsLockFilePath(), write);
  } catch (err) {
    log.warn(`heuristic store write failed: ${err}`);
  }
}

/** Fire-and-forget persistence for the synchronous mutators. */
function schedulePersist(state: MemoryStoresState): void {
  persistHeuristics(state).catch((err) => log.warn(`heuristic persist failed: ${err}`));
}

function findRule(
  state: MemoryStoresState,
  condition: string,
  action: string,
): HeuristicRule | undefined {
  return state.heuristics.find((rule) => rule.condition === condition && rule.action === action);
}

export function addHeuristicRule(
  state: MemoryStoresState,
  condition: string,
  action: string,
  initialPriority: number = 0.5,
): HeuristicRule {
  const existing = findRule(state, condition, action);
  if (existing) return existing;
  const rule: HeuristicRule = {
    id: nextId("hr"),
    condition,
    action,
    priority: initialPriority,
    successRate: 0.5,
    uses: 0,
    successes: 0,
    lastUsed: 0,
    created: Date.now(),
  };
  // Safety cap 500 — agent-added rules accumulate across sessions now.
  pushBounded(state.heuristics, rule, HEURISTIC_STORE_CAP);
  log.debug(`Added heuristic: "${condition.slice(0, 50)}..."`);
  schedulePersist(state);
  return rule;
}

export function addPrinciple(
  state: MemoryStoresState,
  principle: string,
  context: string,
): HeuristicRule {
  const existing = findRule(state, context, principle);
  if (existing) return existing;
  const rule: HeuristicRule = {
    id: nextId("pr"),
    condition: context,
    action: principle,
    priority: 0.2,
    successRate: 0.1,
    uses: 0,
    successes: 0,
    lastUsed: Date.now(),
    created: Date.now(),
    ruleType: "principle",
  };
  // Same safety cap as addHeuristicRule.
  pushBounded(state.heuristics, rule, HEURISTIC_STORE_CAP);
  log.info(`Added principle: "${principle.slice(0, 50)}..."`);
  schedulePersist(state);
  return rule;
}

export function evolveHeuristic(state: MemoryStoresState, ruleId: string, success: boolean): void {
  const rule = state.heuristics.find((r) => r.id === ruleId);
  if (!rule) return;
  rule.uses++;
  if (success) rule.successes++;
  rule.successRate = rule.successes / rule.uses;
  rule.priority = calculateHeuristicPriority(rule);
  rule.lastUsed = Date.now();
  schedulePersist(state);
}

export function calculateHeuristicPriority(rule: HeuristicRule): number {
  const successComponent = rule.successRate * 0.6;
  const recencyComponent =
    Math.max(0, 1 - (Date.now() - rule.lastUsed) / (7 * 24 * 60 * 60 * 1000)) * 0.2;
  const usageComponent = Math.min(rule.uses / 10, 1) * 0.2;
  return successComponent + recencyComponent + usageComponent;
}

export function getPrioritizedHeuristics(state: MemoryStoresState): HeuristicRule[] {
  return [...state.heuristics].sort((a, b) => b.priority - a.priority);
}

export function getApplicableHeuristics(
  state: MemoryStoresState,
  context: string,
): HeuristicRule[] {
  return state.heuristics
    .filter((r) => context.toLowerCase().includes(r.condition.toLowerCase()))
    .sort((a, b) => b.priority - a.priority);
}

export const BUILTIN_HEURISTICS = [
  {
    condition: "think before write",
    action: "Always use think tool before write tool for complex changes",
    priority: 0.8,
  },
  { condition: "test after edit", action: "Run tests after modifying code files", priority: 0.7 },
  {
    condition: "read before edit",
    action: "Read file contents before editing to understand context",
    priority: 0.9,
  },
  {
    condition: "small changes first",
    action: "Make incremental changes and verify each step",
    priority: 0.6,
  },
];
