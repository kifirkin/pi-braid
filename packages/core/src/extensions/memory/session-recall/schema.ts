/**
 * The `session` tool's parameter schema and the optional-limit reader the
 * limit-taking actions share.
 */

import { Type } from "typebox";

// Schemas

export const sessionSchema = Type.Object({
  action: Type.Union(
    [
      Type.Literal("search"),
      Type.Literal("ask"),
      Type.Literal("query"),
      Type.Literal("batch"),
      Type.Literal("stats"),
      Type.Literal("analyze"),
      Type.Literal("context"),
    ],
    {
      description: "Action: search | ask | query | batch | stats | analyze | context",
    },
  ),
  // search/ask
  query: Type.Optional(
    Type.String({
      description:
        "Search terms, space-separated; a file matching any term is returned and files carrying the whole phrase rank first. action=search. " +
        "For action=ask, the question in words: it is scored against the corpus index of user turns and the top turns are cited. " +
        "An answer whose index is behind leads with that drift, and past the bound it refuses and names the rebuild command instead of ranking a corpus it does not have.",
    }),
  ),
  // query-only
  sessionPath: Type.Optional(
    Type.String({ description: "Full path to .jsonl session file (action=query)" }),
  ),
  question: Type.Optional(
    Type.String({ description: "What to ask about the session (action=query)" }),
  ),
  // analyze-only
  sessionPaths: Type.Optional(
    Type.Array(Type.String(), { description: "Session file paths to analyze (action=analyze)" }),
  ),
  sample: Type.Optional(
    Type.Number({
      description: "Max sessions to sample when analyzing (action=analyze, default: all)",
    }),
  ),
  // batch-only
  pattern: Type.Optional(
    Type.String({ description: "Pattern to search for across all sessions (action=batch)" }),
  ),
  project: Type.Optional(
    Type.String({
      description:
        "Filter by project directory (default: current cwd). Use 'all' for all projects.",
    }),
  ),
  since: Type.Optional(
    Type.String({ description: "Only include sessions since this date (YYYY-MM-DD). Optional." }),
  ),
  until: Type.Optional(
    Type.String({ description: "Only include sessions until this date (YYYY-MM-DD). Optional." }),
  ),
  limit: Type.Optional(Type.Number({ description: "Max sessions in output (default: 10)" })),
});

/**
 * Read an optional session limit. Argument validation converts a blank string
 * to 0 for `Type.Optional(Type.Number())` and the converted value passes, so
 * the handler cannot tell a blank from a typed 0. 0 used to select the
 * documented "all sessions" mode, which a blank then triggered silently; a
 * deliberate 0 is indistinguishable from a blank after conversion, so the
 * documented default is the safe reading and the unbounded mode is no longer
 * reachable through this selector.
 */
export function positiveLimit(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}
