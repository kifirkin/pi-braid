/**
 * The `context` action of the `session` tool: the cross-session context-adoption
 * aggregate.
 */

import { asyncExists } from "../../../lib/utils/async-fs.js";
import { getSessionsDir } from "./search.js";
import { aggregateContextAdoption, formatContextAggregate } from "./context-aggregate.js";
import { positiveLimit } from "./schema.js";

export async function runContextAction(params: any, _ctx: any): Promise<any> {
  const sessionsDir = getSessionsDir(_ctx);
  if (!(await asyncExists(sessionsDir))) {
    return {
      content: [{ type: "text" as const, text: "No sessions directory found." }],
      details: { error: true, action: "context" },
    };
  }
  const aggregate = await aggregateContextAdoption(sessionsDir, {
    since: params.since,
    until: params.until,
    project: params.project === "all" ? null : (params.project ?? null),
    maxFiles: positiveLimit(params.limit),
  });
  return {
    content: [{ type: "text" as const, text: formatContextAggregate(aggregate) }],
    details: {
      action: "context",
      ...aggregate,
    },
  };
}
