/**
 * Extension loader - flat loading with runtime toggling.
 *
 * Config layers (applied high -> low; runtime and settings override the
 * layers below per-id, the env var is a complete spec over the defaults):
 *   1. Runtime overrides - /modules on|off|toggle|all|reset (in-session; the
 *      toggle verbs also persist them into `braid.modules`)
 *   2. `braid.modules` settings - two sources, later wins per id: pi's
 *      agent-directory settings file (`<agent dir>/settings.json`) and braid's
 *      own module-overrides store, which is where toggles persist
 *      (getModuleOverridesFilePath). true enables an opt-in id, false disables
 *      a default-enabled one. Braid writes only its own store.
 *
 *      A project-scoped `<cwd>/.pi/settings.json` is deliberately NOT a source.
 *      That file is pi's artifact, and pi applies it only when it trusts the
 *      project (its SettingsManager keeps `{}` for an untrusted one); the
 *      resolution below cannot ask pi which it is, because it runs while
 *      extensions load - where pi's runtime is unbound (`pi.getSettings()`
 *      throws "Extension runtime not initialized") and pi's project settings
 *      are forced empty for the pre-trust pass. The trust answer arrives with
 *      the session, after the load decision it would have to inform, and a
 *      gate braid reconstructed on its own (trust store + defaultProjectTrust
 *      + the project_trust event + an explicit override) would be a second
 *      implementation of a pi-owned policy, wrong in either direction the day
 *      the two drift. So a `braid.modules` block authored in a project file
 *      stops applying: pin module state in the agent-directory settings file,
 *      or toggle, which persists to braid's store.
 *   3. Environment variable - BRAID_MODULES (+id to enable, -id to disable)
 *   4. Default - all extensions enabled (except opt-in/disabledByDefault)
 *
 * The loader works on individual extensions from the flat manifest. The
 * `module` field on each entry is a convenience label for the subagent API -
 * it has no structural role in the directory tree.
 *
 * Config references can be:
 *   - An extension ID (e.g. "enforcement", "three-memory-stores")
 *   - A module group name (e.g. "core", "memory") - expands to all member IDs
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../lib/core/logger.js";
import { initModels } from "../lib/ai/models-init.js";
import { publishModuleResolution } from "../lib/state/global-state.js";

import {
  MANIFEST,
  getEntry,
  getModuleGroup,
  getModuleNames,
  getDefaultEnabledIds,
} from "../extensions/manifest.js";
import {
  BRAID_KEY,
  GLOBAL_SETTINGS,
  type BraidSettings,
  getModuleStorePath,
  readBraidSettings,
  readSettingsFile,
  saveModuleOverridesToFile,
} from "./module-settings.js";
import { topologicalSort, wrapForProvenance } from "./loading.js";

const log = createLogger("modules");

// ──── Runtime config store ───────────────────────────────────────────────────

interface ModuleLoaderState {
  runtimeConfig: Map<string, boolean>;
  loaded: string[];
  loadedCount: number;
  skipped: { id: string; reason: string }[];
}

const _loaderState: ModuleLoaderState = {
  runtimeConfig: new Map(),
  loaded: [],
  loadedCount: 0,
  skipped: [],
};

function getLoaderState(): ModuleLoaderState {
  return _loaderState;
}

// ──── Config expansion ──────────────────────────────────────────────────────

/**
 * Expand a config reference (extension ID or module group name) into
 * individual extension IDs.
 */
function expandRef(ref: string): string[] {
  // Direct extension ID match
  if (getEntry(ref)) return [ref];
  // Module group name
  const group = getModuleGroup(ref);
  if (group.length > 0) return group.map((e) => e.id);
  return [];
}

/** All valid config references (extension IDs + module group names). */
function allConfigRefs(): string[] {
  const ids = MANIFEST.map((e) => e.id);
  const groups = getModuleNames();
  return [...new Set([...ids, ...groups])];
}

// ──── Config resolution ──────────────────────────────────────────────────────

export interface ResolvedConfig {
  enabled: string[];
  source: "runtime-api" | "settings-json" | "store" | "env-var" | "defaults";
}

/** Resolve which extensions are enabled, tracing the config source. */
export function resolveEnabledExtensions(envOverride?: string): ResolvedConfig {
  const state = getLoaderState();
  const env = envOverride ?? process.env.BRAID_MODULES ?? null;

  // Priority 1: runtime overrides overlay the resolved base per-id, so an
  // in-process toggle can never drop settings-file additions or env-var
  // enables - and an opt-in enable is visible to the resolver.
  if (state.runtimeConfig.size > 0) {
    const base = resolveFromSources(env);
    const enabled = new Set(base.enabled);
    for (const [id, override] of state.runtimeConfig) {
      if (override) enabled.add(id);
      else enabled.delete(id);
    }
    return { enabled: [...enabled], source: "runtime-api" };
  }
  return resolveFromSources(env);
}

