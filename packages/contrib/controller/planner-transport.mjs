import { PLANNER_SYSTEM_PROMPT } from "./planner-prompt.mjs";

const DEFAULT_KEY_ENVS = ["AGENT_ZERO_API_KEY_P0"];

export function extractJsonObject(text) {
  if (typeof text !== "string" || !text) return null;
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf("{", cursor);
    if (start === -1) return null;
    let depth = 0;
    let inString = false;
    let escape = false;
    let end = -1;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escape) escape = false;
        else if (ch === "\\") escape = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
        if (depth < 0) break;
      }
    }
    if (end !== -1) {
      try {
        const parsed = JSON.parse(text.slice(start, end + 1));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed;
        }
      } catch {
        // Decoy braces in prose fail strict JSON.parse; scan the next "{".
      }
    }
    cursor = start + 1;
  }
  return null;
}

export function resolveReasoningEffort(model, configured) {
  if (typeof configured === "string" && configured.trim()) {
    return configured.trim();
  }
  if (
    typeof model === "string" &&
    /^qwen-3[.-]8/.test(model.trim().toLowerCase())
  ) {
    return "none";
  }
  return null;
}

function fetchWithAbort(promise, signal) {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      resolve(null);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function contentToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        return part && typeof part.text === "string" ? part.text : "";
      })
      .join("");
  }
  return "";
}

function redactSnippet(text, secret, maxLen) {
  return String(text ?? "")
    .slice(0, maxLen)
    .split(secret)
    .join("[redacted]");
}

/**
 * Create a non-streaming planner chat transport.
 * Returns { complete({ userContent, signal, model, systemPrompt }) } where
 * complete resolves to { ok: true, text, parsed, model, usage, latencyMs } or
 * { ok: false, reason, detail?, model?, attempts?, modelsTried? }.
 */
