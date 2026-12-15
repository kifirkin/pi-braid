/**
 * The `query` action of the `session` tool: one session's transcript answered by
 * the utility model.
 */

import type { Model } from "@earendil-works/pi-ai";
import { asyncExists } from "../../../lib/utils/async-fs.js";
import { callLlm } from "../../../lib/ai/llm-call.js";
import { resolveUtilityModel } from "../../../lib/ai/model-resolver.js";
import { loadSessionMessages, serializeSession, QUERY_SYSTEM_PROMPT } from "./query.js";
import { estimateTokens } from "./text-utils.js";

export async function runQueryAction(
  params: any,
  _ctx: any,
  signal: AbortSignal | undefined,
  currentModel: Model<any> | undefined,
): Promise<any> {
  if (!params.sessionPath || !params.question) {
    return {
      content: [
        {
          type: "text" as const,
          text: "action=query requires 'sessionPath' and 'question'",
        },
      ],
      details: { error: true, action: "query" },
    };
  }
  if (!params.sessionPath.endsWith(".jsonl")) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Error: Invalid session path (expected .jsonl): ${params.sessionPath}`,
        },
      ],
      details: { error: true },
    };
  }
  if (!(await asyncExists(params.sessionPath))) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Error: Session file not found: ${params.sessionPath}`,
        },
      ],
      details: { error: true },
    };
  }
  const messages = await loadSessionMessages(params.sessionPath);
  if (messages.length === 0) {
    return {
      content: [{ type: "text" as const, text: "Session is empty - no messages found." }],
      details: { empty: true },
    };
  }
  const ctx = _ctx;
  const baseModel = resolveUtilityModel(ctx) ?? ctx?.model ?? currentModel;
  const model = baseModel;
  const contextWindow = model?.contextWindow ?? 200000;
  const tokenBudget = Math.floor(contextWindow * 0.8);
  const fullText = serializeSession(messages);
  const fullTokens = estimateTokens(fullText);
  let conversationText = fullText;
  let wasWindowed = false;
  if (fullTokens > tokenBudget) {
    const lines = messages;
    const keep = Math.floor(tokenBudget / 100);
    const startCount = Math.min(5, Math.floor(keep / 2));
    const endCount = Math.min(5, keep - startCount);
    if (lines.length > startCount + endCount) {
      const start = lines.slice(0, startCount);
      const end = lines.slice(-endCount);
      const omitted = lines.length - startCount - endCount;
      conversationText =
        start.map((m) => `[${m.role}]\n${m.content}`).join("\n\n") +
        `\n\n[... ${omitted} messages omitted ...]\n\n` +
        end.map((m) => `[${m.role}]\n${m.content}`).join("\n\n");
      wasWindowed = true;
    }
  }
  const contextNote = wasWindowed
    ? "\n\n**Note:** Large session windowed to relevant sections."
    : "";
  const userMessage = `## Session Conversation${contextNote}\n\n${conversationText}\n\n## Question\n\n${params.question}`;
  try {
    const apiKey = ctx?.modelRegistry
      ? await ctx.modelRegistry.getApiKeyForProvider(model.provider)
      : "";
    const llmResult = await callLlm(model, apiKey, QUERY_SYSTEM_PROMPT, userMessage, {
      timeoutMs: 180_000,
      ...(signal ? { signal } : {}),
    });
    if ("error" in llmResult) {
      return {
        content: [{ type: "text" as const, text: `Query failed: ${llmResult.error}` }],
        details: { error: true },
      };
    }
    const answer = llmResult.text;
    if (!answer) {
      return {
        content: [{ type: "text" as const, text: "LLM returned empty response." }],
        details: { error: true },
      };
    }
    const windowNote = wasWindowed ? " (windowed)" : "";
    return {
      content: [
        {
          type: "text" as const,
          text: `**Query:** ${params.question}\n\n---\n\n${answer}\n\n*Answered by ${model.id} (${model.provider})${windowNote}*`,
        },
      ],
      details: {
        sessionPath: params.sessionPath,
        question: params.question,
        messageCount: messages.length,
        wasWindowed,
      },
    };
  } catch (err) {
    return {
      content: [{ type: "text" as const, text: `Error querying session: ${err}` }],
      details: { error: true },
    };
  }
}
