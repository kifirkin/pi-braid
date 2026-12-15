/**
 * Model conversion for the providers extension: a route's chat model configs
 * become pi-ai `Model<"openai-completions">` entries, with the route's output
 * ceiling applied and any correction reported once per route and model.
 *
 * Split out of index.ts; the entry point re-exports `toModels` and
 * `createOutputCeilingReporter` as its public surface.
 */
import type { Model } from "@earendil-works/pi-ai";
import type { ChatModelConfig } from "./venice-catalog.js";

/**
 * One message per route and model whose advertised output budget the route's
 * endpoint would not accept. Collected rather than logged at build time: the
 * notify sink does not exist until the first session_start.
 */
type OutputCeilingReporter = (
  routeId: string,
  modelId: string,
  catalogueTokens: number,
  appliedTokens: number,
) => void;

/**
 * A reporter that emits at most once per route and model, so a route registered
 * twice in one load corrects itself once.
 */
export function createOutputCeilingReporter(
  sink: (message: string) => void,
): OutputCeilingReporter {
  const reported = new Set<string>();
  return (routeId, modelId, catalogueTokens, appliedTokens) => {
    const key = `${routeId}\u0000${modelId}`;
    if (reported.has(key)) return;
    reported.add(key);
    sink(
      `route "${routeId}" model "${modelId}": catalogue declares ` +
        `${catalogueTokens} output tokens, the route's ceiling is ` +
        `${appliedTokens}; advertising the ceiling`,
    );
  };
}

/**
 * The output budget a model entry may advertise: the catalogue's value capped
 * by the route's own ceiling. A route without a ceiling corrects nothing.
 */
function outputBudget(
  routeId: string,
  modelId: string,
  catalogueTokens: number,
  routeCeiling: number | undefined,
  reportOutputCeiling: OutputCeilingReporter | undefined,
): number {
  if (routeCeiling === undefined || catalogueTokens <= routeCeiling) {
    return catalogueTokens;
  }
  reportOutputCeiling?.(routeId, modelId, catalogueTokens, routeCeiling);
  return routeCeiling;
}

export function toModels(
  providerId: string,
  baseUrl: string,
  configs: readonly ChatModelConfig[],
  maxOutputTokens?: number,
  reportOutputCeiling?: OutputCeilingReporter,
): Model<"openai-completions">[] {
  return configs.map((c) => ({
    id: c.id,
    name: c.name,
    api: (c.api ?? "openai-completions") as "openai-completions",
    provider: providerId,
    baseUrl: c.baseUrl ?? baseUrl,
    reasoning: c.reasoning,
    thinkingLevelMap: c.thinkingLevelMap,
    input: c.input,
    cost: c.cost,
    contextWindow: c.contextWindow,
    maxTokens: outputBudget(
      providerId,
      c.id,
      c.maxTokens,
      maxOutputTokens,
      reportOutputCeiling,
    ),
    headers: c.headers,
    compat: c.compat as Model<"openai-completions">["compat"],
  }));
}
