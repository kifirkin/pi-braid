/**
 * Planner model client built directly on @earendil-works/pi-ai's streaming
 * compat entry point. Keeps full control of the tool loop while still
 * streaming text deltas immediately.
 */
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { randomUUID } from "node:crypto";

const DEFAULT_MODEL_ID = "commandcode/deepseek/deepseek-v4.1-flash";

export function resolveCommandCodeKey(env = process.env) {
  for (let i = 0; i < 10; i++) {
    const value = env[`COMMAND_CODE_API_KEY_P${i}`];
    if (value) return value;
  }
  return env.COMMAND_CODE_API_KEY || "";
}

export function parseModelRef(modelRef = DEFAULT_MODEL_ID) {
  const trimmed = String(modelRef || DEFAULT_MODEL_ID);
  const slash = trimmed.indexOf("/");
  if (slash === -1) return { provider: "commandcode", id: trimmed };
  return { provider: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) };
}

export function createPiAiClient({
  modelRef = DEFAULT_MODEL_ID,
  apiKey = resolveCommandCodeKey(),
  sessionId = `bridget-${randomUUID()}`,
  maxTokens = 2048,
  thinkingLevel = "off",
  baseUrl = null,
} = {}) {
  const { provider, id } = parseModelRef(modelRef);
  if (provider !== "commandcode") {
    throw new Error(
      `unsupported planner provider "${provider}"; only commandcode is configured in-process`,
    );
  }
  if (!apiKey) {
    throw new Error(
      "no Command Code API key found in COMMAND_CODE_API_KEY_P0..P9 or COMMAND_CODE_API_KEY",
    );
  }
  const wireBase =
    baseUrl ||
    process.env.COMMANDCODE_API_BASE ||
    "https://api.commandcode.ai/provider/v1";
  const headers = { "CommandCode-Session-Id": sessionId };
  const model = {
    id,
    name: id,
    api: "openai-responses",
    provider,
    baseUrl: wireBase.replace(/\/+$/, ""),
    reasoning: true,
    input: ["text"],
    contextWindow: 1_000_000,
    maxTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: { supportsDeveloperRole: false, supportsLongCacheRetention: false },
    headers,
  };
  return {
    modelRef,
    modelInfo: { id, provider, api: model.api },
    async stream({ systemPrompt, messages, tools, onDelta, signal }) {
      const stream = streamSimple(
        model,
        { systemPrompt, messages, tools },
        { apiKey, maxTokens, thinkingLevel, headers, signal },
      );
      let result = null;
      let streamError = "";
      for await (const event of stream) {
        if (event.type === "text_delta") {
          try {
            onDelta?.(event.delta);
          } catch {
            // A delta listener failure must not abort the model stream.
          }
        } else if (event.type === "done") {
          result = event.message;
        } else if (event.type === "error") {
          streamError =
            event.error?.errorMessage || event.reason || "stream error";
        }
      }
      if (result) return result;
      return {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: streamError || "model stream ended without a result",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
    },
  };
}
