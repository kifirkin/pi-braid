/**
 * Role model settings for the polyfill extension: the /utility-model command
 * body and its argument completion, the settings.json custom-key load and
 * persist helpers, and the ModelSelectorComponent picker the TUI opens.
 */

import type {
  ExtensionCommandContext,
  ExtensionContext,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { ModelSelectorComponent } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { Model, Api } from "@earendil-works/pi-ai";
import { resolveUtilityModel, normaliseRoleSetting } from "../../../lib/ai/model-resolver.js";
import { readSettingsFile, updateSettings } from "../../../lib/config/per-tool-settings.js";
/** Custom settings keys managed by the model commands */
import {
  getCustomModelKey,
  getCustomModelKeys,
  UTILITY_MODEL_KEY,
} from "../../../lib/state/global-state.js";
import type { CustomModelKeyValue } from "../../../lib/state/global-state.js";
import { getCompletionCtx, setCompletionCtx } from "./state.js";

/** Complete /utility-model's argument: the clear verb and the available
 *  catalogue as provider/model patterns. Only models the registry reports as
 *  available are named, so a completion cannot suggest a model the resolver
 *  would then refuse. */
export function completeUtilityModel(prefix: string): AutocompleteItem[] | null {
  const typed = (prefix ?? "").toLowerCase();
  const items: AutocompleteItem[] = [];
  if ("clear".startsWith(typed)) {
    items.push({ value: "clear", label: "clear", description: "Use the session model" });
  }
  for (const model of getCompletionCtx()?.modelRegistry.getAvailable() ?? []) {
    const value = `${model.provider}/${model.id}`;
    if (!value.toLowerCase().startsWith(typed)) continue;
    items.push({ value, label: value, description: "Set the utility model" });
  }
  return items.length > 0 ? items : null;
}

/** The on-disk form of an ordered pattern list: a single entry stays a scalar. */
function toRoleSettingValue(patterns: string[]): CustomModelKeyValue | undefined {
  if (patterns.length === 0) return undefined;
  return patterns.length === 1 ? patterns[0] : patterns;
}

/** Split a command argument into patterns: comma-separated, trimmed. */
function parseRolePatterns(text: string): string[] {
  return text
    .split(",")
    .map((pattern) => pattern.trim())
    .filter((pattern) => pattern.length > 0);
}

/** The configured patterns of a role setting, in order; empty when unset. */
function configuredRolePatterns(key: string): string[] {
  return normaliseRoleSetting(getCustomModelKey(key));
}

/**
 * Apply a /<role>-model argument: one model pattern, or a comma-separated
 * ordered list. Every pattern must resolve to a catalog model before anything
 * is written, so a typo cannot silently drop a candidate from the fallback
 * order.
 */
async function setRoleSettingFromArgs(
  ctx: ExtensionCommandContext,
  key: string,
  roleLabel: string,
  note: string,
  argsText: string,
): Promise<void> {
  const patterns = parseRolePatterns(argsText);
  if (patterns.length === 0) {
    ctx.ui.notify(`No model pattern in: ${argsText}`, "error");
    return;
  }
  const resolved: Model<Api>[] = [];
  for (const pattern of patterns) {
    const model = resolveModelPattern(ctx, pattern);
    if (!model) {
      ctx.ui.notify(`Model not found: ${pattern}`, "error");
      return;
    }
    resolved.push(model);
  }

  await setModelSetting(key, toRoleSettingValue(patterns) ?? patterns[0]);
  ctx.ui.notify(
    patterns.length === 1
      ? `${roleLabel} model set to: ${resolved[0].id}${note}`
      : `${roleLabel} models set to: ${resolved.map((m) => m.id).join(" -> ")} ` +
          "(tried in order; the first entry the provider layer reports usable wins)",
    "info",
  );
}

/**
 * The /utility-model command body. The role it configures is also the one
 * vision analysis falls back to, so there is no separate vision command.
 */
export async function runUtilityModelCommand(
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  setCompletionCtx(ctx);
  if (!args || args.trim() === "") {
    if (ctx.mode === "tui" && ctx.hasUI) {
      await openModelSelectorUI(ctx, UTILITY_MODEL_KEY, "Utility", resolveUtilityModel);
    } else {
      const model = resolveUtilityModel(ctx);
      const patterns = configuredRolePatterns(UTILITY_MODEL_KEY);
      ctx.ui.notify(
        patterns.length === 0
          ? "Utility model: none (will use session model)"
          : `Utility model${patterns.length > 1 ? "s" : ""}: ${patterns.join(" -> ")}` +
              ` (using: ${model?.id ?? "none"})`,
        model ? "info" : "warning",
      );
    }
    return;
  }

  const text = args.trim();
  if (text === "clear" || text === "reset") {
    await clearModelSetting(UTILITY_MODEL_KEY);
    ctx.ui.notify("Utility model cleared (will use session model for classification)", "info");
    return;
  }

  await setRoleSettingFromArgs(
    ctx,
    UTILITY_MODEL_KEY,
    "Utility",
    " (classifications will use this model)",
    text,
  );
}

/**
 * Merge the in-memory custom model keys into pi's settings.json.
 * Writes through the single settings writer, so a concurrent write to the
 * same file cannot drop these keys.
 */
function persistCustomKeys(): void {
  try {
    const map = getCustomModelKeys();
    updateSettings((settings) => {
      for (const [key, value] of map) {
        settings[key] = value;
      }
    });
  } catch {
    // Non-fatal: settings won't persist but everything else still works
  }
}

/**
 * Load the utility role from pi's settings.json into the in-memory map.
 * The key carries either one pattern or an ordered list; both land in the map
 * in the list form the resolver walks. A value with no usable pattern is
 * treated as unset rather than stored as something that resolves to nothing.
 */
export function loadCustomKeysFromDisk(): void {
  try {
    const settings = readSettingsFile();
    const value = toRoleSettingValue(normaliseRoleSetting(settings[UTILITY_MODEL_KEY]));
    if (value !== undefined) getCustomModelKeys().set(UTILITY_MODEL_KEY, value);
  } catch {
    // Non-fatal: no prior settings or parse error
  }
}

// Helpers

/** Persist a model pattern, or an ordered list of them, for the given role key. */
async function setModelSetting(key: string, value: CustomModelKeyValue): Promise<void> {
  getCustomModelKeys().set(key, value);
  persistCustomKeys();
}

/** Clear a model pattern. Writes to disk + in-memory map. */
async function clearModelSetting(key: string): Promise<void> {
  getCustomModelKeys().delete(key);
  // persistCustomKeys writes only the keys still in the map, so deleting from
  // the map alone left the old value in settings.json and the next session
  // resurrected it. "Clear" has to clear the stored setting as well.
  updateSettings((settings) => {
    delete settings[key];
  });
}

/** Resolve a model from a "provider/model-id" or bare "model-id" pattern. */
function resolveModelPattern(
  ctx: ExtensionCommandContext,
  pattern: string,
): Model<Api> | undefined {
  const slashIndex = pattern.indexOf("/");
  if (slashIndex >= 0) {
    const provider = pattern.slice(0, slashIndex);
    const modelId = pattern.slice(slashIndex + 1);
    return ctx.modelRegistry.find(provider, modelId);
  }
  const all = ctx.modelRegistry.getAll();
  return all.find((m) => m.id === pattern || m.id.endsWith(`/${pattern}`));
}

/**
 * Open ModelSelectorComponent via ctx.ui.custom() for model selection.
 *
 * The component reads and writes models through the ModelRuntime and the
 * scoped list it is handed; persistence is this extension's job, so the
 * selected pattern is written to the role setting after the dialog resolves.
 * The selection callback stores the model before the dialog closes, which is
 * the only state the handler keeps from it: choosing a role model must not
 * change the session's default model.
 */
async function openModelSelectorUI(
  ctx: ExtensionCommandContext,
  settingKey: string,
  roleLabel: string,
  resolveFn: (ctx: ExtensionContext) => Model<Api> | undefined,
): Promise<void> {
  const modelRegistry = ctx.modelRegistry;

  // The extension context exposes only the ModelRegistry facade, which holds
  // the runtime as a private field (`runtime`); the selector's 1.5.0
  // signature takes that runtime directly.
  const modelRuntime = (modelRegistry as unknown as { runtime?: ModelRuntime }).runtime;

  // Priority: selected model first, then same provider, then others
  const currentRoleModel = resolveFn(ctx as ExtensionContext);
  const mainModel = (ctx as { model?: { provider?: string } }).model;
  const prefProvider = currentRoleModel?.provider ?? mainModel?.provider;

  const allModels = modelRegistry.getAvailable();

  allModels.sort((a, b) => {
    if (currentRoleModel && a.id === currentRoleModel.id) return -1;
    if (currentRoleModel && b.id === currentRoleModel.id) return 1;
    if (prefProvider && a.provider === prefProvider) return -1;
    if (prefProvider && b.provider === prefProvider) return 1;
    return a.id.localeCompare(b.id);
  });
  const scopedModels: { model: Model<Api>; thinkingLevel?: string }[] = allModels.map((m) => ({
    model: m,
  }));

  // Capture selected model from the dialog
  let selectedModel: Model<Api> | undefined;

  await ctx.ui.custom(async (tui, _theme, _keybindings, done) => {
    const onSelect = async (model: Model<Api>) => {
      selectedModel = model;
      done(model);
    };
    const onCancel = () => done(undefined as unknown);

    // Installed 1.5.0 signature: (tui, currentModel, modelRuntime,
    // scopedModels, onSelect, onCancel, initialSearchInput?,
    // onSelectAsDefault?, defaultModel?). The runtime is read off the registry
    // above; the types ship with the package, so no arity probe is needed.
    const selector = new ModelSelectorComponent(
      tui,
      currentRoleModel,
      modelRuntime as ModelRuntime,
      scopedModels,
      onSelect,
      onCancel,
    );

    return selector;
  });

  if (!selectedModel) return;

  // Store the role-specific key only. Do NOT call pi.setModel() - that would change
  // the default model, which is NOT what we want for utility role selection.
  // model-resolver.ts reads this custom key and uses it directly.
  const pattern = `${selectedModel.provider}/${selectedModel.id}`;
  await setModelSetting(settingKey, pattern);

  ctx.ui.notify(`${roleLabel} model set to: ${selectedModel.id}`, "info");
}
