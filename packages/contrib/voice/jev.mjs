// System One (Jev) early-ask decision for the voice bridge. One HTTP request,
// one noul question over the caller's text, mapped to ask/skip/defer.
// The decision is a fire-and-forget optimization: any failure throws and the
// caller logs jev_error, leaving the existing ask path untouched.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_URL = "https://llm.agent-zero.ai/v1/decisions";
export const DEFAULT_MODEL = "jev-latest";
export const DEFAULT_ASK_AT = 0.7;
export const DEFAULT_DEFER_BELOW = 0.3;
export const DEFAULT_TIMEOUT_MS = 600;

// The base wording Phase 0 measured on the caller-text-only arm.
const NEEDS_BRAID = {
  type: "noul",
  instructions:
    "The latest caller utterance asks for something that requires Braid (files, projects, memory, workers, journal, schedule, local state, status or actions) rather than small talk, general knowledge or a greeting.",
  criteria: {
    true: "A request or question that needs live context or an action through Braid.",
    false:
      "Greeting, small talk, joke, general knowledge, or a request to stop the voice session.",
  },
};

const KIND = {
  type: "choice",
  instructions: "What kind of caller turn is this?",
  criteria: {
    braid_request:
      "Asks to check, report, change, or act on the owner's projects, files, memory, workers, journal, schedule, or local state.",
    smalltalk: "Greeting, thanks, joke, casual remark, or general knowledge.",
    control: "Asks to stop listening, hang up, or change the voice mode.",
  },
};

/** Request body for one decision. The state is the caller's text only; a
 *  pending Braid answer adds one boolean code fact and never the transcript. */
export function buildRequest({
  callerText,
  pendingAnswer,
  model = DEFAULT_MODEL,
  includeKind = false,
} = {}) {
  const state = { caller_text: String(callerText ?? "") };
  if (pendingAnswer) state.braid_answer_pending = true;
  const questions = includeKind
    ? { needs_braid: NEEDS_BRAID, kind: KIND }
    : { needs_braid: NEEDS_BRAID };
  return { model: model || DEFAULT_MODEL, state, questions };
}

/** Map a noul probability to an action at the two thresholds. */
export function classify(
  p,
  { askAt = DEFAULT_ASK_AT, deferBelow = DEFAULT_DEFER_BELOW } = {},
) {
  if (typeof p !== "number" || !Number.isFinite(p)) {
    throw new Error("jev: noul probability is not a finite number");
  }
  if (p >= askAt) return "ask";
  if (p <= deferBelow) return "skip";
  return "defer";
}

/**
 * One System One call. Returns { action, p, latencyMs, usage } plus `kind`
 * when asked; throws on any network, HTTP or response-shape failure.
 * @param {{ callerText: string, pendingAnswer?: boolean }} input
 * @param {{ url?: string, model?: string, key?: string, timeoutMs?: number,
 *           askAt?: number, deferBelow?: number, includeKind?: boolean,
 *           fetchImpl?: typeof fetch }} [options]
 */
export async function decide(
  { callerText, pendingAnswer } = {},
  {
    url = DEFAULT_URL,
    model = DEFAULT_MODEL,
    key,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    askAt = DEFAULT_ASK_AT,
    deferBelow = DEFAULT_DEFER_BELOW,
    includeKind = false,
    fetchImpl = fetch,
  } = {},
) {
  const text = String(callerText ?? "").trim();
  if (!text) throw new Error("jev: no caller text");
  if (!key) throw new Error("jev: no key");
  if (typeof fetchImpl !== "function") throw new Error("jev: no fetch");
  const body = buildRequest({
    callerText: text,
    pendingAnswer,
    model,
    includeKind,
  });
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
  const p = payload?.answers?.needs_braid?.noul;
  if (typeof p !== "number" || !Number.isFinite(p)) {
    throw new Error("jev: response has no needs_braid.noul");
  }
  const action = classify(p, { askAt, deferBelow });
  const result = {
    action,
    p,
    latencyMs,
    usage: payload?.usage ?? null,
  };
  if (includeKind) {
    const choice = payload?.answers?.kind?.choice;
    if (typeof choice === "string" && choice) result.kind = choice;
  }
  return result;
}

function parseZshenv(text) {
  const out = {};
  if (!text) return out;
  for (const name of ["TYPESAFE_API_KEY", "AGENT_ZERO_API_KEY_P0"]) {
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

function pickNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Resolve the feature configuration from the environment and ~/.zshenv.
 * `mode` is "off" unless FISH_VOICE_SYSTEMONE is shadow or on and a key is
 * present; `reason` says why an off mode is off. The key is never logged.
 * @param {{ env?: Record<string, string|undefined>, zshenvText?: string }} [ctx]
 */
export function loadSystemOneConfig({
  env = process.env,
  zshenvText = readZshenv(env),
} = {}) {
  const requested = String(env.FISH_VOICE_SYSTEMONE ?? "off")
    .trim()
    .toLowerCase();
  const url = String(env.FISH_VOICE_SYSTEMONE_URL ?? "").trim() || DEFAULT_URL;
  const model =
    String(env.FISH_VOICE_SYSTEMONE_MODEL ?? "").trim() || DEFAULT_MODEL;
  const askAt = pickNumber(env.FISH_VOICE_SYSTEMONE_ASK_AT, DEFAULT_ASK_AT);
  const deferBelow = pickNumber(
    env.FISH_VOICE_SYSTEMONE_DEFER_BELOW,
    DEFAULT_DEFER_BELOW,
  );
  const timeoutMs = pickNumber(
    env.FISH_VOICE_SYSTEMONE_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS,
  );
  const zshenv = parseZshenv(zshenvText);
  // The default URL is the agent-zero gateway, which takes AGENT_ZERO_API_KEY_P0;
  // the TypeSafe host takes TYPESAFE_API_KEY. Prefer the key matching the host.
  const typesafeHost = /(^|\.)typesafe\.ai$/i.test(safeHost(url));
  const names = typesafeHost
    ? ["TYPESAFE_API_KEY", "AGENT_ZERO_API_KEY_P0"]
    : ["AGENT_ZERO_API_KEY_P0", "TYPESAFE_API_KEY"];
  let key = null;
  for (const name of names) {
    key = String(env[name] ?? "").trim() || zshenv[name] || key;
    if (key) break;
  }
  const wanted = requested === "shadow" || requested === "on";
  if (!wanted) {
    return {
      mode: "off",
      reason: requested === "off" ? "switch_off" : "invalid_switch",
      url,
      model,
      askAt,
      deferBelow,
      timeoutMs,
      key: null,
    };
  }
  if (!key) {
    return {
      mode: "off",
      reason: "no_key",
      url,
      model,
      askAt,
      deferBelow,
      timeoutMs,
      key: null,
    };
  }
  return {
    mode: requested,
    reason: null,
    url,
    model,
    askAt,
    deferBelow,
    timeoutMs,
    key,
  };
}

function safeHost(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}
