/**
 * Always on: a codemode script reaches nothing the model may not hand it.
 *
 * This half of the codemode wiring holds whether braid activated the sandbox
 * or pi did - an MCP server with `codemode` exposure activates it from the MCP
 * extension, and the operator's `--tools`/`defaultTools` can name it - so the
 * rule lives in an always-on module rather than in the switch that turns the
 * sandbox on. The switch itself is `core/codemode/index.ts`; the rules are
 * `core/codemode/script-contract.ts`.
 *
 * Why the deny list is a `tool_call` hook and not an exposure value: exposure
 * cannot express "declared to the model, unreachable from a script" - its
 * values are direct, model-only, codemode, deferred and hidden, and `hidden`
 * removes the tool from the model too. `ToolDefinition.reachesTools` is
 * advisory metadata: pi reads it so a provider of late-registering tools (MCP)
 * can finish before the call runs, not to bound what a script may call. The
 * enforced seam is the documented blocker, a `tool_call` handler returning
 * `{ block: true }`, on an event whose `parentToolCallId` names the call that
 * issued the nested one.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../lib/core/logger.js";
import { TOOL_CALL } from "../../../lib/core/event-names.js";
import { getExtensionState } from "../../../lib/state/extension-state.js";
import { CODEMODE_TOOL, scriptCallRefusal, type DenyInput } from "../codemode/script-contract.js";
import { scriptCallPolicyRefusal } from "../../../lib/config/script-call-policy.js";

const log = createLogger("codemode");

/** Per-session ids of the model-issued calls that ran a codemode script. */
function createScriptRoots(): Set<string> {
  return new Set<string>();
}

/** Always on: a script reaches nothing the model may not hand it. */
export function codemodeGuardExtension(pi: ExtensionAPI): void {
  pi.on(TOOL_CALL, (event, ctx: ExtensionContext) => {
    const parentId = (event as { parentToolCallId?: string }).parentToolCallId;
    const roots = getExtensionState(ctx, "codemode-script-roots", createScriptRoots);

    // A model-issued codemode call: remember its id so the calls it makes are
    // recognisable as script calls. Nested ids are `<root>/<n>`, so the first
    // segment of a parent id is the model-issued call.
    if (event.toolName === CODEMODE_TOOL && !parentId) {
      roots.add(event.toolCallId);
      return undefined;
    }
    if (!parentId) return undefined;

    const root = parentId.split("/")[0];
    if (!roots.has(root)) return undefined;

    const input = event.input as DenyInput;
    const refusal =
      scriptCallRefusal(event.toolName, input) ?? scriptCallPolicyRefusal(event.toolName, input);
    if (!refusal) return undefined;
    log.info(`[codemode] refused script call to "${event.toolName}"`);

    return { block: true, reason: refusal };
  });
}
