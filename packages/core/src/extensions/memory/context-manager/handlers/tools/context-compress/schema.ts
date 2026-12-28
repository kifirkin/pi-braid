/**
 * Argument schema for the context_compress tool.
 */

import { Type } from "typebox";

// Schema

export const contextCompressSchema = Type.Object({
  action: Type.String({
    enum: ["compact", "archive", "deep_clean", "slide"],
    description:
      "compact = remove obsolete/duplicate entries: LLM summarization, expensive (like context_compact). " +
      "archive = compress a range of messages into a topic summary: LLM summarization of a range, expensive; needs startTag/endTag or range (like context_archive). " +
      "deep_clean = tag current position, archive everything before the tag, then compact: tag + archive + compact, all-in-one. " +
      "slide = deterministic window cut that drops entries WITHOUT an LLM summary: removes the oldest entries, keeps the recent N verbatim, no LLM, instant. " +
      "Prefer archive or compact when the dropped range needs a written summary; choose slide only for a deliberate raw cut.",
  }),
  // compact params (also used by slide)
  keep: Type.Optional(
    Type.Number({
      description:
        "Messages to preserve: action=compact (token-based LLM) or action=slide (deterministic, no LLM). Default slide: 50.",
    }),
  ),
  // archive params (original numeric range)
  startIndex: Type.Optional(
    Type.Number({
      description: "First message index to compress (auto when omitted); action=archive only.",
    }),
  ),
  endIndex: Type.Optional(
    Type.Number({
      description: "Last message index to compress (auto when omitted); action=archive only.",
    }),
  ),
  // archive params (tag-based range)
  startTag: Type.Optional(
    Type.String({
      description: "Archive start-boundary tag; overrides startIndex; action=archive only.",
    }),
  ),
  endTag: Type.Optional(
    Type.String({
      description: "Archive end-boundary tag; overrides endIndex; action=archive only.",
    }),
  ),
  beforeTag: Type.Optional(
    Type.String({
      description:
        "Archive all entries before this tag; equals startTag+endIndex; action=archive only.",
    }),
  ),
  // percentage-based range,
  range: Type.Optional(
    Type.String({
      description:
        'Percent of session to archive (e.g. "80%"); overrides startIndex/endIndex; action=archive only.',
    }),
  ),
  // keep-recent-turns shortcut,
  keepRecentTurns: Type.Optional(
    Type.Number({
      description:
        "Keep last N user turns, archive the rest; overrides startIndex/endIndex; action=archive only.",
    }),
  ),
  // archive params (shared)
  topic: Type.Optional(
    Type.String({
      description: "Topic label; required for action=archive and action=deep_clean.",
    }),
  ),
  summary: Type.Optional(
    Type.String({
      description:
        "Summary of what was accomplished; required for archive/deep_clean. Use explicit speaker labels to prevent misattribution.",
    }),
  ),
  // deep_clean params
  tagName: Type.Optional(
    Type.String({
      description: "Tag to create at current position; deep_clean only. Default: 'before-cleanup'.",
    }),
  ),
});
