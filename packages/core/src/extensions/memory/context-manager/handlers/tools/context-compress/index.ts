/**
 * context_compress folder facade: re-exports the public surface of the split
 * context_compress tool modules from one path.
 */

export {
  DEGRADED_DEFERRAL_MS,
  formatPendingCompactionsLine,
  hasPendingLlmCompaction,
  readPendingCompactions,
  scheduleDegradedCompact,
} from "./batch-settle.js";
export { maybeArmAutoCompaction, resolveAutoSlideKeep } from "./auto-arm.js";
export { contextCompressSchema } from "./schema.js";
export { registerContextCompress } from "./register.js";
