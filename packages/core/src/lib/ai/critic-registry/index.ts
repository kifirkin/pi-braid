/**
 * Critic Registry parts index - combines the critic groups into the single
 * CRITICS catalog, preserving the original key order.
 */

import { claimCritics } from "./claims.js";
import { qualityCritics } from "./quality.js";
import { signalsCritics } from "./signals.js";
import { topicCritics } from "./topic.js";

export { claimCritics, qualityCritics, signalsCritics, topicCritics };
export type { CriticDef } from "./types.js";

export const CRITICS = {
  ...topicCritics,
  ...claimCritics,
  ...qualityCritics,
  ...signalsCritics,
} as const;
