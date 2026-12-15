/**
 * Cross-bundle slots declared with defineSlot(): custom model keys, the
 * loader's module resolution, the launch role, and per-domain script-call
 * refusals. Each value must be visible across the src-tree and compiled-dist
 * module instances in one process. Re-exported by ./global-state.ts.
 */

import { defineSlot, describeValue, type SlotRefusal } from "./slot.js";

// globalThis (not a module-level let/const) because the polyfill extension is
// loaded from the TS SOURCE tree (src/extensions/core/polyfill/index.ts →
// src/lib/state/global-state.ts) while contrib's model-resolver imports the
// compiled DIST (dist/lib/state/global-state.js via the pi-braid/lib export).
// That yields TWO module instances of this file in one process; a module-level
// Map would be populated by the src instance and read (empty) by the dist
// instance, so the role setting would read as unset and resolution would fall
// away from it (first-available is where the MiniMax 429 lived). Same
// cross-bundle hazard as KEY_RING_FEEDBACK_KEY in ./global-state-bridges.ts;
// the slot must also survive /reload.
const customModelKeysSlot = defineSlot<Map<string, CustomModelKeyValue>>({
  key: "__braid_custom_model_keys",
  version: 1,
  owner: "packages/core/src/extensions/core/polyfill/index.ts",
  parse: parseCustomModelKeys,
});

export const CUSTOM_MODEL_KEYS_KEY = customModelKeysSlot.key;

/**
 * The module ids the loader resolved for this process.
 *
 * Read through `config/codemode-switch.ts` by whatever needs the same answer
 * the loader used (a tool's `exposure`, contrib's `/tools` restore). A
 * process-global because the loader and a consumer can be two module
 * instances: braid runs from its source tree while `pi-braid/lib` resolves to
 * the compiled dist. Absent means "no loader resolved this process", which
 * reads as off rather than as a guess.
 */
const moduleResolutionSlot = defineSlot<Set<string>>({
  key: "__braid_module_resolution",
  version: 1,
  owner: "packages/core/src/loader/loader.ts",
  parse: (value) =>
    value instanceof Set && [...value].every((id) => typeof id === "string" && id.length > 0)
      ? (value as Set<string>)
      : { refuse: `expected a Set of module ids, found ${describeValue(value)}` },
});

/** Publish the loader's resolution. Called once per load, before any factory runs. */
export function publishModuleResolution(ids: readonly string[]): void {
  moduleResolutionSlot.set(new Set(ids));
}

/** The published resolution, or undefined when no loader has resolved this process. */
export function getPublishedModuleResolution(): ReadonlySet<string> | undefined {
  return moduleResolutionSlot.tryGet();
}

/**
 * The launch-time session role, published by the extension that owns the
 * launch marker.
 *
 * The role marker belongs to the layer that exports it into a session's
 * environment, which is where the value is spelled; the tool-profile owner
 * reads it to pick a role's tool family and never names a role literal
 * itself. A process-global for the same
 * cross-bundle reason as the module resolution above. Absent reads as the
 * default role, not as a guess.
 */
const sessionRoleSlot = defineSlot<string>({
  key: "__braid_session_role",
  version: 1,
  owner: "the launch-marker publisher",
  parse: (value) =>
    typeof value === "string" && value.length > 0
      ? value
      : { refuse: `expected a non-empty role string, found ${describeValue(value)}` },
});

/** Publish the role the process was launched in. */
export function publishSessionRole(role: string): void {
  sessionRoleSlot.set(role);
}

/** The published role, or undefined when nothing published one. */
export function getPublishedSessionRole(): string | undefined {
  return sessionRoleSlot.tryGet();
}

/**
 * Refusals a domain registers for its own tool, keyed by tool name.
 *
 * The codemode guard is generic: it names capabilities (shells, outbound
 * families, repository writes) and asks this map for everything else, so an
 * action vocabulary stays beside the actions it describes. Read through
 * `config/script-call-policy.ts`.
 */
type ScriptCallRefusalFn = (input: Record<string, unknown> | undefined) => string | undefined;

const scriptCallPoliciesSlot = defineSlot<ReadonlyMap<string, ScriptCallRefusalFn>>({
  key: "__braid_script_call_policies",
  version: 1,
  owner: "packages/core/src/lib/config/script-call-policy.ts",
  parse: (value) =>
    value instanceof Map &&
    [...value].every(([tool, refusal]) => typeof tool === "string" && typeof refusal === "function")
      ? (value as ReadonlyMap<string, ScriptCallRefusalFn>)
      : {
          refuse: `expected a Map of tool name to refusal function, found ${describeValue(value)}`,
        },
});

/** The registered per-tool refusals; empty when no domain has registered one. */
export function getScriptCallPolicies(): ReadonlyMap<string, ScriptCallRefusalFn> {
  return scriptCallPoliciesSlot.tryGet() ?? new Map();
}

/** Replace the registry (copy-on-write; the caller builds the new map). */
export function setScriptCallPolicies(policies: ReadonlyMap<string, ScriptCallRefusalFn>): void {
  scriptCallPoliciesSlot.set(policies);
}

/**
 * A custom model key value: one model pattern, or an ordered list of them tried
 * in order (the resolver walks the list and the provider layer decides per
 * entry).
 */
export type CustomModelKeyValue = string | string[];

/**
 * The slot's shape contract: a Map keyed by role name. Entry values are the
 * resolver's to sanitise (it trims and drops non-strings, by design); the slot
 * only refuses a value that is not the map at all, or a role key that is not a
 * name.
 */
function parseCustomModelKeys(value: unknown): Map<string, CustomModelKeyValue> | SlotRefusal {
  if (!(value instanceof Map)) {
    return {
      refuse: `expected a Map<string, string | string[]>, found ${describeValue(value)}`,
    };
  }
  for (const role of value.keys()) {
    if (typeof role !== "string" || role.length === 0) {
      return {
        refuse: `expected a non-empty string role key, found ${describeValue(role)}`,
      };
    }
  }
  return value as Map<string, CustomModelKeyValue>;
}

/**
 * Get the shared custom model keys map.
 * polyfill writes to it (/utility-model command).
 * model-resolver reads from it (model resolution).
 *
 * Absent is a legitimate state (no writer has run yet): a fresh empty map is
 * installed as the slot value. Mutating the returned map in place does not
 * move the slot's stamp; setCustomModelKey() re-stamps a validated write.
 */
export function getCustomModelKeys(): Map<string, CustomModelKeyValue> {
  const current = customModelKeysSlot.tryGet();
  if (current) return current;
  const created = new Map<string, CustomModelKeyValue>();
  customModelKeysSlot.set(created);
  return created;
}

/**
 * Read a custom model key (e.g. "utilityModel"): a pattern or an ordered list
 * of them.
 */
export function getCustomModelKey(key: string): CustomModelKeyValue | undefined {
  return getCustomModelKeys().get(key);
}

/**
 * Set a custom model key: one pattern or an ordered list. Used by polyfill for
 * /utility-model.
 */
export function setCustomModelKey(key: string, value: CustomModelKeyValue): void {
  const keys = getCustomModelKeys();
  keys.set(key, value);
  customModelKeysSlot.set(keys);
}

// The auxiliary role's key. Both the polyfill (which writes it) and the
// resolver (which reads it) address the one merged role: vision analysis falls
// back to its first image-capable entry, so there is no separate vision key.
export const UTILITY_MODEL_KEY = "utilityModel";
