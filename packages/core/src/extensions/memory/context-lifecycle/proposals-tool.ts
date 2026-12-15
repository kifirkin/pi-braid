/**
 * The context_proposals tool: list, approve, reject, snapshots, and stats over
 * the session's persisted context-lifecycle records.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
  AgentToolResult,
  AgentToolUpdateCallback,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import { state } from "./state.js";
import {
  formatDuration,
  getAllEntries,
  proposalKeyFor,
  readProposalsFromSession,
  readSnapshotsFromSession,
} from "./helpers.js";
import { mergedSiblingsOf } from "./tick-merge.js";

// Schema

const contextProposalsSchema = Type.Object({
  action: StringEnum(["list", "approve", "reject", "snapshots", "stats"]),
  id: Type.Optional(Type.String({ description: "Proposal ID to approve/reject" })),
});

export function registerProposalsTool(pi: ExtensionAPI): void {
  // Proposals Tool
  pi.registerTool({
    name: "context_proposals",
    exposure: "deferred",
    label: "Context Proposals",
    promptSnippet: "View and manage auto-generated context proposals",
    description:
      "List, approve, or reject auto-generated context proposals (pending compaction/archive suggestions).",
    parameters: contextProposalsSchema,
    execute: async (
      _toolCallId: string,
      params: Static<typeof contextProposalsSchema>,
      _signal: AbortSignal | undefined,
      _onUpdate: AgentToolUpdateCallback<unknown> | undefined,
      ctx: ExtensionContext,
    ): Promise<AgentToolResult<unknown>> => {
      const entries = getAllEntries(ctx) as SessionEntry[];
      const proposals = readProposalsFromSession(entries);
      const pending = proposals.filter((p) => !p.resolution);
      const snapshots = readSnapshotsFromSession(entries);

      switch (params.action) {
        case "list": {
          if (pending.length === 0) {
            return {
              content: [{ type: "text" as const, text: "[v] No pending proposals." }],
              details: { pending: 0 },
            };
          }

          const lines = pending.map((p) => {
            const age = Date.now() - p.created_at;
            const icon =
              p.priority === "high" ? "[high]" : p.priority === "medium" ? "[med]" : "[low]";
            return `${icon} **${p.id}** (${p.priority}) ${p.message}\n  └─ ${formatDuration(age)} ago`;
          });

          return {
            content: [
              {
                type: "text" as const,
                text: `## Pending Proposals (${pending.length})\n\n${lines.join("\n\n")}\n\nApprove or reject one with action="approve" / action="reject" and id="<id>", or run the tool a proposal suggests.`,
              },
            ],
            details: { pending: pending.length, proposals },
          };
        }

        case "approve": {
          const id = params.id;
          if (!id) {
            return {
              content: [{ type: "text" as const, text: "Proposal ID required." }],
              details: { error: "missing_id" },
            };
          }

          const proposal = pending.find((p) => p.id === id);
          if (!proposal) {
            return {
              content: [{ type: "text" as const, text: `Proposal ${id} not found.` }],
              details: { error: "not_found" },
            };
          }

          proposal.resolution = "approved";
          proposal.resolved_at = Date.now();
          state(ctx).proposalsByEntryId.set(id, proposal);

          state(ctx).outcomes.push({
            proposalId: id,
            resolution: "approved",
            turnsToResolve: state(ctx).turnCount - proposal.turn,
            timestamp: Date.now(),
          });

          return {
            content: [
              { type: "text" as const, text: `[v] Approved **${id}**: ${proposal.message}` },
            ],
            details: {
              approved: id,
              proposal,
            },
          };
        }

        case "reject": {
          const id = params.id;
          if (!id) {
            return {
              content: [{ type: "text" as const, text: "Proposal ID required." }],
              details: { error: "missing_id" },
            };
          }

          const proposal = pending.find((p) => p.id === id);
          if (!proposal) {
            return {
              content: [{ type: "text" as const, text: `Proposal ${id} not found.` }],
              details: { error: "not_found" },
            };
          }

          proposal.resolution = "rejected";
          proposal.resolved_at = Date.now();
          state(ctx).proposalsByEntryId.set(id, proposal);

          state(ctx).outcomes.push({
            proposalId: id,
            resolution: "rejected",
            turnsToResolve: state(ctx).turnCount - proposal.turn,
            timestamp: Date.now(),
          });

          // Remember that this suggestion class was declined
          // so the real-need gate backs off re-proposing it for the rest of
          // the session. A merged entry named more than one class: rejecting
          // the body declines every class it carried, and the siblings close
          // with it rather than ageing into an implicit approval instead.
          for (const one of [proposal, ...mergedSiblingsOf(proposal)]) {
            state(ctx).declinedKeys.add(proposalKeyFor(one.message, one.suggested_action));
          }
          for (const sibling of mergedSiblingsOf(proposal)) {
            if (sibling.resolution) continue;
            sibling.resolution = "rejected";
            sibling.resolved_at = Date.now();
            state(ctx).outcomes.push({
              proposalId: sibling.id,
              resolution: "rejected",
              turnsToResolve: state(ctx).turnCount - sibling.turn,
              timestamp: Date.now(),
            });
          }

          return {
            content: [{ type: "text" as const, text: `[x] Rejected **${id}**.` }],
            details: { rejected: id },
          };
        }

        case "snapshots": {
          if (snapshots.length === 0) {
            return {
              content: [{ type: "text" as const, text: "No snapshots available." }],
              details: { count: 0 },
            };
          }

          const lines = snapshots.slice(0, 10).map((s) => {
            const expiresIn = s.expires_at - Date.now();
            return `- **${s.id}** (turn ${s.turn}) ${s.reason} | expires in ${formatDuration(expiresIn)}`;
          });

          return {
            content: [
              {
                type: "text" as const,
                text: `## Snapshots (${snapshots.length})\n\n${lines.join("\n\n")}`,
              },
            ],
            details: { count: snapshots.length, snapshots },
          };
        }

        case "stats": {
          // Policies, governance, topicHistory come
          // from the per-session state via state(ctx).policyEngine /
          // state(ctx).detector. Each session sees its own engine.
          const ctxState = state(ctx);
          const policies = ctxState.policyEngine.policies;
          const governance = ctxState.policyEngine.governance;

          const total = ctxState.outcomes.length;
          const approved = ctxState.outcomes.filter(
            (o) => o.resolution === "approved" || o.resolution === "implicit_approved",
          ).length;
          const avgTurns =
            total > 0 ? ctxState.outcomes.reduce((sum, o) => sum + o.turnsToResolve, 0) / total : 0;

          return {
            content: [
              {
                type: "text" as const,
                text: [
                  "## S-MMU Statistics",
                  `**Session:** ${ctxState.turnCount} turns | ${formatDuration(Date.now() - ctxState.sessionStartMs)}`,
                  `**Proposals:** ${pending.length} pending, ${proposals.filter((p) => p.resolution).length} resolved`,
                  `**Outcomes:** ${approved}/${total} approved (${avgTurns.toFixed(1)} turns avg)`,
                  `**Policies:** ${policies.length} active`,
                  `**Governance:** ${governance.length} constraints`,
                  "",
                  "### Topic History",
                  ...ctxState.detector.topicHistory
                    .slice(-5)
                    .map((h) => `- Turn ${h.turn}: ${h.topic}`),
                ].join("\n"),
              },
            ],
            details: {
              turns: ctxState.turnCount,
              proposals,
              outcomes: ctxState.outcomes,
              policies,
              governance,
              topicHistory: ctxState.detector.topicHistory,
            },
          };
        }

        default:
          return {
            content: [{ type: "text" as const, text: `Unknown action: ${params.action}` }],
            details: { error: "unknown_action" },
          };
      }
    },
  });
}
