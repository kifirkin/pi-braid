// Addressee gate for the voice bridge: decide from the caller's transcript
// whether the turn is addressed to the voice assistant, rather than to
// another person in the room, a call, or an audience. Two arms:
// - rule: a deterministic text rule (explicit address cue or a direct reply
//   to the assistant's own question), no network, no latency, no cost.
// - jev: one System One noul question over the caller text plus the prior
//   turn; fails open (addressed) on any error or timeout, because silencing a
//   request meant for the assistant is the costly mistake.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_URL = "https://llm.agent-zero.ai/v1/decisions";
export const DEFAULT_MODEL = "jev-latest";
export const DEFAULT_ADDRESSED_AT = 0.7;
export const DEFAULT_SUPPRESS_BELOW = 0.3;
export const DEFAULT_TIMEOUT_MS = 600;
export const DEFAULT_ARM = "jev";

/** The branch every failure and timeout takes: addressed, so the turn
 *  behaves exactly as it does today. */
export function failOpenDecision(arm = DEFAULT_ARM, error = null) {
  return {
    arm,
    addressed: true,
    action: "fail_open",
    reason: "error",
    p: null,
    latencyMs: null,
    ...(error ? { error: String(error).slice(0, 200) } : {}),
  };
}

// Address in the caller's text: the agent/assistant by name in the spellings
// speech recognition produced on the owner's recordings, an attention-getter,
// or a term of address.
const NAME_CUE =
  /(?:брейд|брайд|брэйд|брейт|брет|бред|грейд|braid|ask\s?braid)/i;
const WAKE_CUE = /(?:^|[\s,!.?—–-])эй(?:[\s,!.?]|$)/iu;
const TERM_CUE = /(?:^|[\s,!.?])милая(?:[\s,!.?]|$)/iu;

/** The explicit address cues present in a caller text. */
export function addressCues(text) {
  const value = String(text ?? "");
  return {
    name: NAME_CUE.test(value),
    wake: WAKE_CUE.test(value),
    term: TERM_CUE.test(value),
  };
}

/** True when the text names or otherwise directly addresses the assistant. */
export function hasAddressCue(text) {
  const cues = addressCues(text);
  return cues.name || cues.wake || cues.term;
}

/**
 * The deterministic arm. Addressed when the text carries an explicit address
 * cue, or the turn is a direct reply to the assistant's own question. Anything
 * else is treated as not addressed (the gate stays silent).
 * @param {{ callerText?: string, priorTurn?: { role?: string, text?: string, endsQuestion?: boolean } | null }} input
 */
export function decideRule({ callerText, priorTurn } = {}) {
  const text = String(callerText ?? "").trim();
  if (hasAddressCue(text)) {
    return { addressed: true, reason: "address_cue" };
  }
  const prior = priorTurn ?? null;
  const priorRole = prior?.role ?? null;
  const endsQuestion =
    typeof prior?.endsQuestion === "boolean"
      ? prior.endsQuestion
      : /[?？]\s*$/.test(String(prior?.text ?? "").trim());
  if ((priorRole === "assistant" || priorRole === "braid") && endsQuestion) {
    return { addressed: true, reason: "direct_reply" };
  }
  return { addressed: false, reason: "no_address_cue" };
}

const ADDRESSED = {
  type: "noul",
  instructions:
    "The latest caller utterance addresses the voice assistant (by name, wake phrase, or in direct reply to it) rather than another person in the room, someone on a phone or call, or an audience.",
  criteria: {
    true: "Spoken to the voice assistant: a request, question, command or reply meant for it, including a direct reply to what the assistant just said.",
    false:
      "Spoken to another person, a phone or room audience, reading aloud, or talking about the assistant rather than to it.",
  },
};

/**
 * Request body for one addressee decision. State is the caller's text, the
 * prior transcript entry when there is one, and the speaker id when the
 * bridge attributed one; never raw audio or embeddings.
 */
export function buildAddresseeRequest({
  callerText,
  priorTurn,
  speaker,
  model = DEFAULT_MODEL,
} = {}) {
  const state = { caller_text: String(callerText ?? "") };
  if (priorTurn && (priorTurn.role || priorTurn.text)) {
    state.prior_turn = {
      role: String(priorTurn.role ?? "unknown"),
      text: String(priorTurn.text ?? "").slice(0, 400),
    };
  }
  const personId = speaker?.personId ?? speaker;
  if (typeof personId === "string" && personId && personId !== "unknown") {
    state.speaker_person_id = personId;
  }
  return {
    model: model || DEFAULT_MODEL,
    state,
    questions: { addressed: ADDRESSED },
  };
}

/**
 * Map the addressed probability to the gate action. "suppress" only when the
 * model is confident the turn is not addressed; "defer" (the band between
 * the thresholds) behaves as addressed.
 */
