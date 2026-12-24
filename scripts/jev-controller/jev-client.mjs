// Gateway client for the JEV decision endpoint, copied from the voice client's
// request shape so the controller scripts carry no dependency on the voice
// package. One POST carries a text state and a map of typed questions; the
// response returns one typed answer per question key.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_URL = "https://llm.agent-zero.ai/v1/decisions";
export const DEFAULT_MODEL = "jev-latest";
export const DEFAULT_TIMEOUT_MS = 20000;
export const KEY_NAMES = ["AGENT_ZERO_API_KEY_P0", "TYPESAFE_API_KEY"];

/** Request body for one decision. The state is text/JSON only: the endpoint
 *  ingests text, never pixels. */
export function buildRequest({ state, questions, model = DEFAULT_MODEL } = {}) {
  return { model: model || DEFAULT_MODEL, state, questions };
}

/** Map a noul probability to a three-way action at two thresholds. */
export function classify(
  p,
  { askAt = 0.7, deferBelow = 0.3, low = "escalate" } = {},
) {
  if (typeof p !== "number" || !Number.isFinite(p)) {
    throw new Error("jev: noul probability is not a finite number");
  }
  if (p >= askAt) return "yes";
  if (p <= deferBelow) return "no";
  return low;
}

function parseZshenv(text) {
  const out = {};
  if (!text) return out;
  for (const name of KEY_NAMES) {
    const m = new RegExp(`^\\s*export\\s+${name}=(.*)$`, "m").exec(text);
    if (m) out[name] = m[1].trim().replace(/^(['"])(.*)\1$/, "$2");
  }
  return out;
}

function readZshenv(env) {
  try {
    const home = env.HOME || homedir();
    return readFileSync(join(home, ".zshenv"), "utf8");
  } catch {
    return "";
  }
}

/** Resolve the gateway key from the environment, then ~/.zshenv. The key is
 *  returned to the caller only; nothing here logs or prints it. */
export function resolveKey({ env = process.env, zshenvText } = {}) {
  const zshenv = parseZshenv(
    zshenvText === undefined ? readZshenv(env) : zshenvText,
  );
  for (const name of KEY_NAMES) {
    const key = String(env[name] ?? "").trim() || zshenv[name];
    if (key) return { key, source: name };
  }
  return { key: null, source: null };
}

/**
 * One gateway call. Returns { answers, latencyMs, usage, model } and throws on
 * any network, HTTP or JSON failure. No retry: each call is one request against
 * the caller's budget.
 */
export async function decide(
  { state, questions, model = DEFAULT_MODEL },
  {
    url = DEFAULT_URL,
    key,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = fetch,
  } = {},
) {
  if (!state || typeof state !== "object") throw new Error("jev: no state");
  if (!questions || typeof questions !== "object") {
    throw new Error("jev: no questions");
  }
  if (!key) throw new Error("jev: no key");
  if (typeof fetchImpl !== "function") throw new Error("jev: no fetch");
  const body = buildRequest({ state, questions, model });
  const started = performance.now();
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(
      Math.max(1, Number(timeoutMs) || DEFAULT_TIMEOUT_MS),
    ),
  });
  const latencyMs = Math.round(performance.now() - started);
  if (!response.ok) {
    throw new Error(`jev: HTTP ${response.status} after ${latencyMs} ms`);
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`jev: response was not JSON after ${latencyMs} ms`);
  }
  if (!payload || typeof payload.answers !== "object" || !payload.answers) {
    throw new Error("jev: response has no answers map");
  }
  return {
    answers: payload.answers,
    latencyMs,
    usage: payload.usage ?? null,
    model: payload.model ?? model,
  };
}
