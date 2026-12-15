/**
 * One whisper envelope per tick for context-lifecycle: ordering the admitted
 * proposals, merging them into one body, and emitting the single persisted
 * custom message entry with its envelope and end-marker.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../lib/core/logger.js";
import { applyWhisperEnvelope } from "../../../lib/utils/whisper-format.js";
import { getCachedSessionManager } from "../../../lib/state/extension-state.js";
import { state } from "./state.js";
import { PROPOSAL_CUSTOM_TYPE, type ContextProposal } from "./types.js";
import { proposalKeyFor } from "./helpers.js";

const log = createLogger("context-lifecycle");

// One whisper envelope per tick.
// A tick's proposals leave as ONE body: distinct policies fire on the same
// observation (the token ladder raises soft + advisory together; the density
// signals raise a decision count beside a duplicate count), and delivered one
// envelope per policy the agent reads two events where the system observed
// one. The budget is the size a merged body may reach before its tail clauses
// lose their detail: the longest shipped proposal body measures 205 chars
// (tokens-warning at a 1M window), so 600 carries any two whole bodies and
// their clauses, and past that the tail names the action without the number.
const PROPOSAL_MERGE_BUDGET_CHARS = 600;

// One envelope per tick

/** A proposal admitted this tick, with the number that orders the merged body. */
export interface AdmittedProposal {
  proposal: ContextProposal;
  /** Policy priority (higher leads): the merged body opens with the highest. */
  policyPriority: number;
}

/**
 * A stored proposal record plus the siblings a merged entry carried.
 *
 * `details` is read back as a single ContextProposal (readProposalsFromSession,
 * the proposals tool, the outcome pass), so the lead owns the record and the
 * other proposals ride in this field rather than in a second entry.
 */
interface MergedProposalRecord extends ContextProposal {
  merged_proposals?: ContextProposal[];
}

/** The other proposals a merged entry carries, or [] for a single one. */
export function mergedSiblingsOf(details: unknown): ContextProposal[] {
  const merged = (details as { merged_proposals?: unknown } | null | undefined)?.merged_proposals;
  return Array.isArray(merged) ? (merged as ContextProposal[]) : [];
}

interface OrderedProposal {
  proposal: ContextProposal;
  key: string;
}

/**
 * Order the tick's admissions for one body: highest policy priority leads, and
 * one clause per suggestion class, so a class two policies describe cannot
 * appear twice in one delivery.
 */
function orderTickProposals(admitted: readonly AdmittedProposal[]): OrderedProposal[] {
  const ordered = new Map<string, OrderedProposal>();
  for (const item of [...admitted].sort((a, b) => b.policyPriority - a.policyPriority)) {
    const key = proposalKeyFor(item.proposal.message, item.proposal.suggested_action);
    if (!ordered.has(key)) ordered.set(key, { proposal: item.proposal, key });
  }
  return [...ordered.values()];
}

/**
 * Render the tick's proposals as ONE body.
 *
 * The lead proposal goes out whole. Each later one follows as its own clause,
 * keeping the action and the number its policy measured. Past
 * PROPOSAL_MERGE_BUDGET_CHARS the lead still goes out whole and the tail
 * degrades to the action it would have demanded: a clause that cannot fit
 * loses its detail, never the proposal.
 *
 * A one-proposal tick renders byte-identically to the pre-merge body
 * (`Context Suggestion: <message>`).
 */
function renderTickProposalBody(ordered: readonly OrderedProposal[]): string {
  const [lead, ...rest] = ordered;
  let body = `Context Suggestion: ${lead.proposal.message}`;
  const actionOnly: string[] = [];
  for (const item of rest) {
    const clause = `\nAlso raised this tick: ${item.proposal.message}`;
    if (body.length + clause.length <= PROPOSAL_MERGE_BUDGET_CHARS) {
      body += clause;
    } else {
      const action = item.proposal.suggested_action ?? item.proposal.policy_id;
      if (!actionOnly.includes(action)) actionOnly.push(action);
    }
  }
  if (actionOnly.length > 0) {
    body += `\nAlso raised this tick, action only: ${actionOnly.join(", ")}`;
  }
  return body;
}

/**
 * Emit the tick's proposals: one envelope, one entry, one end-marker.
 *
 * appendCustomMessageEntry bypasses the sendTrackedMessage trunk, so the
 * universal whisper envelope + [braid-whisper-end] marker are applied here --
 * this is the sole call site for that channel. The end-marker is essential
 * because the proposal is persisted as a custom_message entry and replayed
 * into agent context on session resume/compaction: without it the agent has no
 * unambiguous boundary for the suggestion body.
 */
export function emitTickProposals(
  ctx: ExtensionContext,
  admitted: readonly AdmittedProposal[],
): void {
  const ordered = orderTickProposals(admitted);
  if (ordered.length === 0) return;

  const lead = ordered[0].proposal;
  const sm = getCachedSessionManager(ctx) as
    | {
        appendCustomMessageEntry?: (
          type: string,
          entry: unknown,
          persistent: boolean,
          meta: unknown,
        ) => void;
      }
    | undefined;
  const proposalContent: { type: "text"; text: string }[] = [
    { type: "text" as const, text: renderTickProposalBody(ordered) },
  ];
  // The envelope source was "memory/context-lifecycle",
  // whose first segment maps to `[braid-whisper - memory]` — misattributing
  // these context-lifecycle proposal bodies to the memory family (114
  // measured deliveries). The source must be the TRUE family, so the
  // envelope says context-lifecycle.
  applyWhisperEnvelope(proposalContent, "context-lifecycle/proposal");
  // A custom message rendered into an exported session prints its content
  // as JSON when the content is an array of parts (pi-core's export template
  // falls back to JSON.stringify for a non-string). The proposal is text, so
  // it is stored as text: one string, envelope first and marker last, which
  // is also what the agent reads on resume.
  const record: MergedProposalRecord = {
    ...lead,
    ...(ordered.length > 1 ? { merged_proposals: ordered.slice(1).map((o) => o.proposal) } : {}),
  };
  sm?.appendCustomMessageEntry?.(
    PROPOSAL_CUSTOM_TYPE,
    proposalContent.map((part) => part.text).join("\n"),
    true,
    record,
  );
  // Record every delivered suggestion class so a repeat re-fire is suppressed
  // while this one is still actionable (gate + dedupe rely on this map). A
  // class whose clause was merged into the body was delivered all the same.
  const now = Date.now();
  for (const { key } of ordered) state(ctx).proposalKeys.set(key, now);
  log.debug(
    `Created proposal${ordered.length > 1 ? ` (${ordered.length} merged)` : ""}: ${lead.id}`,
  );
}
