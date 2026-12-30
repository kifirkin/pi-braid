import type { Episode } from "../../../lib/types/episode-types.js";
import type { RecallDedupeState } from "../../../lib/memory/recall-dedupe.js";

/**
 * Three Memory Stores - type definitions
 */

export type { Episode };

/**
 * Episode with dynamic metadata fields populated at runtime.
 *
 * `memoryConfidence` is set by the recall ranking pipeline.
 * `_crossSession` is set when an episode is loaded from a different
 * session than the current one (used to filter contamination).
 *
 * NOTE: `similarity` and `sessionId` are already declared in the base
 * Episode type as required fields, so we don't re-declare them here.
 * RichEpisode inherits them.
 *
 * This is a structural-type extension - the base Episode type doesn't
 * declare these extra fields but they are added by the recall and
 * persistence layers. The cast is at the call site, not here.
 */
export interface RichEpisode extends Episode {
  memoryConfidence?: number;
  _crossSession?: boolean;
}

/** Heuristic rule - procedural knowledge derived from experience */
export interface HeuristicRule {
  id: string;
  condition: string;
  action: string;
  priority: number;
  successRate: number;
  uses: number;
  successes: number;
  lastUsed: number;
  created: number;
  /** Source: "sop" for success-derived, "principle" for failure-derived */
  ruleType?: "sop" | "principle";
}

/** Tool usage statistics per task type */
export interface ToolStat {
  tool: string;
  taskType: string;
  attempts: number;
  successes: number;
  lastAttempt: number;
  avgDuration: number;
}

/** Internal module state */
export interface MemoryStoresState {
  episodes: Episode[];
  heuristics: HeuristicRule[];
  toolStats: Map<string, ToolStat>;
  currentSessionTools: string[];
  sessionStartTime: number;
  lastSkillType: string;
  skillTransitionCount: number;
  recentErrors: string[];
  /** Current session ID - enables cross-session contamination filtering. */
  currentSessionId: string;
  /** Session-scoped recall cooldown timestamp (prevents cross-session leak). */
  lastRecallTime: number;
  /** Hashes of last-emitted semantic recall entries for deduplication. */
  lastSemanticRecallHashes: string[];
  /** Signature of last-emitted episode recall (title + episode IDs) for deduplication. */
  lastEpisodeRecallSignature: string;
  /** Recently injected recall ids and content hashes for bounded multi-hit dedupe. */
  recallDedupe?: RecallDedupeState;
  /** Completed assistant turns observed this session (dedupe near-duplicate window). */
  assistantTurns?: number;
  /** Separate cooldown timestamp for semantic recall path (avoids interfering with episode recall). */
  lastSemanticRecallTime: number;
  /**
   * Subject terms of the turn in progress, captured from the prompt at
   * `before_agent_start`. Both recall paths ask the stores what they know about
   * it; without it the query names only the tool class the work fell into.
   *
   * Optional because `heartbeat/heartbeat-scheduler/types.ts` declares its own
   * copy of this state shape (a second owner of one type), and a required field
   * here would refuse every state that module builds.
   */
  lastTurnSubject?: string[];
}
