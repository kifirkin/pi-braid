/**
 * Shared global state utilities for pi-braid.
 *
 * Module-level state shared between extensions that can't use
 * getExtensionState() because they span separate extension contexts.
 *
 * IMPORTANT: These should only be used when module-level state won't work.
 * Prefer getExtensionState() for per-session state. Slots that must be
 * visible across module instances (src-tree vs compiled-dist imports) use
 * globalThis keys instead - see CUSTOM_MODEL_KEYS_KEY in
 * ./global-state-slots.ts for the cross-bundle hazard.
 *
 * Entry point: importers keep this path; each export lives in one sibling:
 *   ./global-state-slots.ts          defineSlot-declared cross-bundle slots
 *   ./global-state-process.ts        in-process `let` state + accessors
 *   ./global-state-seams.ts          cross-package globalThis seams
 *   ./global-state-bridges.ts        ring feedback, offload runner, ctx, aux latch
 *   ./global-state-discoverability.ts discoverability and shown-signal dedup
 */

export * from "./global-state-slots.js";
export * from "./global-state-process.js";
export * from "./global-state-seams.js";
export * from "./global-state-bridges.js";
export * from "./global-state-discoverability.js";
