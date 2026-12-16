// Memory tool parameter schema: the nine-action enum and the per-action
// arguments, shared by the tool entry and the handler modules.

import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { Static } from "typebox";

export const memoryToolParameters = Type.Object({
  action: StringEnum(
    [
      // recall (semantic memory)
      "recall_search",
      "recall_list",
      "recall_get",
      // episodes (episodic case-based memory)
      "episodes_search",
      "episodes_list",
      "episodes_add",
      // heuristics (procedural rules)
      "heuristics_list",
      "heuristics_add",
      "heuristics_evolve",
    ],
    {
      description:
        "Action: recall_search/list/get, episodes_search/list/add, heuristics_list/add/evolve",
    },
  ),

  // recall_search params
  query: Type.Optional(
    Type.String({ description: "What to search for (recall_search, episodes_search)" }),
  ),
  memoryType: Type.Optional(
    StringEnum(
      [
        "insight",
        "pattern",
        "preference",
        "goal",
        "error",
        "episodic",
        "semantic",
        "procedural",
        "all",
      ],
      { description: "Memory type filter (recall_search)" },
    ),
  ),
  tags: Type.Optional(Type.Array(Type.String(), { description: "Tag filter (recall_search)" })),
  projectScope: Type.Optional(
    StringEnum(["current", "all"], {
      description: "Project scope: 'current' (default) = this project only, 'all' = all projects.",
    }),
  ),
  since: Type.Optional(
    Type.String({
      description: "ISO-8601 or relative (e.g. '7d'); only memories stored after this time.",
    }),
  ),
  until: Type.Optional(
    Type.String({
      description: "ISO-8601 or relative (e.g. '7d'); only memories stored before this time.",
    }),
  ),

  // recall_list params
  full: Type.Optional(
    Type.Boolean({ description: "Show full details including timestamps (recall_list)" }),
  ),

  // recall_get params
  id: Type.Optional(Type.String({ description: "Memory ID to retrieve (recall_get)" })),

  // common limit
  limit: Type.Optional(
    Type.Number({
      default: 5,
      description: "Max results (recall_search default 5; recall_list 20; episodes_search 3)",
    }),
  ),

  // episodes_add params
  task: Type.Optional(Type.String({ description: "Task description (episodes_add)" })),
  solution: Type.Optional(Type.String({ description: "Solution description (episodes_add)" })),
  outcome: Type.Optional(
    StringEnum(["success", "failure", "partial"], {
      description: "Outcome of the task (episodes_add)",
    }),
  ),

  // heuristics_list params
  context: Type.Optional(
    Type.String({
      description:
        "Rule-matching context; if omitted, all prioritized rules return (heuristics_list)",
    }),
  ),

  // heuristics_add params
  condition: Type.Optional(Type.String({ description: "Rule condition pattern (heuristics_add)" })),
  action_text: Type.Optional(
    Type.String({ description: "Rule action description (heuristics_add)" }),
  ),

  // heuristics_evolve params
  rule_id: Type.Optional(Type.String({ description: "Rule ID to evolve (heuristics_evolve)" })),
  success: Type.Optional(
    Type.Boolean({
      description: "Whether the rule application succeeded (heuristics_evolve)",
    }),
  ),
});

export type MemoryToolParams = Static<typeof memoryToolParameters>;
