// Shared conversational brain for the voice and text lanes: one OpenAI-
// compatible chat completion over the routed vision-chat transport, with a
// bounded history and an optional compact controller-status line. The reply is
// plain text meant to be spoken verbatim; failures are never thrown to the
// caller and never carry key material.
import { chatCompletion, resolveApiKey } from "./vision-transport.mjs";

export const DEFAULT_CHAT_PRESET = {
  baseUrl: "https://llm.agent-zero.ai/v1",
  model: "qwen3-vl-235b-a22b",
  keyEnvs: ["AGENT_ZERO_API_KEY_P0"],
};

export const CHAT_HISTORY_TURNS = 10;
export const CHAT_TEXT_MAX_CHARS = 4000;
export const CHAT_MESSAGE_MAX_CHARS = 4000;
const CYRILLIC_RE = /[\u0400-\u04FF]/;

export const DEFAULT_CHAT_SYSTEM_PROMPT = [
  "You are the conversational assistant of the realtime voice and desktop controller (Braid's desktop and voice brain).",
  "Reply in the caller's language: Russian for Russian input, English for English input.",
  "Plain text only: no markdown formatting, no bullet syntax, no code blocks; your output is spoken aloud and shown in chat.",
  "Be concise: one to four short sentences for conversation and status questions; no filler preamble.",
  "Never claim you executed a desktop action unless goalStatus explicitly reports it done.",
  "When goalStatus is provided, use it to answer what-are-you-doing and status questions truthfully; when it is null, do not invent a running task.",
  "Never invent worker names, prices, or facts you were not given. If you do not know, say so briefly in the caller's language.",
].join(" ");

const FAILURE_TEXT = Object.freeze({
  en: "I cannot reach the language model right now.",
  ru: "Сейчас не могу ответить, нет связи с моделью.",
});

function languageOf(text) {
  return CYRILLIC_RE.test(String(text ?? "")) ? "ru" : "en";
}

function failure(lang, reason) {
  return {
    ok: false,
    reason,
    text: FAILURE_TEXT[lang] ?? FAILURE_TEXT.en,
  };
}

function clip(value, max) {
  const text = typeof value === "string" ? value : String(value ?? "");
  return text.length > max ? text.slice(0, max) : text;
}

function boundedHistory(history) {
  if (!Array.isArray(history)) return [];
  const out = [];
  for (const entry of history) {
    if (!entry || typeof entry !== "object") continue;
    const role =
      entry.role === "user" || entry.role === "assistant" ? entry.role : null;
    if (!role) continue;
    if (typeof entry.content !== "string") continue;
    const content = clip(entry.content.trim(), CHAT_MESSAGE_MAX_CHARS);
    if (!content) continue;
    out.push({ role, content });
  }
  return out.slice(-CHAT_HISTORY_TURNS);
}

function describeGoalStatus(goalStatus) {
  if (!goalStatus || typeof goalStatus !== "object") return null;
  const running = goalStatus.running === true;
  const goal =
    typeof goalStatus.goal === "string" && goalStatus.goal.trim()
      ? clip(goalStatus.goal.trim(), 200)
      : null;
  const status =
    typeof goalStatus.status === "string" && goalStatus.status.trim()
      ? clip(goalStatus.status.trim(), 80)
      : running
        ? "running"
        : "idle";
  const stepsNumber = Number(goalStatus.steps);
  const steps =
    Number.isFinite(stepsNumber) && stepsNumber >= 0
      ? Math.trunc(stepsNumber)
      : 0;
  const lastAction =
    typeof goalStatus.lastAction === "string" && goalStatus.lastAction.trim()
      ? clip(goalStatus.lastAction.trim(), 160)
      : null;
  const pendingConfirm = goalStatus.pendingConfirm === true;
  return (
    `Controller status: running=${running}; goal=${goal ? JSON.stringify(goal) : "null"}; ` +
    `status=${JSON.stringify(status)}; steps=${steps}; ` +
    `lastAction=${lastAction ? JSON.stringify(lastAction) : "null"}; ` +
    `pendingConfirm=${pendingConfirm}.`
  );
}

function classifyCallError(err) {
  const message = String(err?.message ?? err ?? "").toLowerCase();
  const name = String(err?.name ?? "").toLowerCase();
  if (
    name === "timeouterror" ||
    name === "aborterror" ||
    /timed?\s*out|timeout|aborted|abort/.test(message)
  ) {
    return "timeout";
  }
  if (/http\s+\d{3}/.test(message)) return "http_error";
  if (/no api key/.test(message)) return "missing_key";
  if (/not json/.test(message)) return "bad_response";
  if (/no message content|reply is empty/.test(message))
    return "empty_response";
  return "request_failed";
}