/**
 * Boot-time resolution, layered high -> low; one function is the truth for
 * boot, the runtime API overlay and getModuleStates:
 *
 *   1. env var (when set): a complete spec that replaces the default set
 *   2. settings.json braid.modules: per-ref boolean overlay (true enables,
 *      false disables), so a persisted entry cannot shadow what the env var
 *      enabled elsewhere
 *   3. defaults
 *
 * The reported source is the highest-priority layer that contributed.
 */
function resolveFromSources(env: string | null): ResolvedConfig {
  const defaults = getDefaultEnabledIds();
  const enabled = new Set(defaults);
  let source: ResolvedConfig["source"] = "defaults";

  // Priority 3: Environment variable
  if (env && env.trim()) {
    const parts = env
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const disabled = new Set<string>();
    const envEnabled = new Set<string>();
    for (const part of parts) {
      if (part.startsWith("+")) {
        for (const id of expandRef(part.slice(1))) envEnabled.add(id);
      } else if (part.startsWith("-")) {
        for (const id of expandRef(part.slice(1))) disabled.add(id);
      } else {
        for (const id of expandRef(part)) envEnabled.add(id);
      }
    }
    if (envEnabled.size > 0) {
      enabled.clear();
      for (const id of envEnabled) enabled.add(id);
    }
    for (const id of disabled) enabled.delete(id);
    source = "env-var";
  }

  // Priority 2: pi's agent-directory settings file, then braid's own store.
  // Refs expand regardless of the value, so a persisted false disables a
  // default-enabled extension; a true enables an opt-in id. The reported
  // label comes from the read ("store" for a stored decision), so the
  // user-facing `config:` line does not call one a settings-file decision.
  const settings = readBraidSettings();
  if (settings.modules && Object.keys(settings.modules).length > 0) {
    for (const [ref, val] of Object.entries(settings.modules)) {
      for (const id of expandRef(ref)) {
        if (val) enabled.add(id);
        else enabled.delete(id);
      }
    }
    source = settings.source ?? "settings-json";
  }

  return { enabled: [...enabled], source };
}

// ──── Loading ────────────────────────────────────────────────────────────────

export interface LoadReport {
  loaded: { id: string; desc: string }[];
  skipped: { id: string; reason: string }[];
  total: number;
  source: string;
}

/**
 * Load all enabled extensions based on resolved config.
 * Calls each factory with the pi API.
 */
export async function loadModules(pi: ExtensionAPI, envOverride?: string): Promise<LoadReport> {
  const state = getLoaderState();
  const { enabled, source } = resolveEnabledExtensions(envOverride);
  // Publish before any factory runs: a tool definition asks for its `exposure`
  // while it registers, and it has to see the same answer this load used.
  publishModuleResolution(enabled);

  // Initialize the pi-ai Models instance before loading extensions.
  // Auxiliary LLM calls do not read it: llm-call.ts dispatches through the
  // session's model registry. See lib/ai/models-init.ts for the current state.
  await initModels();

  const loaded: LoadReport["loaded"] = [];
  const skipped: LoadReport["skipped"] = [];
  let total = 0;

  log.info(`Loading extensions from config: ${source}`);
  log.info(`Enabled: ${enabled.join(", ")}`);

  const ordered = topologicalSort(enabled);

  for (const extId of ordered) {
    const entry = getEntry(extId);
    if (!entry) {
      skipped.push({ id: extId, reason: "unknown extension" });
      continue;
    }
    try {
      // Wrap pi.registerTool so the extension's tool registrations
      // are attributed to this extension id in the provenance map.
      // Calling pi.getAllTools() during loading triggers
      // "Extension runtime not initialized" in pi-core - the wrap
      // approach avoids that entirely.
      const extPi = wrapForProvenance(pi, extId);
      await entry.fn(extPi);
      total++;
      loaded.push({ id: extId, desc: entry.desc });
    } catch (err) {
      skipped.push({ id: extId, reason: (err as Error).message });
      log.error(`Failed to load ${extId}: ${(err as Error).message}`);
    }
  }

  state.loaded = loaded.map((l) => l.id);
  state.loadedCount = total;
  state.skipped = skipped;

  log.info(
    `Loaded ${total} extensions` + (skipped.length > 0 ? `, ${skipped.length} skipped` : ""),
  );

  return { loaded, skipped, total, source };
}

// ──── Runtime toggling API ───────────────────────────────────────────────────

/**
 * Resolve a config reference to individual extension IDs.
 * Returns null if the reference is unknown.
 */
function resolveIds(ref: string): string[] | null {
  // Direct extension ID
  if (getEntry(ref)) return [ref];
  // Module group name
  const group = getModuleGroup(ref);
  if (group.length > 0) return group.map((e) => e.id);
  return null;
}

/**
 * Enable or disable an extension (or module group), persisting the choice.
 * Returns false when the reference is unknown, or when the request would
 * disable an always-on extension: always-on entries are loaded regardless of
 * config, so a `false` for one would be a stored lie.
 */
