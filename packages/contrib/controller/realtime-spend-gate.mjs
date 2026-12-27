// Realtime duplex spending gate. The Fish Realtime WebSocket bills wall-clock
// seconds while it is open, so the driver refuses to spawn that child unless
// the owner opted into realtime mode and the Fish key carries a spend cap the
// guard can check. Default pipeline mode never touches this path.
import { basename, resolve } from "node:path";

export const FISH_SELF_URL = "https://api.fish.audio/apikey/self";

/** True when the resolved client path is the Fish Realtime WebSocket child. */
export function realtimeGateApplies(clientPath) {
  if (typeof clientPath !== "string" || !clientPath.trim()) return false;
  return basename(resolve(clientPath)) === "fish-realtime-voice.mjs";
}

function fail(reason, message, extra = {}) {
  return { ok: false, reason, message, ...extra };
}

/**
 * Decide whether the realtime WebSocket child may start. Returns
 * { ok, reason, message, spendLimitUsd?, spendRemainingUsd? } and never
 * throws; the response body never echoes the API key or account identifiers.
 */
export async function checkRealtimeSpendingGate({
  config,
  fishKey,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  requireConfigOptIn = true,
} = {}) {
  void now;
  const vc = config?.voice ?? {};
  const rt = vc.realtime ?? {};
  if (requireConfigOptIn && (vc.mode !== "realtime" || rt.enabled !== true)) {
    return fail(
      "realtime_not_opted_in",
      "Realtime voice requires voice.mode = realtime and voice.realtime.enabled = true (default mode is pipeline).",
    );
  }
  if (rt.requireKeySpendLimit === false) {
    return {
      ok: true,
      reason: "key_cap_check_disabled",
      message:
        "Key spend limit check disabled by config; credit-guard and session caps still apply.",
    };
  }
  const key = typeof fishKey === "string" ? fishKey.trim() : "";
  if (!key) {
    return fail(
      "missing_fish_api_key",
      "FISH_API_KEY not found in environment or ~/.zshenv.",
    );
  }
  let response;
  try {
    response = await fetchImpl(FISH_SELF_URL, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    return fail(
      "spend_cap_check_unavailable",
      "Could not verify Fish key spend limit right now; realtime voice refused for safety. Use default pipeline mode.",
    );
  }
  const statusOk =
    typeof response?.ok === "boolean"
      ? response.ok
      : typeof response?.status === "number" &&
        response.status >= 200 &&
        response.status < 300;
  if (!statusOk) {
    const status =
      typeof response?.status === "number" ? response.status : "unknown";
    return fail(
      "spend_cap_check_failed",
      `Fish apikey check failed (status ${status}).`,
    );
  }
  let body;
  try {
    body = await response.json();
  } catch {
    return fail(
      "spend_cap_check_failed",
      "Fish apikey check returned invalid JSON.",
    );
  }
  const rawLimit = body?.spend_limit_usd;
  const hasLimit =
    rawLimit !== null &&
    rawLimit !== undefined &&
    rawLimit !== "" &&
    Number.isFinite(Number(rawLimit)) &&
    Number(rawLimit) > 0;
  if (!hasLimit) {
    return fail(
      "spend_cap_unset",
      "Fish API key has no spend cap (spend_limit_usd is null). Set a key spend limit at https://fish.audio/app/api-keys/ to enable realtime duplex, or keep default voice.mode = pipeline (no WebSocket billing).",
    );
  }
  const remaining =
    typeof body?.spend_remaining_usd === "number"
      ? body.spend_remaining_usd
      : null;
  if (
    body?.spend_limit_exceeded === true ||
    (remaining !== null && remaining <= 0)
  ) {
    return fail(
      "spend_cap_exceeded",
      "Fish API key spend limit is reached; realtime voice refused. Raise limit in Fish dashboard or use default pipeline mode.",
      { spendLimitUsd: Number(rawLimit), spendRemainingUsd: remaining },
    );
  }
  return {
    ok: true,
    reason: "spend_cap_ok",
    message: "Key spend cap verified.",
    spendLimitUsd: Number(rawLimit),
    spendRemainingUsd: remaining,
  };
}
