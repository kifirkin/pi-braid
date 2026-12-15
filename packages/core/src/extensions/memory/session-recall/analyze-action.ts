/**
 * The `analyze` action of the `session` tool: multi-session LLM analysis over a
 * session list.
 */

import type { Model } from "@earendil-works/pi-ai";
import { asyncExists } from "../../../lib/utils/async-fs.js";
import { callLlm } from "../../../lib/ai/llm-call.js";
import { resolveUtilityModel } from "../../../lib/ai/model-resolver.js";
import { projectFromPath, dateFromPath } from "./search.js";
import { summarizeSession, buildAnalysisInput, ANALYZE_SYSTEM_PROMPT } from "./analyze.js";
import { estimateTokens } from "./text-utils.js";

export async function runAnalyzeAction(
  params: any,
  _ctx: any,
  signal: AbortSignal | undefined,
  currentModel: Model<any> | undefined,
): Promise<any> {
  if (
    !params.sessionPaths ||
    !Array.isArray(params.sessionPaths) ||
    params.sessionPaths.length === 0
  ) {
    return {
      content: [
        {
          type: "text" as const,
          text: "action=analyze requires 'sessionPaths' (array of session file paths) and 'question'",
        },
      ],
      details: { error: true, action: "analyze" },
    };
  }
  if (!params.question) {
    return {
      content: [{ type: "text" as const, text: "action=analyze requires 'question' parameter" }],
      details: { error: true, action: "analyze" },
    };
  }

  const validPaths: string[] = [];
  for (const p of params.sessionPaths) {
    if (await asyncExists(p)) {
      validPaths.push(p);
    }
  }

  if (validPaths.length === 0) {
    return {
      content: [{ type: "text" as const, text: "None of the provided session paths exist." }],
      details: { error: true, action: "analyze", providedPaths: params.sessionPaths },
    };
  }

  let pathsToAnalyze = validPaths;
  if (params.sample && params.sample > 0 && params.sample < validPaths.length) {
    // Shuffle and take sample
    const shuffled = [...validPaths].sort(() => Math.random() - 0.5);
    pathsToAnalyze = shuffled.slice(0, params.sample);
  }

  const summaries: Array<{
    path: string;
    date: string;
    project: string;
    compressed: string;
  }> = [];
  const errors: string[] = [];

  for (const sessionPath of pathsToAnalyze) {
    try {
      const project = projectFromPath(sessionPath);
      const date = dateFromPath(sessionPath);
      const summary = await summarizeSession(sessionPath, project, date);
      summaries.push({
        path: sessionPath,
        date: summary.date,
        project: summary.project,
        compressed: summary.compressed,
      });
    } catch (err) {
      errors.push(`Failed to summarize ${sessionPath}: ${err}`);
    }
  }

  if (summaries.length === 0) {
    return {
      content: [{ type: "text" as const, text: "Failed to summarize any sessions." }],
      details: { error: true, action: "analyze", errors },
    };
  }

  const ctx = _ctx;
  const baseModel = resolveUtilityModel(ctx) ?? ctx?.model ?? currentModel;
  const model = baseModel;
  const contextWindow = model?.contextWindow ?? 200000;
  const tokenBudget = Math.floor(contextWindow * 0.8);

  const { text: analysisInput, windowed } = buildAnalysisInput(
    summaries.map((s) => ({
      path: s.path,
      date: s.date,
      project: s.project,
      messageCount: 0,
      turnCount: 0,
      events: [],
      toolsUsed: [],
      errorCount: 0,
      compressed: s.compressed,
    })),
    params.question,
    tokenBudget - estimateTokens(ANALYZE_SYSTEM_PROMPT) - 5000, // reserve 5K for response
  );

  if (analysisInput.length === 0) {
    return {
      content: [{ type: "text" as const, text: "Analysis input is empty after windowing." }],
      details: { error: true, action: "analyze" },
    };
  }

  try {
    const apiKey = ctx?.modelRegistry
      ? await ctx.modelRegistry.getApiKeyForProvider(model.provider)
      : "";
    const llmResult = await callLlm(model, apiKey, ANALYZE_SYSTEM_PROMPT, analysisInput, {
      timeoutMs: 300_000,
      ...(signal ? { signal } : {}),
    });

    if ("error" in llmResult) {
      return {
        content: [{ type: "text" as const, text: `Analysis failed: ${llmResult.error}` }],
        details: { error: true, action: "analyze" },
      };
    }

    const answer = llmResult.text;
    if (!answer) {
      return {
        content: [{ type: "text" as const, text: "LLM returned empty response." }],
        details: { error: true, action: "analyze" },
      };
    }

    const windowNote = windowed ? " (windowed — some sessions omitted due to context limits)" : "";
    const errorNote =
      errors.length > 0 ? `\n\n**Warnings:** ${errors.length} session(s) failed to load.` : "";

    return {
      content: [
        {
          type: "text" as const,
          text: `**Analysis of ${summaries.length} session${summaries.length === 1 ? "" : "s"}**${windowNote}${errorNote}\n\n---\n\n${answer}\n\n*Analyzed by ${model.id} (${model.provider})*`,
        },
      ],
      details: {
        action: "analyze",
        question: params.question,
        sessionCount: summaries.length,
        totalRequested: params.sessionPaths.length,
        validCount: validPaths.length,
        windowed,
        errors: errors.length > 0 ? errors : undefined,
        sessions: summaries.map((s) => ({
          path: s.path,
          date: s.date,
          project: s.project,
        })),
      },
    };
  } catch (err) {
    return {
      content: [{ type: "text" as const, text: `Error analyzing sessions: ${err}` }],
      details: { error: true, action: "analyze" },
    };
  }
}
