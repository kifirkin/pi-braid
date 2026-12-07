/**
 * Evolver Module - mines session failure signatures into weakness clusters.
 *
 * After sufficient turns, collects the session's failure signatures and, when
 * enough have accumulated, mines them into clusters and whispers the summary.
 * It does not touch the procedural store: no code path records which rule was
 * applied or whether it worked, so boosting or penalizing a rule's priority
 * here would be a change read from no evidence; evolveHeuristic already
 * derives priority from an attested outcome.
 */

import type { CognitiveModule } from "../types.js";
import { createLogger } from "../../../../lib/core/logger.js";
import { isDegraded } from "../../../../lib/detection/degradation-detector.js";
import {
  collectAllFailureSignatures,
  getHarnessState,
  mineWeaknesses,
  summarizeClusters,
} from "../../../../lib/harness/index.js";

const log = createLogger("heartbeat:evolver");

export const evolverModule: CognitiveModule = {
  name: "evolver",
  description: "Mines session failure signatures into weakness clusters",
  priority: 0.3,

  shouldActivate(context): boolean {
    const lastEvolve = context.lastActivation.get("evolver") ?? 0;
    if (context.turnCount >= 30 && lastEvolve === 0) return true;
    if (lastEvolve === 0 && isDegraded(context.ctx) && context.turnCount >= 10) return true;
    return false;
  },

  async activate(context): Promise<void> {
    // Self-Harness: Collect failure signatures, mine weaknesses
    collectAllFailureSignatures(context.ctx);
    const harnessState = getHarnessState(context.ctx);

    if (harnessState.totalCollected > 0 && context.turnCount - harnessState.lastMiningTurn >= 20) {
      const clusters = mineWeaknesses(harnessState.signatures, context.turnCount);
      harnessState.clusters = clusters;
      harnessState.lastMiningTurn = context.turnCount;
      harnessState.hasMined = true;

      const summary = summarizeClusters(clusters);
      const actionableCount = clusters.filter((c) => c.severity >= 0.5).length;

      log.info(
        `Weakness mining: ${clusters.length} clusters, ${actionableCount} actionable ` +
          `(${harnessState.totalCollected} total signatures)`,
      );

      context.whisper(summary, { category: "cognitive" });
    }

    log.info(
      `Evolver: archived session (${context.turnCount} turns, ` +
        `${harnessState.totalCollected} failure signatures collected)`,
    );

    context.whisper(
      `Meta-learning: session archived. ` +
        `${harnessState.totalCollected} failure signatures. ${harnessState.clusters.length} weakness clusters.`,
      { category: "cognitive" },
    );
  },
};