export function classifyAddressee(
  p,
  {
    addressedAt = DEFAULT_ADDRESSED_AT,
    suppressBelow = DEFAULT_SUPPRESS_BELOW,
  } = {},
) {
  if (typeof p !== "number" || !Number.isFinite(p)) {
    throw new Error("addressee: noul probability is not a finite number");
  }
  if (p >= addressedAt) return "address";
  if (p <= suppressBelow) return "suppress";
  return "defer";
}

/**
 * One System One call for the addressee question. Returns
 * { action, addressed, p, latencyMs, usage }; throws on any network, HTTP,
 * timeout or response-shape failure so the call site can fail open.
 */
export async function decideJev(
  { callerText, priorTurn, speaker } = {},
  {
    url = DEFAULT_URL,
    model = DEFAULT_MODEL,
    key,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    addressedAt = DEFAULT_ADDRESSED_AT,
    suppressBelow = DEFAULT_SUPPRESS_BELOW,
    fetchImpl = fetch,
  } = {},
) {
  const text = String(callerText ?? "").trim();
  if (!text) throw new Error("addressee: no caller text");
  if (!key) throw new Error("addressee: no key");
  if (typeof fetchImpl !== "function") throw new Error("addressee: no fetch");
  const body = buildAddresseeRequest({
    callerText: text,
    priorTurn,
    speaker,
    model,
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
    throw new Error(`addressee: HTTP ${response.status} after ${latencyMs} ms`);
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`addressee: response was not JSON after ${latencyMs} ms`);
  }
  const p = payload?.answers?.addressed?.noul;
  if (typeof p !== "number" || !Number.isFinite(p)) {
    throw new Error("addressee: response has no addressed.noul");
  }
  const action = classifyAddressee(p, { addressedAt, suppressBelow });
  return {
    action,
    addressed: action !== "suppress",
    p,
    latencyMs,
    usage: payload?.usage ?? null,
  };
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

function safeHost(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

/**
 * Resolve the gate configuration from the environment. `mode` is off, shadow
 * or on. The Jev arm uses the same gateway key lookup the early-ask decision
 * uses (prefer AGENT_ZERO_API_KEY_P0 for the gateway host) and the Jev URL,
 * model and timeout env names; the thresholds and the arm are its own.
 * @param {{ env?: Record<string, string|undefined>, zshenvText?: string }} [ctx]
 */
export function loadAddresseeConfig({
  env = process.env,
  zshenvText = readZshenv(env),
} = {}) {
  const requestedRaw = String(env.FISH_VOICE_ADDRESSEE ?? "off")
    .trim()
    .toLowerCase();
  const wanted = requestedRaw === "shadow" || requestedRaw === "on";
  const mode = wanted ? requestedRaw : "off";
  const reason =
    requestedRaw === "off" ? "switch_off" : wanted ? null : "invalid_switch";
  const armRaw = String(env.FISH_VOICE_ADDRESSEE_ARM ?? "")
    .trim()
    .toLowerCase();
  const arm = armRaw === "rule" ? "rule" : DEFAULT_ARM;
  const url = String(env.FISH_VOICE_SYSTEMONE_URL ?? "").trim() || DEFAULT_URL;
  const model =
    String(env.FISH_VOICE_SYSTEMONE_MODEL ?? "").trim() || DEFAULT_MODEL;
  const timeoutMs = pickNumber(
    env.FISH_VOICE_SYSTEMONE_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS,
  );
  const addressedAt = pickNumber(
    env.FISH_VOICE_ADDRESSEE_ADDRESSED_AT,
    DEFAULT_ADDRESSED_AT,
  );
  const suppressBelow = pickNumber(
    env.FISH_VOICE_ADDRESSEE_SUPPRESS_BELOW,
    DEFAULT_SUPPRESS_BELOW,
  );
  const zshenv = parseZshenv(zshenvText);
  const typesafeHost = /(^|\.)typesafe\.ai$/i.test(safeHost(url));
  const names = typesafeHost
    ? ["TYPESAFE_API_KEY", "AGENT_ZERO_API_KEY_P0"]
    : ["AGENT_ZERO_API_KEY_P0", "TYPESAFE_API_KEY"];
  let key = null;
  for (const name of names) {
    key = String(env[name] ?? "").trim() || zshenv[name] || key;
    if (key) break;
  }
  if (!wanted) {
    return {
      mode: "off",
      reason,
      arm,
      url,
      model,
      timeoutMs,
      addressedAt,
      suppressBelow,
      key: null,
    };
  }
  if (arm === "jev" && !key) {
    return {
      mode: "off",
      reason: "no_key",
      arm,
      url,
      model,
      timeoutMs,
      addressedAt,
      suppressBelow,
      key: null,
    };
  }
  return {
    mode,
    reason: null,
    arm,
    url,
    model,
    timeoutMs,
    addressedAt,
    suppressBelow,
    key: arm === "jev" ? key : null,
  };
}
