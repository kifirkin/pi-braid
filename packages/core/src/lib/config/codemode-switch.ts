/**
 * The codemode switch, as one question any layer can ask.
 *
 * braid's codemode rung is one decision with two effects: the module `codemode`
 * is loaded (which activates pi's sandbox tool at session start, see
 * `extensions/core/codemode`), and the tools braid exposes only to scripts ask
 * `codemodeExposure()` for their `exposure` value instead of hardcoding it.
 * Two independent answers would drift - a loaded switch next to tools that are
 * still declared, or cold tools next to a sandbox nobody turned on - so both
 * read the resolution the loader already made, published before any extension
 * factory runs.
 *
 * The read goes through a process-global slot, not a module binding: a real
 * install loads braid from its TypeScript source while `pi-braid/lib`
 * resolves to the compiled dist, so the loader and a consumer (contrib's
 * design tools) can be two module instances. See `state/global-state.ts`.
 *
 * Absent resolution means off. The only way a tool exposes itself to scripts
 * is a loader that said so; a unit test that creates a tool descriptor without
 * a session gets today's surface, not a half-enabled one.
 */

import { getPublishedModuleResolution } from "../state/global-state.js";

/** The manifest id that turns the rung on. */
export const CODEMODE_MODULE = "codemode";

/** The `exposure` value a cold-but-scriptable tool carries. */
export type CodemodeExposure = "codemode" | "direct";

/** Whether the loader resolved the codemode module for this process. */
export function codemodeSwitchOn(): boolean {
  return getPublishedModuleResolution()?.has(CODEMODE_MODULE) ?? false;
}

/** `"codemode"` while the switch is on, `"direct"` (pi's default) while it is off. */
export function codemodeExposure(): CodemodeExposure {
  return codemodeSwitchOn() ? "codemode" : "direct";
}
