/**
 * Opt-in switch for pi's codemode sandbox.
 *
 * pi registers its built-in `codemode` tool inactive, because nobody needs a
 * QuickJS sandbox they did not ask for. This module is the ask: it activates
 * the tool once the session starts, and while it is on braid's cold tools carry
 * `exposure: "codemode"` (see `codemodeExposure()` in
 * `lib/config/codemode-switch.ts`) - not declared to the model, still callable
 * through `ctx.executeTool()`, and recorded as nested calls on the model-issued
 * call.
 *
 * The exposure flag and this switch are one decision, so the flag reads the
 * same store the loader writes: the `codemode` key of the `braid.modules`
 * overlay. With the switch off those tools are declared exactly as before.
 *
 * The refusal list that bounds what a script may reach lives in the always-on
 * `codemode-guard` module, because it has to hold whatever activated the
 * sandbox.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../lib/core/logger.js";
import { codemodeSwitchOn } from "../../../lib/config/codemode-switch.js";
import {
  registerSessionStartHandler,
  SessionPhase,
} from "../../../lib/state/session-start-queue.js";
import { CODEMODE_TOOL } from "./script-contract.js";

const log = createLogger("codemode");

export {
  CODEMODE_TOOL,
  DENIED_SCRIPT_TOOL_PREFIXES,
  DENIED_SCRIPT_TOOLS,
  scriptCallRefusal,
  type DenyInput,
} from "./script-contract.js";

/**
 * Activate the codemode tool when the session does not hold it.
 *
 * Additive by construction: the current set is the input, so a profile, the
 * operator's `--tools`/`/tools` list or a sibling extension keeps whatever it
 * activated. Nothing is written when the registry does not hold the tool (an
 * install with pi's built-in codemode extension disabled has nothing to
 * activate) or when the active set is unreadable. Returns the names it added.
 */
export function ensureCodemodeTool(pi: ExtensionAPI): string[] {
  const active = pi.getActiveTools();
  if (!active || active.includes(CODEMODE_TOOL)) return [];
  if (!pi.getAllTools().some((tool) => tool.name === CODEMODE_TOOL)) return [];

  pi.setActiveTools([...active, CODEMODE_TOOL]);
  log.info(`[codemode] activated "${CODEMODE_TOOL}" (codemode-exposed tools need it)`);
  return [CODEMODE_TOOL];
}

/** Opt-in (module `codemode`): the sandbox tool is on, so the flip is safe. */
export function codemodeSwitchExtension(pi: ExtensionAPI): void {
  registerSessionStartHandler(
    pi,
    SessionPhase.CoreInit,
    async () => {
      ensureCodemodeTool(pi);
    },
    "codemode-switch",
  );
}

export { codemodeSwitchOn };