export function setModuleEnabled(ref: string, on: boolean): boolean {
  const ids = resolveIds(ref);
  if (!ids) return false;
  const mutable = ids.filter((id) => !getEntry(id)?.alwaysOn);
  if (mutable.length === 0) return on;
  const state = getLoaderState();
  for (const id of mutable) state.runtimeConfig.set(id, on);
  saveModuleOverridesToFile(state.runtimeConfig);
  return true;
}

/** Enable an extension (or module group). Persists to braid's override store. */
export function enableModule(name: string, _ctx?: ExtensionContext): boolean {
  return setModuleEnabled(name, true);
}

/** Disable an extension (or module group). Persists to braid's override store. */
export function disableModule(name: string, _ctx?: ExtensionContext): boolean {
  return setModuleEnabled(name, false);
}

/** Toggle an extension (or module group). Returns the new state or null. */
export function toggleModule(name: string, _ctx?: ExtensionContext): boolean | null {
  const ids = resolveIds(name);
  if (!ids) return null;
  const nonAlwaysOn = ids.filter((id) => !getEntry(id)?.alwaysOn);
  if (nonAlwaysOn.length === 0) return true;
  const state = getLoaderState();
  // Flip the EFFECTIVE state (one resolution path), not the last runtime
  // value: a toggle on a default-enabled extension with no prior override
  // must turn it off, not "toggled ON" on an already-on extension.
  const target = nonAlwaysOn[0]; // Use first non-alwaysOn as toggle indicator
  const next = !resolveEnabledExtensions().enabled.includes(target);
  for (const id of nonAlwaysOn) state.runtimeConfig.set(id, next);
  saveModuleOverridesToFile(state.runtimeConfig);
  return next;
}

/**
 * The layer that decides each extension's enabled state. Later layers win,
 * matching resolveFromSources: manifest default, env spec, agent settings,
 * braid's store, runtime override.
 */
export type ModuleOrigin =
  | "manifest"
  | "environment"
  | "agent settings"
  | "module toggles"
  | "runtime override";

/** The settings layer that names each extension, when one does. */
function settingsOrigins(): Map<string, ModuleOrigin> {
  const origins = new Map<string, ModuleOrigin>();
  const storePath = getModuleStorePath();
  const layers: [ModuleOrigin, Record<string, unknown>][] = [
    ["agent settings", readSettingsFile(GLOBAL_SETTINGS)],
    ["module toggles", storePath ? readSettingsFile(storePath) : {}],
  ];
  for (const [origin, doc] of layers) {
    const modules = (doc[BRAID_KEY] as BraidSettings)?.modules ?? {};
    for (const ref of Object.keys(modules)) {
      for (const id of expandRef(ref)) origins.set(id, origin);
    }
  }
  return origins;
}

/** Where every extension's effective state comes from, one entry each. */
function resolveOrigins(): Map<string, ModuleOrigin> {
  const origins = new Map<string, ModuleOrigin>();
  for (const entry of MANIFEST) origins.set(entry.id, "manifest");

  const env = process.env.BRAID_MODULES;
  if (env && env.trim()) {
    for (const part of env
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)) {
      const ref = part.startsWith("+") || part.startsWith("-") ? part.slice(1) : part;
      for (const id of expandRef(ref)) origins.set(id, "environment");
    }
  }

  for (const [id, origin] of settingsOrigins()) origins.set(id, origin);
  for (const id of getLoaderState().runtimeConfig.keys()) origins.set(id, "runtime override");
  return origins;
}

/** Get the current state of all extensions with loading status. */
export function getModuleStates(
  _ctx?: ExtensionContext,
): Record<
  string,
  { enabled: boolean; loaded: boolean; source: string; desc: string; origin: ModuleOrigin }
> {
  const state = getLoaderState();
  const { enabled, source } = resolveEnabledExtensions();
  const origins = resolveOrigins();
  const result: Record<
    string,
    { enabled: boolean; loaded: boolean; source: string; desc: string; origin: ModuleOrigin }
  > = {};
  for (const entry of MANIFEST) {
    // One resolution path: the resolver already applies runtime overrides,
    // settings and env - consulting runtimeConfig here would produce a
    // second answer in the same process.
    const isEnabled = enabled.includes(entry.id);
    result[entry.id] = {
      enabled: isEnabled,
      loaded: state.loaded.includes(entry.id),
      source,
      desc: entry.desc,
      origin: origins.get(entry.id) ?? "manifest",
    };
  }
  return result;
}

/**
 * Reset all runtime overrides. Persisted braid.modules settings are data the
 * user owns - reset clears the in-process layer only; a merge write that
 * wiped them would destroy hand-authored entries (the same data-loss class
 * as sibling-key destruction).
 */
export function resetModuleOverrides(_ctx?: ExtensionContext): void {
  getLoaderState().runtimeConfig.clear();
}

// ──── Helpers ────────────────────────────────────────────────────────────────

/** Get all valid config reference names for API completion/docs. */
export function getModuleRefs(): string[] {
  return allConfigRefs();
}
