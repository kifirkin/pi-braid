// Local credit and spend guard for the Fish Realtime voice bridge.
//
// Fish bills an open realtime WebSocket per wall-clock second, silence
// included, and keeps billing past a zero wallet into negative balance. The
// guard keeps the wallet above a floor, caps each paid session's lifetime,
// and tracks a daily spend ceiling from observed wallet drops. It reads the
// wallet through the public API only: one apikey/self lookup for the account
// id, then wallet/<id>/api-credit on every poll.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const CREDIT_GUARD_DEFAULTS = Object.freeze({
  minCreditUsd: 0.5,
  maxSessionSec: 180,
  sessionCooldownSec: 20,
  dailyMaxSpendUsd: 1.0,
  pollMs: 5000,
  recheckMs: 15000,
  creditTimeoutMs: 4000,
  creditStaleMs: 15000,
  knownGoodMs: 60000,
  failLimit: 6,
  apiBase: "https://api.fish.audio",
});

export const CREDIT_GUARD_ENV = Object.freeze({
  guard: "FISH_VOICE_CREDIT_GUARD",
  minCreditUsd: "FISH_VOICE_MIN_CREDIT_USD",
  maxSessionSec: "FISH_VOICE_MAX_SESSION_SEC",
  sessionCooldownSec: "FISH_VOICE_SESSION_COOLDOWN_SEC",
  dailyMaxSpendUsd: "FISH_VOICE_DAILY_MAX_SPEND_USD",
  pollMs: "FISH_VOICE_CREDIT_POLL_MS",
  recheckMs: "FISH_VOICE_CREDIT_RECHECK_MS",
  creditTimeoutMs: "FISH_VOICE_CREDIT_TIMEOUT_MS",
  failLimit: "FISH_VOICE_CREDIT_FAIL_LIMIT",
  apiBase: "FISH_VOICE_CREDIT_API_BASE",
  stateFile: "FISH_VOICE_CREDIT_STATE_FILE",
  userId: "FISH_VOICE_CREDIT_USER_ID",
});

const OFF_VALUES = new Set(["off", "0", "false", "no"]);
const ON_VALUES = new Set(["on", "force", "1", "true", "yes"]);