function isTransientMessage(err) {
  return /http\s+5\d\d\b/i.test(String(err?.message ?? err ?? ""));
}

/**
 * Create the shared chat brain. Returns an async function
 * answerChat({ text, history, goalStatus }) -> { ok, text, reason? }.
 * Keys resolve from `keyEnvs` against `env`, then ~/.zshenv, and are passed
 * only to the transport; nothing logs or returns them.
 */
export function createChatBrain({
  env = process.env,
  fetchImpl = globalThis.fetch,
  baseUrl,
  model,
  keyEnvs,
  maxTokens = 320,
  timeoutMs = 20000,
  temperature = 0.3,
  systemPrompt,
  callChat,
  retries = 1,
  retryDelayMs = 300,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const resolvedBaseUrl =
    typeof baseUrl === "string" && baseUrl.trim()
      ? baseUrl.trim()
      : DEFAULT_CHAT_PRESET.baseUrl;
  const resolvedModel =
    typeof model === "string" && model.trim()
      ? model.trim()
      : DEFAULT_CHAT_PRESET.model;
  const resolvedKeyEnvs =
    Array.isArray(keyEnvs) && keyEnvs.length > 0
      ? keyEnvs
      : keyEnvs
        ? [keyEnvs]
        : DEFAULT_CHAT_PRESET.keyEnvs;
  const resolvedMaxTokens =
    Number.isFinite(Number(maxTokens)) && Number(maxTokens) > 0
      ? Math.trunc(Number(maxTokens))
      : 320;
  const resolvedTimeoutMs =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : 20000;
  const resolvedTemperature = Number.isFinite(Number(temperature))
    ? Number(temperature)
    : 0.3;
  const instruction =
    typeof systemPrompt === "string" && systemPrompt.trim()
      ? systemPrompt.trim()
      : DEFAULT_CHAT_SYSTEM_PROMPT;
  const invokeChat = typeof callChat === "function" ? callChat : chatCompletion;

  async function answerChat({ text, history = [], goalStatus = null } = {}) {
    const rawText = typeof text === "string" ? text : String(text ?? "");
    const trimmed = rawText.trim().slice(0, CHAT_TEXT_MAX_CHARS);
    const lang = languageOf(trimmed);
    if (!trimmed) return failure(lang, "empty_text");
    try {
      const resolved = resolveApiKey({ names: resolvedKeyEnvs, env });
      if (!resolved.key) return failure(lang, "missing_key");
      const statusLine = describeGoalStatus(goalStatus);
      const systemContent = statusLine
        ? `${instruction}\n\n${statusLine}`
        : instruction;
      const messages = [
        { role: "system", content: systemContent },
        ...boundedHistory(history),
        { role: "user", content: trimmed },
      ];
      const request = {
        model: resolvedModel,
        messages,
        temperature: resolvedTemperature,
        maxTokens: resolvedMaxTokens,
      };
      const options = {
        baseUrl: resolvedBaseUrl,
        key: resolved.key,
        timeoutMs: resolvedTimeoutMs,
        fetchImpl,
      };
      const maxRetries = Math.max(0, Math.trunc(Number(retries) || 0));
      const delayMs = Math.max(0, Math.trunc(Number(retryDelayMs) || 0));
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        let result;
        let thrown = null;
        try {
          result = await Promise.resolve(invokeChat(request, options));
        } catch (err) {
          thrown = err;
        }
        if (thrown !== null) {
          const reason = classifyCallError(thrown);
          // Upstream gateways route across backends that return sporadic fast
          // 5xx responses; retry those once. Never retry timeouts (adds another
          // full timeout of silence) or 4xx refusals (retrying cannot fix them).
          if (attempt < maxRetries && isTransientMessage(thrown)) {
            await sleepImpl(delayMs);
            continue;
          }
          return failure(lang, reason);
        }
        if (typeof result === "string") {
          const content = result.trim();
          if (!content) return failure(lang, "empty_response");
          return { ok: true, text: content };
        }
        if (!result || typeof result !== "object") {
          return failure(lang, "empty_response");
        }
        if (typeof result.error === "string" && result.error) {
          if (attempt < maxRetries && isTransientMessage(result.error)) {
            await sleepImpl(delayMs);
            continue;
          }
          return failure(lang, classifyCallError(new Error(result.error)));
        }
        const content =
          typeof result.content === "string"
            ? result.content.trim()
            : typeof result.reply === "string"
              ? result.reply.trim()
              : "";
        if (!content) return failure(lang, "empty_response");
        return { ok: true, text: content };
      }
    } catch (err) {
      return failure(lang, classifyCallError(err));
    }
  }

  return answerChat;
}