export function createGenerativePlannerTransport(options = {}) {
  const {
    baseUrl = "https://llm.agent-zero.ai/v1",
    model = "qwen3-vl-235b-a22b",
    fallbackModels = ["qwen-3-8-flash"],
    keyEnvs = DEFAULT_KEY_ENVS,
    apiKey = null,
    env = process.env,
    maxTokens = 1536,
    timeoutMs = 25000,
    reasoningEffort = null,
    temperature = 0,
    systemPrompt = PLANNER_SYSTEM_PROMPT,
    responseFormat = null,
    fetchImpl = globalThis.fetch,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
    now = () => Date.now(),
  } = options;
  const endpoint = `${String(baseUrl).replace(/\/+$/, "")}/chat/completions`;

  function resolveApiKey() {
    const explicit =
      typeof apiKey === "string" && apiKey.trim() ? apiKey : null;
    let fromEnv = null;
    if (Array.isArray(keyEnvs) && env) {
      fromEnv =
        keyEnvs
          .map((name) => env[name])
          .find((v) => typeof v === "string" && v.trim()) ?? null;
    }
    return String(explicit || fromEnv || "").trim();
  }

  async function complete({
    userContent,
    signal = null,
    model: modelOverride = null,
    systemPrompt: systemOverride = null,
  } = {}) {
    const apiKeyValue = resolveApiKey();
    if (!apiKeyValue) return { ok: false, reason: "missing_api_key" };

    const candidates = [];
    for (const item of [modelOverride || model, ...(fallbackModels || [])]) {
      if (
        typeof item === "string" &&
        item.trim() &&
        !candidates.includes(item.trim())
      ) {
        candidates.push(item.trim());
      }
      if (candidates.length >= 3) break;
    }
    const sysText =
      systemOverride !== null && systemOverride !== undefined
        ? systemOverride
        : systemPrompt;
    let attempts = 0;
    const modelsTried = [];
    let lastReason = "transport_error";
    let lastDetail = "";

    for (const candidate of candidates) {
      modelsTried.push(candidate);
      let omitReasoning = false;
      let omitResponseFormat = false;
      let lowReasoningFallback = false;
      let bumpedTokens = false;
      for (let attempt = 1; attempt <= 4; attempt++) {
        if (signal?.aborted) {
          return {
            ok: false,
            reason: "aborted",
            model: candidate,
            attempts,
            modelsTried,
          };
        }
        const body = {
          model: candidate,
          messages: [
            { role: "system", content: sysText },
            { role: "user", content: userContent },
          ],
          temperature,
          max_tokens: bumpedTokens ? maxTokens * 2 : maxTokens,
          stream: false,
        };
        const re = lowReasoningFallback
          ? "low"
          : resolveReasoningEffort(candidate, reasoningEffort);
        if (re && (!omitReasoning || lowReasoningFallback)) {
          body.reasoning_effort = re;
        }
        if (responseFormat === "json_object" && !omitResponseFormat) {
          body.response_format = { type: "json_object" };
        }

        const ctrl = new AbortController();
        let timedOut = false;
        const timer = setTimeoutImpl(() => {
          timedOut = true;
          ctrl.abort();
        }, timeoutMs);
        let detachExternal = null;
        if (signal) {
          const onExternalAbort = () => ctrl.abort();
          if (signal.aborted) ctrl.abort();
          else {
            signal.addEventListener("abort", onExternalAbort, { once: true });
            detachExternal = () =>
              signal.removeEventListener("abort", onExternalAbort);
          }
        }

        try {
          attempts++;
          const tStart = now();
          const res = await fetchWithAbort(
            fetchImpl(endpoint, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${apiKeyValue}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify(body),
              signal: ctrl.signal,
            }),
            ctrl.signal,
          );
          if (!res) {
            lastReason = signal?.aborted ? "aborted" : "timeout";
            lastDetail = "";
            if (lastReason === "aborted") {
              return {
                ok: false,
                reason: "aborted",
                model: candidate,
                attempts,
                modelsTried,
              };
            }
            break;
          }

          if (!res.ok) {
            let rawText = "";
            try {
              rawText = await res.text();
            } catch {
              // Keep snippet empty when an error body cannot be read.
            }
            if (timedOut) {
              lastReason = "timeout";
              lastDetail = "";
              break;
            }
            if (signal?.aborted) {
              return {
                ok: false,
                reason: "aborted",
                model: candidate,
                attempts,
                modelsTried,
              };
            }
            const snippet = redactSnippet(rawText, apiKeyValue, 1000);
            const status = res.status;
            if (status === 400 && body.reasoning_effort !== undefined) {
              if (
                /reasoning/i.test(snippet) &&
                /mandatory/i.test(snippet) &&
                !lowReasoningFallback
              ) {
                lowReasoningFallback = true;
                continue;
              }
              if (
                !omitReasoning &&
                (/reasoning_effort/i.test(snippet) ||
                  (/reasoning/i.test(snippet) &&
                    /invalid|unsupported|not supported/i.test(snippet)))
              ) {
                omitReasoning = true;
                continue;
              }
            }
            if (
              status === 400 &&
              body.response_format !== undefined &&
              !omitResponseFormat &&
              /response_format|response format|json_object|structured|schema/i.test(
                snippet,
              )
            ) {
              omitResponseFormat = true;
              continue;
            }
            if (status === 401 || status === 402 || status === 403) {
              return {
                ok: false,
                reason: `http_${status}`,
                detail: snippet,
                model: candidate,
              };
            }
            lastReason = `http_${status}`;
            lastDetail = snippet;
            break;
          }

          let data = null;
          try {
            data = await res.json();
          } catch {
            data = null;
          }
          const latencyMs = now() - tStart;
          if (timedOut) {
            lastReason = "timeout";
            lastDetail = "";
            break;
          }
          if (signal?.aborted) {
            return {
              ok: false,
              reason: "aborted",
              model: candidate,
              attempts,
              modelsTried,
            };
          }
          if (!data || typeof data !== "object") {
            lastReason = "invalid_response_json";
            lastDetail = "";
            break;
          }
          const choice = data?.choices?.[0];
          const finishReason = choice?.finish_reason ?? null;
          const content = contentToText(choice?.message?.content);
          const parsed = extractJsonObject(content);
          if (!content.trim() || !parsed) {
            if (!bumpedTokens && finishReason === "length" && attempt < 4) {
              // Reasoning tokens ate the completion budget; retry once with
              // higher max_tokens and low reasoning effort before failover.
              bumpedTokens = true;
              lowReasoningFallback = true;
              continue;
            }
            lastReason = content.trim()
              ? "invalid_planner_json"
              : finishReason === "length"
                ? "length_truncated"
                : "empty_content";
            lastDetail = redactSnippet(content, apiKeyValue, 200);
            break;
          }
          return {
            ok: true,
            text: content,
            parsed,
            model: candidate,
            usage: data?.usage ?? null,
            latencyMs,
          };
        } catch (err) {
          if (signal?.aborted && !timedOut) {
            return {
              ok: false,
              reason: "aborted",
              model: candidate,
              attempts,
              modelsTried,
            };
          }
          lastReason = timedOut ? "timeout" : "network_error";
          lastDetail =
            err && typeof err.name === "string"
              ? err.name.slice(0, 80)
              : "fetch_error";
          break;
        } finally {
          clearTimeoutImpl(timer);
          if (detachExternal) detachExternal();
        }
      }
    }

    return {
      ok: false,
      reason: lastReason,
      detail: lastDetail,
      attempts,
      modelsTried,
    };
  }

  return { complete };
}
