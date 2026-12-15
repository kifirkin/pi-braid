/**
 * Tool parameter schema for the codebase tool.
 */

import { Type } from "typebox";
import { DEFAULT_MAX_DEPTH, MAX_MAX_DEPTH } from "./tool-inputs.js";

export const codebaseSchema = Type.Object({
  action: Type.Union(
    [Type.Literal("tree"), Type.Literal("graph"), Type.Literal("impact")],
    {
      default: "tree",
      description:
        "tree = directory structure with stats; " +
        "graph = dependency analysis (dead-ends, orphans, hubs, cycles); " +
        "impact = what breaks if a given file changes (requires file).",
    },
  ),
  path: Type.Optional(Type.String({ description: "Repo root (default: cwd)" })),
  file: Type.Optional(
    Type.String({
      description:
        "File path for `impact` action (relative to repo root, default: cwd)",
    }),
  ),

  // tree-only
  maxDepth: Type.Optional(
    Type.Integer({
      description: `Maximum depth (default ${DEFAULT_MAX_DEPTH}, max ${MAX_MAX_DEPTH})`,
    }),
  ),
  exclude: Type.Optional(
    Type.Array(Type.String(), { description: "Patterns to exclude" }),
  ),
  showStats: Type.Optional(
    Type.Boolean({
      description: "Show file sizes and line counts (default: true)",
    }),
  ),
  compact: Type.Optional(
    Type.Boolean({
      description:
        "Compact single-line output (tree action only, default: false)",
    }),
  ),

  // graph-only
  find: Type.Optional(
    Type.Union(
      [
        Type.Literal("dead-ends"),
        Type.Literal("orphans"),
        Type.Literal("hubs"),
        Type.Literal("cycles"),
        Type.Literal("all"),
      ],
      { description: "What to find (graph action only, default: all)" },
    ),
  ),
});
