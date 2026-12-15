/**
 * context_compress - Free up context space by compaction, archiving, or deep-clean.
 *
 * One tool for context_compact, context_archive, context_prune, and the
 * tag-based/percentage/keepRecentTurns range params.
 *
 * Capabilities:
 *   - Tag-based archive range (startTag / endTag / beforeTag)
 *   - Percentage-based range (range: "80%")
 *   - Keep-recent-turns shortcut (keepRecentTurns: 20)
 *   - Token-savings feedback after archive
 *   - "deep_clean" meta-action: tag + archive + compact in one call
 */

export * from "./context-compress/index.js";
