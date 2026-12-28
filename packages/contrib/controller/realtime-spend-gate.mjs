// Realtime duplex spending gate and local connected-time budget ledger. Fish
// Realtime WebSocket bills wall-clock seconds from session creation to close
// (about $1.20/session hour including silence), so our own daily ledger and
// hard cutoff timer bound spend even when the owner sets no provider key cap.
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";

export const FISH_SELF_URL = "https://api.fish.audio/apikey/self";
export const REALTIME_USD_MICROS_PER_HOUR = 1_200_000;
const MICROS_PER_SECOND_NUMERATOR = 1000;
const MICROS_PER_SECOND_DENOMINATOR = 3;
const DEFAULT_DAILY_MAX_USD = 2;
const DEFAULT_RESERVE_USD = 0.01;

const defaultFs = {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
};

/** True when the resolved client path is the Fish Realtime WebSocket child. */
export function realtimeGateApplies(clientPath) {
  if (typeof clientPath !== "string" || !clientPath.trim()) return false;
  return basename(resolve(clientPath)) === "fish-realtime-voice.mjs";
}

function fail(reason, message, extra = {}) {
  return { ok: false, reason, message, ...extra };
}

function utcDay(ms) {
  return new Date(Number.isFinite(ms) ? ms : Date.now())
    .toISOString()
    .slice(0, 10);
}

/** Integer micro-USD for whole ceiling seconds at $1.20 / 3600s (30s = $0.01). */
export function realtimeCostMicros(connectedSeconds) {
  const seconds = Math.max(0, Math.ceil(Number(connectedSeconds) || 0));
  return Math.ceil(
    (seconds * MICROS_PER_SECOND_NUMERATOR) / MICROS_PER_SECOND_DENOMINATOR,
  );
}

function emptyLedger(day) {
  return { day, spentMicros: 0, sessions: Object.create(null) };
}

function readLedgerFromDisk(ledgerPath, today, fsImpl) {
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(ledgerPath, "utf8"));
    if (parsed && parsed.day === today) {
      const spent = Number(parsed.spentMicros);
      return {
        day: today,
        spentMicros:
          Number.isFinite(spent) && spent > 0 ? Math.round(spent) : 0,
        sessions:
          parsed.sessions && typeof parsed.sessions === "object"
            ? { ...parsed.sessions }
            : Object.create(null),
      };
    }
  } catch {
    // missing or corrupt ledger starts an empty UTC day; errors never expose keys
  }
  return emptyLedger(today);
}