function envNumber(env, name, fallback) {
  const raw = env?.[name];
  if (raw === undefined || String(raw).trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function roundUsd(value) {
  return Math.round(value * 1e8) / 1e8;
}

/** Local calendar day, so the spend ceiling follows the machine's midnight. */
export function localDayString(ms) {
  const date = new Date(ms);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function isLoopbackHost(hostname) {
  return (
    hostname === "127.0.0.1" ||
    hostname === "localhost" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

export function isLoopbackUrl(rawUrl) {
  try {
    return isLoopbackHost(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

/**
 * Resolve the guard switches from the environment.
 *
 * The guard is on by default. A loopback WebSocket URL with no explicit
 * enable keeps local test fixtures off the live wallet API; setting the guard
 * to on/force disables that exemption. An explicit off disables the guard
 * completely.
 */
export function parseCreditGuardConfig(env = process.env, { wsUrl = "" } = {}) {
  const rawMode = String(env?.[CREDIT_GUARD_ENV.guard] ?? "")
    .trim()
    .toLowerCase();
  const explicitlyOff = OFF_VALUES.has(rawMode);
  const explicitlyOn = ON_VALUES.has(rawMode);
  const loopback = isLoopbackUrl(wsUrl);
  const enabled = !explicitlyOff && !(loopback && !explicitlyOn);
  return {
    enabled,
    disabled: explicitlyOff,
    bypassed: !enabled && !explicitlyOff ? "loopback" : null,
    minCreditUsd: envNumber(
      env,
      CREDIT_GUARD_ENV.minCreditUsd,
      CREDIT_GUARD_DEFAULTS.minCreditUsd,
    ),
    maxSessionSec: envNumber(
      env,
      CREDIT_GUARD_ENV.maxSessionSec,
      CREDIT_GUARD_DEFAULTS.maxSessionSec,
    ),
    sessionCooldownSec: envNumber(
      env,
      CREDIT_GUARD_ENV.sessionCooldownSec,
      CREDIT_GUARD_DEFAULTS.sessionCooldownSec,
    ),
    dailyMaxSpendUsd: envNumber(
      env,
      CREDIT_GUARD_ENV.dailyMaxSpendUsd,
      CREDIT_GUARD_DEFAULTS.dailyMaxSpendUsd,
    ),
    pollMs: envNumber(
      env,
      CREDIT_GUARD_ENV.pollMs,
      CREDIT_GUARD_DEFAULTS.pollMs,
    ),
    recheckMs: envNumber(
      env,
      CREDIT_GUARD_ENV.recheckMs,
      CREDIT_GUARD_DEFAULTS.recheckMs,
    ),
    creditTimeoutMs: envNumber(
      env,
      CREDIT_GUARD_ENV.creditTimeoutMs,
      CREDIT_GUARD_DEFAULTS.creditTimeoutMs,
    ),
    failLimit: envNumber(
      env,
      CREDIT_GUARD_ENV.failLimit,
      CREDIT_GUARD_DEFAULTS.failLimit,
    ),
    apiBase:
      String(env?.[CREDIT_GUARD_ENV.apiBase] ?? "").trim() ||
      CREDIT_GUARD_DEFAULTS.apiBase,
    stateFile: String(env?.[CREDIT_GUARD_ENV.stateFile] ?? "").trim() || null,
    userId: String(env?.[CREDIT_GUARD_ENV.userId] ?? "").trim() || null,
  };
}

/**
 * Create the guard. All side effects go through injected now/fetch/stateFile
 * so unit tests stay deterministic and offline.
 */
export function createCreditGuard(options = {}) {
  const enabled = options.enabled !== false;
  const now = typeof options.now === "function" ? options.now : Date.now;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const log = typeof options.log === "function" ? options.log : () => {};
  const config = {
    minCreditUsd: options.minCreditUsd ?? CREDIT_GUARD_DEFAULTS.minCreditUsd,
    maxSessionSec: options.maxSessionSec ?? CREDIT_GUARD_DEFAULTS.maxSessionSec,
    sessionCooldownSec:
      options.sessionCooldownSec ?? CREDIT_GUARD_DEFAULTS.sessionCooldownSec,
    dailyMaxSpendUsd:
      options.dailyMaxSpendUsd ?? CREDIT_GUARD_DEFAULTS.dailyMaxSpendUsd,
    pollMs: options.pollMs ?? CREDIT_GUARD_DEFAULTS.pollMs,
    recheckMs: options.recheckMs ?? CREDIT_GUARD_DEFAULTS.recheckMs,
    creditTimeoutMs:
      options.creditTimeoutMs ?? CREDIT_GUARD_DEFAULTS.creditTimeoutMs,
    creditStaleMs: options.creditStaleMs ?? CREDIT_GUARD_DEFAULTS.creditStaleMs,
    knownGoodMs: options.knownGoodMs ?? CREDIT_GUARD_DEFAULTS.knownGoodMs,
    failLimit: options.failLimit ?? CREDIT_GUARD_DEFAULTS.failLimit,
    apiBase: String(options.apiBase ?? CREDIT_GUARD_DEFAULTS.apiBase).replace(
      /\/+$/,
      "",
    ),
    apiKey: options.apiKey ?? "",
    userId: options.userId ?? null,
    stateFile: options.stateFile ?? null,
  };

  if (!enabled) {
    return {
      enabled: false,
      ...config,
      snapshot: () => null,
      beforeConnect: async () => ({ ok: true, disabled: true }),
      pollWhileOpen: async () => ({ close: null, disabled: true }),
      maybeRolloverDay: () => false,
    };
  }

  let state = null;
  let lastGoodCredit = null;
  let lastGoodAt = 0;
  let consecutiveFailures = 0;
  let cachedUserId = config.userId;

  function readPersisted() {
    if (!config.stateFile) return null;
    try {
      const parsed = JSON.parse(readFileSync(config.stateFile, "utf8"));
      if (!parsed || typeof parsed !== "object") return null;
      const spent = Number(parsed.spentTodayUsd);
      const last =
        parsed.lastCredit === null || parsed.lastCredit === undefined
          ? null
          : Number(parsed.lastCredit);
      return {
        day: typeof parsed.day === "string" ? parsed.day : null,
        spentTodayUsd: Number.isFinite(spent) && spent >= 0 ? spent : 0,
        lastCredit: last !== null && Number.isFinite(last) ? last : null,
        updatedAt:
          typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
      };
    } catch {
      return null;
    }
  }

  function persist() {
    if (!config.stateFile) return;
    try {
      mkdirSync(dirname(config.stateFile), { recursive: true, mode: 0o700 });
      const tmp = `${config.stateFile}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
      renameSync(tmp, config.stateFile);
    } catch (err) {
      log("credit_state_write_failed", {
        error: String(err?.message ?? err).slice(0, 200),
      });
    }
  }

  const initialDay = localDayString(now());
  const loaded = readPersisted();
  if (loaded && loaded.day === initialDay) {
    state = {
      day: initialDay,
      spentTodayUsd: loaded.spentTodayUsd,
      lastCredit: loaded.lastCredit,
      updatedAt: loaded.updatedAt ?? new Date(now()).toISOString(),
    };
  } else {
    const hadStaleDay = Boolean(loaded && loaded.day !== initialDay);
    state = {
      day: initialDay,
      spentTodayUsd: 0,
      lastCredit: null,
      updatedAt: new Date(now()).toISOString(),
    };
    if (hadStaleDay) persist();
  }

  function maybeRollover() {
    const today = localDayString(now());
    if (state.day === today) return false;
    // A new local day resets the spend ceiling. The first wallet reading of
    // the day becomes the fresh baseline; credits never accrue as spend.
    state = {
      day: today,
      spentTodayUsd: 0,
      lastCredit: null,
      updatedAt: new Date(now()).toISOString(),
    };
    persist();
    return true;
  }

  async function requestJson(url) {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(config.creditTimeoutMs),
    });
    if (!response || !response.ok) {
      throw new Error(
        `credit endpoint HTTP ${response?.status ?? "error"} at ${new URL(url).pathname}`,
      );
    }
    return response.json();
  }

  async function fetchCreditUsd() {
    if (!config.apiKey) throw new Error("missing Fish API key");
    if (!cachedUserId) {
      const self = await requestJson(`${config.apiBase}/apikey/self`);
      const accountId = self?.team_id ?? self?.user_id;
      if (!accountId) throw new Error("apikey/self has no account id");
      cachedUserId = String(accountId);
    }
    const wallet = await requestJson(
      `${config.apiBase}/wallet/${encodeURIComponent(cachedUserId)}/api-credit`,
    );
    const credit = Number(wallet?.available_credit);
    if (!Number.isFinite(credit)) {
      throw new Error("wallet response has no available_credit");
    }
    return credit;
  }

  function recordCredit(credit) {
    maybeRollover();
    if (state.lastCredit !== null) {
      const drop = Math.max(0, state.lastCredit - credit);
      if (drop > 0) state.spentTodayUsd = roundUsd(state.spentTodayUsd + drop);
    }
    state.lastCredit = credit;
    state.updatedAt = new Date(now()).toISOString();
    lastGoodCredit = credit;
    lastGoodAt = now();
    consecutiveFailures = 0;
    persist();
  }

  function belowFloor(credit) {
    // At the floor the next billed second crosses it, so the floor is
    // inclusive: the guard requires a balance strictly above minCreditUsd.
    return credit <= config.minCreditUsd;
  }

  function snapshot() {
    return {
      day: state.day,
      spentTodayUsd: state.spentTodayUsd,
      lastCredit: state.lastCredit,
      updatedAt: state.updatedAt,
      consecutiveFailures,
      lastGoodCredit,
      lastGoodAt,
    };
  }

  /**
   * Gate before opening a paid WebSocket. A known-good reading up to
   * creditStaleMs old is reused; otherwise the wallet is polled now.
   */
  async function beforeConnect(options = {}) {
    const forceRefresh = options?.forceRefresh === true;
    maybeRollover();
    if (state.spentTodayUsd >= config.dailyMaxSpendUsd) {
      return {
        ok: false,
        reason: "daily_budget",
        spentTodayUsd: state.spentTodayUsd,
        dailyMaxSpendUsd: config.dailyMaxSpendUsd,
      };
    }
    let credit;
    if (
      !forceRefresh &&
      lastGoodCredit !== null &&
      now() - lastGoodAt <= config.creditStaleMs
    ) {
      credit = lastGoodCredit;
    } else {
      try {
        credit = await fetchCreditUsd();
        recordCredit(credit);
      } catch (err) {
        consecutiveFailures += 1;
        const error = String(err?.message ?? err).slice(0, 200);
        const freshKnownGood =
          lastGoodCredit !== null &&
          now() - lastGoodAt <= config.knownGoodMs &&
          !belowFloor(lastGoodCredit);
        if (!freshKnownGood || consecutiveFailures >= config.failLimit) {
          return {
            ok: false,
            reason: "credit_check_unavailable",
            error,
            failures: consecutiveFailures,
          };
        }
        credit = lastGoodCredit;
      }
    }
    if (belowFloor(credit)) {
      return {
        ok: false,
        reason: "credit_floor",
        credit,
        minCreditUsd: config.minCreditUsd,
      };
    }
    if (state.spentTodayUsd >= config.dailyMaxSpendUsd) {
      return {
        ok: false,
        reason: "daily_budget",
        credit,
        spentTodayUsd: state.spentTodayUsd,
        dailyMaxSpendUsd: config.dailyMaxSpendUsd,
      };
    }
    return { ok: true, credit, spentTodayUsd: state.spentTodayUsd };
  }

  /**
   * Poll while a paid session is open. Always reads the wallet: the 5 s poll
   * is what bounds overspend during a session.
   */
  async function pollWhileOpen() {
    maybeRollover();
    let credit;
    try {
      credit = await fetchCreditUsd();
    } catch (err) {
      consecutiveFailures += 1;
      const close =
        consecutiveFailures >= config.failLimit
          ? "credit_check_unavailable"
          : null;
      return {
        close,
        failures: consecutiveFailures,
        error: String(err?.message ?? err).slice(0, 200),
        credit: state.lastCredit,
        spentTodayUsd: state.spentTodayUsd,
      };
    }
    recordCredit(credit);
    if (state.spentTodayUsd >= config.dailyMaxSpendUsd) {
      return {
        close: "daily_budget",
        credit,
        spentTodayUsd: state.spentTodayUsd,
        dailyMaxSpendUsd: config.dailyMaxSpendUsd,
      };
    }
    if (belowFloor(credit)) {
      return {
        close: "credit_floor",
        credit,
        minCreditUsd: config.minCreditUsd,
        spentTodayUsd: state.spentTodayUsd,
      };
    }
    return { close: null, credit, spentTodayUsd: state.spentTodayUsd };
  }

  return {
    enabled: true,
    ...config,
    stateFile: config.stateFile,
    beforeConnect,
    pollWhileOpen,
    maybeRolloverDay: maybeRollover,
    snapshot,
    dayString: () => localDayString(now()),
  };
}
