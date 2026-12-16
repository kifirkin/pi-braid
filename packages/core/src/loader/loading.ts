/**
 * Extension-loading helpers: the provenance-recording `pi` wrapper and the
 * dependency topological sort used by loadModules.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { recordToolRegistration } from "../lib/state/tool-provenance.js";
import { getEntry, getAlwaysOnIds } from "../extensions/manifest.js";

// ──── Tool provenance wrapping ───────────────────────────────────────────────

/**
 * Returns a wrapper around `pi` where `registerTool` records the
 * registering extension id into the tool-provenance map. Other
 * methods pass through unchanged.
 *
 * The wrapper exists because calling `pi.getAllTools()` during
 * extension loading triggers "Extension runtime not initialized" in
 * pi-core (it's an action method that requires the runtime to be
 * ready). The previous before/after diff approach hit this; wrapping
 * `registerTool` is a passive observer pattern that doesn't depend
 * on runtime state.
 */
export function wrapForProvenance(pi: ExtensionAPI, extId: string): ExtensionAPI {
  const origRegister = (
    pi as unknown as { registerTool: (t: unknown) => unknown }
  ).registerTool.bind(pi) as (t: unknown) => unknown;
  return new Proxy(pi as unknown as object, {
    get(target, prop, receiver) {
      if (prop === "registerTool") {
        return (tool: unknown) => {
          const name = (tool as { name?: string })?.name;
          if (typeof name === "string" && name.length > 0) {
            recordToolRegistration(name, extId);
          }
          return origRegister(tool);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as unknown as ExtensionAPI;
}

// ──── Helpers ────────────────────────────────────────────────────────────────

/**
 * Topological sort by dependency chain.
 * Always includes alwaysOn extensions first, then sorts remaining by dep order.
 */
export function topologicalSort(extIds: string[]): string[] {
  const alwaysOn = getAlwaysOnIds();
  const inputSet = new Set([...alwaysOn, ...extIds]);
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const sorted: string[] = [];

  function visit(id: string): void {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new Error(`Circular extension dependency: ${id}`);
    visiting.add(id);
    const entry = getEntry(id);
    if (entry?.dependencies) {
      for (const dep of entry.dependencies) {
        if (inputSet.has(dep)) visit(dep);
      }
    }
    visiting.delete(id);
    visited.add(id);
    sorted.push(id);
  }

  // Visit alwaysOn first, then remaining input
  for (const id of alwaysOn) if (inputSet.has(id)) visit(id);
  for (const id of extIds) if (!alwaysOn.includes(id)) visit(id);

  return sorted;
}