function writeLedgerToDisk(ledgerPath, ledger, fsImpl) {
  fsImpl.mkdirSync(dirname(ledgerPath), {
    recursive: true,
    mode: 0o700,
  });
  const tmpPath = `${ledgerPath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  fsImpl.writeFileSync(tmpPath, JSON.stringify(ledger), { mode: 0o600 });
  fsImpl.chmodSync?.(tmpPath, 0o600);
  fsImpl.renameSync(tmpPath, ledgerPath);
  fsImpl.chmodSync?.(ledgerPath, 0o600);
}

function localBudgetPrecheck({
  dailyMaxSpendUsd,
  minSessionReserveUsd = DEFAULT_RESERVE_USD,
  spentMicros = 0,
  ledgerPath = null,
  nowMs = Date.now(),
  fsImpl = defaultFs,
}) {
  const dailyMax = Number(dailyMaxSpendUsd ?? DEFAULT_DAILY_MAX_USD);
  const dailyMaxMicros = Math.round(dailyMax * 1_000_000);
  const reserveMicros = Math.max(
    0,
    Math.round((Number(minSessionReserveUsd) || 0) * 1_000_000),
  );
  const stored = ledgerPath
    ? readLedgerFromDisk(ledgerPath, utcDay(nowMs), fsImpl)
    : { spentMicros: Math.max(0, Number(spentMicros) || 0) };
  const spent = stored.spentMicros;
  const remainingMicros = Math.max(0, dailyMaxMicros - spent);
  const remainingUsd = Number((remainingMicros / 1_000_000).toFixed(6));
  const spentUsd = Number((spent / 1_000_000).toFixed(6));
  if (
    !Number.isFinite(dailyMaxMicros) ||
    dailyMaxMicros <= 0 ||
    spent + reserveMicros >= dailyMaxMicros
  ) {
    return fail(
      "realtime_daily_budget_exceeded",
      `Realtime local daily budget refused a new WebSocket session (spent today $${spentUsd.toFixed(4)} of $${dailyMax}).`,
      { spentUsdToday: spentUsd, remainingUsd },
    );
  }
  return { ok: true, remainingMicros, spentUsdToday: spentUsd, remainingUsd };
}

/**
 * Connected-time ledger and hard wall-clock cutoff timer for WS sessions.
 * Bills once per session id with ceil-second rounding; timer and close events
 * are idempotent because endSession snapshots and clears active immediately.
 */
export function createRealtimeLocalBudget({
  dailyMaxSpendUsd = DEFAULT_DAILY_MAX_USD,
  maxSessionMinutes = 20,
  ledgerPath = null,
  minSessionReserveUsd = DEFAULT_RESERVE_USD,
  now = () => Date.now(),
  onCutoff = () => {},
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (handle) => clearTimeout(handle),
  fsImpl = defaultFs,
} = {}) {
  let active = null;
  let timer = null;
  let seq = 0;
  let memoryLedger = emptyLedger(utcDay(now()));

  function readToday() {
    const today = utcDay(now());
    if (ledgerPath) return readLedgerFromDisk(ledgerPath, today, fsImpl);
    if (memoryLedger.day !== today) memoryLedger = emptyLedger(today);
    return { ...memoryLedger, sessions: { ...memoryLedger.sessions } };
  }

  function saveToday(ledger) {
    if (ledgerPath) writeLedgerToDisk(ledgerPath, ledger, fsImpl);
    else memoryLedger = ledger;
  }

  function clearCutoffTimer() {
    if (timer !== null) {
      try {
        clearTimer(timer);
      } catch {
        // clearing an already-fired timer is best-effort
      }
      timer = null;
    }
  }

  function canStartSession() {
    return localBudgetPrecheck({
      dailyMaxSpendUsd,
      minSessionReserveUsd,
      ledgerPath,
      spentMicros: readToday().spentMicros,
      nowMs: now(),
      fsImpl,
    });
  }

  function beginSession({ sessionId = null } = {}) {
    if (active) endSession("superseded");
    const gate = canStartSession();
    if (!gate.ok) return gate;
    const budgetSeconds = Math.floor(
      (gate.remainingMicros * MICROS_PER_SECOND_DENOMINATOR) /
        MICROS_PER_SECOND_NUMERATOR,
    );
    const mins = Number(maxSessionMinutes);
    const maxSessionSeconds =
      Number.isFinite(mins) && mins > 0 ? Math.round(mins * 60) : 20 * 60;
    if (budgetSeconds < 1) {
      return fail(
        "realtime_daily_budget_exceeded",
        "Realtime remaining daily budget cannot cover one billed second.",
        { spentUsdToday: gate.spentUsdToday, remainingUsd: gate.remainingUsd },
      );
    }
    const allowedSeconds = Math.max(
      1,
      Math.min(budgetSeconds, maxSessionSeconds),
    );
    const id = sessionId ?? `rt-${now()}-${++seq}`;
    active = { id, startedAtMs: now(), billed: false };
    const cutoffMs = Math.min(2_147_000_000, allowedSeconds * 1000);
    timer = setTimer(() => {
      const current = active;
      if (!current) return;
      endSession("budget_cutoff");
      try {
        onCutoff({ reason: "realtime_budget_cutoff", sessionId: current.id });
      } catch {
        // cutoff callback errors must not corrupt the already-written ledger
      }
    }, cutoffMs);
    if (typeof timer?.unref === "function") timer.unref();
    return {
      ok: true,
      sessionId: id,
      cutoffMs,
      budgetSeconds,
      maxSessionSeconds,
    };
  }

  function endSession(reason = "closed") {
    if (!active) return null;
    const session = active;
    active = null;
    clearCutoffTimer();
    if (session.billed) return null;
    session.billed = true;
    const elapsedMs = Math.max(0, now() - session.startedAtMs);
    const seconds = Math.ceil(elapsedMs / 1000);
    const micros = realtimeCostMicros(seconds);
    const ledger = readToday();
    if (ledger.sessions[session.id] === undefined) {
      ledger.sessions[session.id] = micros;
      ledger.spentMicros += micros;
      saveToday(ledger);
    }
    return {
      sessionId: session.id,
      seconds,
      micros,
      usd: Number((micros / 1_000_000).toFixed(6)),
      reason,
    };
  }

  return {
    canStartSession,
    beginSession,
    endSession,
    spentTodayMicros: () => readToday().spentMicros,
    isActive: () => active !== null,
    activeSessionId: () => active?.id ?? null,
    dispose: () => {
      endSession("dispose");
      clearCutoffTimer();
    },
  };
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
  ledgerPath = null,
  minSessionReserveUsd = DEFAULT_RESERVE_USD,
  fsImpl = defaultFs,
} = {}) {
  const vc = config?.voice ?? {};
  const rt = vc.realtime ?? {};
  if (requireConfigOptIn && (vc.mode !== "realtime" || rt.enabled !== true)) {
    return fail(
      "realtime_not_opted_in",
      "Realtime voice requires voice.mode = realtime and voice.realtime.enabled = true (default mode is pipeline).",
    );
  }
  const localCheck = localBudgetPrecheck({
    dailyMaxSpendUsd: rt.dailyMaxSpendUsd,
    minSessionReserveUsd,
    ledgerPath,
    nowMs: now(),
    fsImpl,
  });
  if (!localCheck.ok) return localCheck;
  if (rt.requireKeySpendLimit === false) {
    return {
      ok: true,
      reason: "key_cap_check_disabled",
      message:
        "Key spend limit check disabled by config; local daily ledger, credit-guard and session caps still apply.",
      spentUsdToday: localCheck.spentUsdToday,
      remainingUsd: localCheck.remainingUsd,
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
      signal: globalThis.AbortSignal.timeout(8000),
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
