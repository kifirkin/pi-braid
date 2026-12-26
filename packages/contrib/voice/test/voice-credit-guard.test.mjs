// Credit floor, session duration cap, daily spend ceiling and credit-check
// fail-safe tests for the Fish voice child. Pure guard unit tests use an
// injected clock and fetch over a temporary state file; child integration
// tests run against loopback mock WebSocket and wallet HTTP servers only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { test } from "node:test";

import {
  createCreditGuard,
  localDayString,
  parseCreditGuardConfig,
} from "../credit-guard.mjs";

const require = createRequire(import.meta.url);
const { WebSocketServer } = require("ws");

const VOICE_SRC = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const CLIENT = join(VOICE_SRC, "fish-realtime-voice.mjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, what, timeoutMs = 8000) {
  const started = Date.now();
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for ${what} after ${timeoutMs}ms`);
    }
    await sleep(25);
  }
}

function makeTemp(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeClock(startMs = new Date(2026, 11, 26, 10, 0, 0).getTime()) {
  let current = startMs;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
  };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function makeFakeFetch({ credit = 2, fail = false } = {}) {
  const state = { credit, fail, calls: [] };
  async function fetchImpl(url, options) {
    const text = String(url);
    state.calls.push({
      path: new URL(text).pathname,
      authorization: options?.headers?.Authorization ?? null,
    });
    if (state.fail) throw new Error("wallet unreachable");
    if (text.endsWith("/apikey/self")) {
      return jsonResponse({
        _id: "key-id",
        team_id: "team-1",
        spend_limit_usd: null,
      });
    }
    if (text.endsWith("/wallet/team-1/api-credit")) {
      return jsonResponse({ available_credit: state.credit });
    }
    return jsonResponse({}, 404);
  }
  return { state, fetchImpl };
}

function guardOptions(dir, clock, extra = {}) {
  return {
    apiKey: "test-fish-key",
    stateFile: join(dir, "credit-guard.json"),
    now: clock.now,
    ...extra,
  };
}

test("parseCreditGuardConfig: defaults on, explicit off disables, loopback WS bypasses unless forced on", () => {
  const prod = parseCreditGuardConfig(
    {},
    { wsUrl: "wss://api.fish.audio/v1/realtime" },
  );
  assert.equal(prod.enabled, true);
  assert.equal(prod.minCreditUsd, 0.5);
  assert.equal(prod.maxSessionSec, 180);
  assert.equal(prod.sessionCooldownSec, 20);
  assert.equal(prod.dailyMaxSpendUsd, 1.0);
  assert.equal(prod.pollMs, 5000);
  assert.equal(prod.failLimit, 6);
  assert.equal(prod.apiBase, "https://api.fish.audio");

  const off = parseCreditGuardConfig(
    { FISH_VOICE_CREDIT_GUARD: "off" },
    { wsUrl: "wss://api.fish.audio/v1/realtime" },
  );
  assert.equal(off.enabled, false);
  assert.equal(off.disabled, true);

  const loopback = parseCreditGuardConfig(
    {},
    { wsUrl: "ws://127.0.0.1:1234/v1/realtime" },
  );
  assert.equal(loopback.enabled, false);
  assert.equal(loopback.bypassed, "loopback");

  const forced = parseCreditGuardConfig(
    { FISH_VOICE_CREDIT_GUARD: "on" },
    { wsUrl: "ws://localhost:1234/v1/realtime" },
  );
  assert.equal(forced.enabled, true);
  assert.equal(forced.bypassed, null);

  const custom = parseCreditGuardConfig(
    {
      FISH_VOICE_MIN_CREDIT_USD: "1.25",
      FISH_VOICE_MAX_SESSION_SEC: "60",
      FISH_VOICE_SESSION_COOLDOWN_SEC: "5",
      FISH_VOICE_DAILY_MAX_SPEND_USD: "2.5",
      FISH_VOICE_CREDIT_POLL_MS: "250",
      FISH_VOICE_CREDIT_RECHECK_MS: "175",
      FISH_VOICE_CREDIT_FAIL_LIMIT: "3",
      FISH_VOICE_CREDIT_API_BASE: "http://127.0.0.1:9999/",
      FISH_VOICE_CREDIT_STATE_FILE: "/tmp/custom-state.json",
      FISH_VOICE_CREDIT_USER_ID: "acct-9",
    },
    { wsUrl: "wss://api.fish.audio/v1/realtime" },
  );
  assert.equal(custom.minCreditUsd, 1.25);
  assert.equal(custom.maxSessionSec, 60);
  assert.equal(custom.sessionCooldownSec, 5);
  assert.equal(custom.dailyMaxSpendUsd, 2.5);
  assert.equal(custom.pollMs, 250);
  assert.equal(custom.recheckMs, 175);
  assert.equal(custom.failLimit, 3);
  assert.equal(custom.apiBase, "http://127.0.0.1:9999/");
  assert.equal(custom.stateFile, "/tmp/custom-state.json");
  assert.equal(custom.userId, "acct-9");
});

test("credit guard: blocks before connect at or below the floor and recovers after a top-up", async (t) => {
  const dir = makeTemp(t, "voice-guard-unit-");
  const clock = makeClock();
  const api = makeFakeFetch({ credit: 0.5 });
  const guard = createCreditGuard(
    guardOptions(dir, clock, {
      fetchImpl: api.fetchImpl,
      minCreditUsd: 0.5,
      dailyMaxSpendUsd: 10,
    }),
  );

  const atFloor = await guard.beforeConnect();
  assert.equal(atFloor.ok, false);
  assert.equal(atFloor.reason, "credit_floor");
  assert.equal(atFloor.credit, 0.5);
  assert.equal(api.state.calls[0].path, "/apikey/self");
  assert.equal(api.state.calls[1].path, "/wallet/team-1/api-credit");
  assert.equal(api.state.calls[1].authorization, "Bearer test-fish-key");

  // Within the freshness window the cached floor reading blocks without
  // touching the network again; a forced refresh polls and sees the top-up.
  const callsAfterFirst = api.state.calls.length;
  const cached = await guard.beforeConnect();
  assert.equal(cached.reason, "credit_floor");
  assert.equal(api.state.calls.length, callsAfterFirst);

  api.state.credit = 1.4;
  const forced = await guard.beforeConnect({ forceRefresh: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.credit, 1.4);
  assert.equal(api.state.calls.length, callsAfterFirst + 1);
});

test("credit guard: poll closes at floor breach and accumulates drops", async (t) => {
  const dir = makeTemp(t, "voice-guard-unit-");
  const clock = makeClock();
  const api = makeFakeFetch({ credit: 2.0 });
  const guard = createCreditGuard(
    guardOptions(dir, clock, {
      fetchImpl: api.fetchImpl,
      minCreditUsd: 0.5,
      dailyMaxSpendUsd: 10,
      userId: "team-1",
    }),
  );
  assert.equal((await guard.beforeConnect()).ok, true);

  api.state.credit = 1.95;
  const first = await guard.pollWhileOpen();
  assert.equal(first.close, null);
  assert.equal(first.spentTodayUsd, 0.05);

  api.state.credit = 1.5;
  const second = await guard.pollWhileOpen();
  assert.equal(second.close, null);
  assert.equal(second.spentTodayUsd, 0.5);

  api.state.credit = 0.45;
  const third = await guard.pollWhileOpen();
  assert.equal(third.close, "credit_floor");
  assert.equal(third.credit, 0.45);
  assert.equal(third.spentTodayUsd, 1.55);
});

test("credit guard: drops add to daily spend, top-ups add zero, state survives restart and resets on a new day", async (t) => {
  const dir = makeTemp(t, "voice-guard-unit-");
  const clock = makeClock(new Date(2026, 11, 26, 10, 0, 0).getTime());
  const api = makeFakeFetch({ credit: 5.0 });
  const stateFile = join(dir, "credit-guard.json");
  const opts = {
    fetchImpl: api.fetchImpl,
    minCreditUsd: 0.5,
    dailyMaxSpendUsd: 10,
    userId: "team-1",
    stateFile,
  };
  const guard = createCreditGuard(guardOptions(dir, clock, opts));
  assert.equal((await guard.beforeConnect()).ok, true);

  api.state.credit = 4.8;
  await guard.pollWhileOpen();
  assert.equal(guard.snapshot().spentTodayUsd, 0.2);

  // Wallet increase is an external top-up: the spent total must not fall.
  api.state.credit = 5.3;
  await guard.pollWhileOpen();
  assert.equal(guard.snapshot().spentTodayUsd, 0.2);

  api.state.credit = 5.1;
  await guard.pollWhileOpen();
  assert.equal(guard.snapshot().spentTodayUsd, 0.4);

  const persisted = JSON.parse(readFileSync(stateFile, "utf8"));
  assert.equal(persisted.day, localDayString(clock.now()));
  assert.equal(persisted.spentTodayUsd, 0.4);
  assert.equal(persisted.lastCredit, 5.1);
  assert.equal(typeof persisted.updatedAt, "string");
  assert.equal(statSync(stateFile).mode & 0o777, 0o600);

  // Same-day restart restores the spend total; the top-up baseline is the
  // stored last reading, so a flat wallet adds nothing.
  const restarted = createCreditGuard(guardOptions(dir, clock, opts));
  assert.equal(restarted.snapshot().spentTodayUsd, 0.4);
  assert.equal(restarted.snapshot().lastCredit, 5.1);
  assert.equal((await restarted.beforeConnect()).ok, true);
  assert.equal(restarted.snapshot().spentTodayUsd, 0.4);

  // Next local day resets the accumulated spend and starts a fresh baseline.
  clock.advance(24 * 60 * 60 * 1000);
  assert.equal(restarted.maybeRolloverDay(), true);
  assert.equal(restarted.snapshot().spentTodayUsd, 0);
  assert.equal(restarted.snapshot().lastCredit, null);
  api.state.credit = 4.9;
  await restarted.beforeConnect();
  assert.equal(restarted.snapshot().spentTodayUsd, 0);
  api.state.credit = 4.6;
  await restarted.pollWhileOpen();
  assert.equal(restarted.snapshot().spentTodayUsd, 0.3);
});

test("credit guard: daily spend cap closes an open poll and refuses the next connect until the day rolls over", async (t) => {
  const dir = makeTemp(t, "voice-guard-unit-");
  const clock = makeClock(new Date(2026, 11, 26, 10, 0, 0).getTime());
  const api = makeFakeFetch({ credit: 2.0 });
  const guard = createCreditGuard(
    guardOptions(dir, clock, {
      fetchImpl: api.fetchImpl,
      minCreditUsd: 0.5,
      dailyMaxSpendUsd: 0.5,
      userId: "team-1",
    }),
  );
  assert.equal((await guard.beforeConnect()).ok, true);

  api.state.credit = 1.4;
  const over = await guard.pollWhileOpen();
  assert.equal(over.close, "daily_budget");
  assert.equal(over.spentTodayUsd, 0.6);

  const callsBefore = api.state.calls.length;
  const blocked = await guard.beforeConnect({ forceRefresh: true });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "daily_budget");
  assert.equal(
    api.state.calls.length,
    callsBefore,
    "budget check blocks before any wallet request",
  );

  clock.advance(24 * 60 * 60 * 1000);
  api.state.credit = 2.0;
  const nextDay = await guard.beforeConnect();
  assert.equal(nextDay.ok, true);
  assert.equal(guard.snapshot().spentTodayUsd, 0);
});

test("credit guard: single poll failure keeps the session, the fail limit blocks reopen until a successful check", async (t) => {
  const dir = makeTemp(t, "voice-guard-unit-");
  const clock = makeClock();
  const api = makeFakeFetch({ credit: 2.0 });
  const guard = createCreditGuard(
    guardOptions(dir, clock, {
      fetchImpl: api.fetchImpl,
      minCreditUsd: 0.5,
      dailyMaxSpendUsd: 10,
      failLimit: 3,
      userId: "team-1",
    }),
  );
  assert.equal((await guard.beforeConnect()).ok, true);

  api.state.fail = true;
  const one = await guard.pollWhileOpen();
  assert.equal(one.close, null);
  assert.equal(one.failures, 1);

  api.state.fail = false;
  const recovered = await guard.pollWhileOpen();
  assert.equal(recovered.close, null);
  assert.equal(guard.snapshot().consecutiveFailures, 0);

  api.state.fail = true;
  assert.equal((await guard.pollWhileOpen()).close, null);
  assert.equal((await guard.pollWhileOpen()).close, null);
  const tripped = await guard.pollWhileOpen();
  assert.equal(tripped.close, "credit_check_unavailable");
  assert.equal(tripped.failures, 3);

  const refused = await guard.beforeConnect({ forceRefresh: true });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "credit_check_unavailable");

  api.state.fail = false;
  const reopened = await guard.beforeConnect({ forceRefresh: true });
  assert.equal(reopened.ok, true);
  assert.equal(guard.snapshot().consecutiveFailures, 0);
});

test("credit guard: a fresh failing check with no known-good reading refuses connect", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-guard-unit-"));
  try {
    const clock = makeClock();
    const api = makeFakeFetch({ credit: 2.0, fail: true });
    const guard = createCreditGuard({
      apiKey: "test-fish-key",
      stateFile: join(dir, "credit-guard.json"),
      now: clock.now,
      fetchImpl: api.fetchImpl,
      minCreditUsd: 0.5,
      dailyMaxSpendUsd: 10,
    });
    const gate = await guard.beforeConnect();
    assert.equal(gate.ok, false);
    assert.equal(gate.reason, "credit_check_unavailable");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("credit guard: a known-good reading under 60s old covers a fresh check failure below the fail limit", async (t) => {
  const dir = makeTemp(t, "voice-guard-unit-");
  const clock = makeClock();
  const api = makeFakeFetch({ credit: 2.0 });
  const guard = createCreditGuard(
    guardOptions(dir, clock, {
      fetchImpl: api.fetchImpl,
      minCreditUsd: 0.5,
      dailyMaxSpendUsd: 10,
      failLimit: 3,
      userId: "team-1",
    }),
  );
  assert.equal((await guard.beforeConnect()).ok, true);
  api.state.fail = true;
  clock.advance(16000);
  const allowed = await guard.beforeConnect();
  assert.equal(allowed.ok, true);
  assert.equal(allowed.credit, 2.0);

  clock.advance(60000);
  const expired = await guard.beforeConnect();
  assert.equal(expired.ok, false);
  assert.equal(expired.reason, "credit_check_unavailable");
});

test("credit guard: disabled guard never fetches and never writes state", async (t) => {
  const dir = makeTemp(t, "voice-guard-unit-");
  const stateFile = join(dir, "credit-guard.json");
  let fetched = 0;
  const guard = createCreditGuard({
    enabled: false,
    stateFile,
    fetchImpl: async () => {
      fetched += 1;
      throw new Error("must not be called");
    },
  });
  assert.equal(guard.enabled, false);
  assert.deepEqual(await guard.beforeConnect(), { ok: true, disabled: true });
  assert.deepEqual(await guard.pollWhileOpen(), {
    close: null,
    disabled: true,
  });
  assert.equal(guard.snapshot(), null);
  assert.equal(fetched, 0);
  assert.equal(existsSync(stateFile), false);
});

const FAKE_MIC_SCRIPT = `
const started = Date.now();
const schedule = JSON.parse(process.env.FAKE_MIC_SCHEDULE || '[]');
let sampleIdx = 0;
const frame = Buffer.alloc(960);
function modeNow() {
  if (process.env.FAKE_MIC_MODE !== 'phased') return process.env.FAKE_MIC_MODE || 'silence';
  const elapsed = Date.now() - started;
  let m = 'silence';
  for (const step of schedule) { if (elapsed >= step.atMs) m = step.mode; }
  return m;
}
setInterval(() => {
  const mode = modeNow();
  if (mode === 'tone') {
    for (let i = 0; i < 480; i++) {
      const v = Math.round(Math.sin(2 * Math.PI * 300 * (sampleIdx + i) / 24000) * 12000);
      frame.writeInt16LE(v, i * 2);
    }
    sampleIdx += 480;
  } else {
    frame.fill(0);
  }
  process.stdout.write(frame);
}, 20);
`.trimStart();

async function startMockWs(t) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => wss.once("listening", resolve));
  const url = `ws://127.0.0.1:${wss.address().port}/v1/realtime`;
  const conns = [];

  wss.on("connection", (sock) => {
    const rec = {
      sock,
      openedAt: Date.now(),
      appends: 0,
      appendsAfterUpdated: 0,
      updatedSent: false,
      closed: null,
      closedAt: null,
    };
    conns.push(rec);
    sock.on("message", (raw) => {
      const ev = JSON.parse(raw.toString());
      if (ev.type === "session.update") {
        const created = {
          type: "session.created",
          session: { id: `s_${conns.length}` },
        };
        const updated = {
          type: "session.updated",
          session: {
            tools: [],
            fish: {},
            audio: { input: { turn_detection: null, transcription: {} } },
          },
        };
        sock.send(JSON.stringify(created));
        sock.send(JSON.stringify(updated));
        rec.updatedSent = true;
      } else if (ev.type === "input_audio_buffer.append") {
        rec.appends += 1;
        if (rec.updatedSent) rec.appendsAfterUpdated += 1;
      } else if (ev.type === "input_audio_buffer.commit") {
        const committed = {
          type: "input_audio_buffer.committed",
          item_id: `item_${rec.appends}`,
        };
        sock.send(JSON.stringify(committed));
      }
    });
    sock.on("close", (code, reason) => {
      rec.closed = { code, reason: String(reason ?? "") };
      rec.closedAt = Date.now();
    });
  });

  t.after(async () => {
    for (const c of conns) {
      try {
        c.sock.terminate();
      } catch {
        // already closed by the child
      }
    }
    await new Promise((resolve) => wss.close(resolve));
  });
  return { wss, url, conns };
}

async function startFakeWallet(
  t,
  { credit = 2.0, fail = false, userId = "test-user" } = {},
) {
  const wallet = {
    credit,
    fail,
    queue: [],
    walletHits: 0,
    identityHits: 0,
    userId,
  };
  const server = http.createServer((req, res) => {
    if (req.url === "/apikey/self") {
      wallet.identityHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          _id: "key-id",
          team_id: wallet.userId,
          spend_limit_usd: null,
        }),
      );
      return;
    }
    if (req.url === `/wallet/${wallet.userId}/api-credit`) {
      wallet.walletHits += 1;
      const next = wallet.queue.length > 0 ? wallet.queue.shift() : undefined;
      let shouldFail = wallet.fail;
      let nextCredit = wallet.credit;
      if (next === "fail") shouldFail = true;
      else if (typeof next === "number") {
        shouldFail = false;
        nextCredit = next;
      }
      if (shouldFail) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "upstream error" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ available_credit: nextCredit }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { wallet, base: `http://127.0.0.1:${server.address().port}`, userId };
}

function spawnVoice(t, { ws, wallet, extraEnv = {}, omitEnv = [] } = {}) {
  const dir = makeTemp(t, "voice-credit-child-");
  const micPath = join(dir, "fake-mic.cjs");
  writeFileSync(micPath, FAKE_MIC_SCRIPT);
  const env = {
    ...process.env,
    HOME: dir,
    FISH_API_KEY: "test-fish-key",
    FISH_VOICE_DIR: dir,
    FISH_VOICE_LOG: join(dir, "fish-voice.log"),
    FISH_VOICE_TRANSCRIPT: join(dir, "transcript.jsonl"),
    FISH_VOICE_UI: "off",
    FISH_VOICE_TRACE: "off",
    FISH_VOICE_SPK: "0",
    FISH_VOICE_SPK_OVERRIDE: "owner",
    FISH_VOICE_TURN_MODE: "manual",
    FISH_VOICE_MIC_BINARY: micPath,
    FISH_VOICE_IDLE_DISCONNECT_MS: "0",
    FISH_VOICE_MIC_STALL_MS: "5000",
    FISH_VOICE_MIC_MAX_RESTARTS: "3",
    FISH_VOICE_URL: ws.url,
    FISH_VOICE_CREDIT_GUARD: "on",
    FISH_VOICE_MIN_CREDIT_USD: "0.50",
    FISH_VOICE_MAX_SESSION_SEC: "0",
    FISH_VOICE_SESSION_COOLDOWN_SEC: "20",
    FISH_VOICE_DAILY_MAX_SPEND_USD: "10",
    FAKE_MIC_MODE: "silence",
  };
  for (const key of Object.keys(env)) {
    if (key.startsWith("FISH_VOICE_CREDIT_")) delete env[key];
  }
  Object.assign(env, {
    FISH_VOICE_CREDIT_GUARD: "on",
    FISH_VOICE_CREDIT_API_BASE: wallet.base,
    FISH_VOICE_CREDIT_USER_ID: wallet.userId,
    FISH_VOICE_CREDIT_POLL_MS: "120",
    FISH_VOICE_CREDIT_RECHECK_MS: "200",
    FISH_VOICE_CREDIT_FAIL_LIMIT: "6",
    ...extraEnv,
  });
  for (const key of omitEnv) delete env[key];
  const proc = spawn(process.execPath, [CLIENT], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const ipc = [];
  let stdoutBuf = "";
  proc.stdout.on("data", (chunk) => {
    stdoutBuf += chunk.toString();
    let idx;
    while ((idx = stdoutBuf.indexOf("\n")) >= 0) {
      const line = stdoutBuf.slice(0, idx);
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line.trim()) continue;
      try {
        ipc.push(JSON.parse(line));
      } catch {}
    }
  });
  proc.stderr.on("data", () => {});
  const exited = new Promise((resolve) => {
    proc.once("exit", (code, signal) => resolve({ code, signal }));
  });
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill("SIGKILL");
      } catch {}
    }
    await exited;
  });
  return {
    dir,
    proc,
    ipc,
    exited,
    logText: () => {
      try {
        return readFileSync(join(dir, "fish-voice.log"), "utf8");
      } catch {
        return "";
      }
    },
  };
}

function logKinds(text) {
  return text
    .split("\n")
    .map((line) => /^\S+ (\S+)/.exec(line)?.[1])
    .filter(Boolean);
}

function hasBlockedListening(child, reason) {
  return child.ipc.some(
    (m) =>
      m.type === "listening" &&
      m.listening === true &&
      m.connection === "idle" &&
      m.reason === reason,
  );
}

test(
  "child: below floor opens no WS, stays local-listening and wakes after a top-up",
  { timeout: 25000 },
  async (t) => {
    const ws = await startMockWs(t);
    const { wallet, base, userId } = await startFakeWallet(t, {
      credit: 0.2,
    });
    const c = spawnVoice(t, {
      ws,
      wallet: { base, userId },
      extraEnv: {
        FISH_VOICE_CREDIT_RECHECK_MS: "30000",
        FAKE_MIC_MODE: "phased",
        FAKE_MIC_SCHEDULE: JSON.stringify([
          { atMs: 0, mode: "silence" },
          { atMs: 1500, mode: "tone" },
          { atMs: 3000, mode: "silence" },
        ]),
      },
    });

    await waitFor(
      () => c.logText().includes("credit_floor"),
      "credit_floor log entry",
    );
    await waitFor(
      () => hasBlockedListening(c, "credit_floor"),
      "local listening with credit_floor reason",
    );
    const blockedNotice = c.ipc.find(
      (m) => m.type === "guard" && m.phase === "blocked",
    );
    assert.ok(blockedNotice, "guard blocked IPC emitted");
    assert.equal(blockedNotice.reason, "credit_floor");
    assert.match(
      blockedNotice.message,
      /Voice paused: Fish credit below \$0\.50 floor/,
    );
    await sleep(450);
    assert.equal(ws.conns.length, 0, "no paid WS while below floor");
    assert.equal(
      logKinds(c.logText()).filter((kind) => kind === "credit_floor").length,
      1,
      "credit_floor logged once per blocked episode",
    );
    assert.equal(c.proc.exitCode, null, "child stays alive while paused");

    // Top up, then let local speech wake the session.
    wallet.credit = 1.6;
    await waitFor(
      () => ws.conns.length >= 1,
      "WS connection after top-up wake",
    );
    await waitFor(
      () => c.logText().includes('"trigger":"local_speech"'),
      "local_speech wake logged",
    );
    c.proc.kill("SIGTERM");
    const exited = await c.exited;
    assert.equal(exited.code, 0);
  },
);

test(
  "child: a mid-session wallet drop closes the WS with code 1000 and reopens after recovery",
  { timeout: 25000 },
  async (t) => {
    const ws = await startMockWs(t);
    const { wallet, base, userId } = await startFakeWallet(t, {
      credit: 2.0,
    });
    const c = spawnVoice(t, { ws, wallet: { base, userId } });
    await waitFor(() => ws.conns.length >= 1, "first WS connection");
    await waitFor(() => ws.conns[0].updatedSent, "session ready");

    wallet.credit = 0.25;
    await waitFor(
      () => ws.conns[0].closed !== null,
      "first WS closed on floor breach",
    );
    assert.equal(ws.conns[0].closed.code, 1000);
    assert.equal(ws.conns[0].closed.reason, "credit_floor");
    const log = c.logText();
    assert.match(log, /credit_floor_close/);
    assert.match(log, /"remaining_credit":0\.25/);
    assert.equal(c.proc.exitCode, null, "child stays alive after floor close");
    await waitFor(
      () => hasBlockedListening(c, "credit_floor"),
      "local listening after floor close",
    );

    wallet.credit = 1.4;
    await waitFor(
      () => ws.conns.length >= 2,
      "second WS connection after balance restored",
    );
    await waitFor(() => ws.conns[1].updatedSent, "second session ready");
    c.proc.kill("SIGTERM");
    const exited = await c.exited;
    assert.equal(exited.code, 0);
  },
);

test(
  "child: max session cap closes with code 1000, holds reconnect for the cooldown and replays buffered speech",
  { timeout: 25000 },
  async (t) => {
    const ws = await startMockWs(t);
    const { wallet, base, userId } = await startFakeWallet(t, {
      credit: 2.0,
    });
    const c = spawnVoice(t, {
      ws,
      wallet: { base, userId },
      extraEnv: {
        FISH_VOICE_MAX_SESSION_SEC: "1",
        FISH_VOICE_SESSION_COOLDOWN_SEC: "1",
        FISH_VOICE_CREDIT_RECHECK_MS: "10000",
        FAKE_MIC_MODE: "phased",
        FAKE_MIC_SCHEDULE: JSON.stringify([
          { atMs: 0, mode: "silence" },
          { atMs: 1400, mode: "tone" },
          { atMs: 3200, mode: "silence" },
        ]),
      },
    });
    await waitFor(() => ws.conns.length >= 1, "first WS connection");
    await waitFor(
      () => ws.conns[0].closed !== null,
      "first WS closed at session cap",
    );
    assert.equal(ws.conns[0].closed.code, 1000);
    assert.equal(ws.conns[0].closed.reason, "max_session");
    assert.match(c.logText(), /max_session_close/);
    await waitFor(
      () => hasBlockedListening(c, "max_session"),
      "local listening during max session cooldown",
    );

    // No reconnect during the cooldown, even though the mic is already
    // speaking in the pre-roll window.
    await waitFor(
      () => c.logText().includes("block_speech_queued"),
      "speech queued during cooldown",
      6000,
    );
    assert.equal(ws.conns.length, 1, "no reconnect during cooldown");

    await waitFor(
      () => ws.conns.length >= 2,
      "second WS connection after cooldown",
      8000,
    );
    const gap = ws.conns[1].openedAt - ws.conns[0].closedAt;
    assert.ok(gap >= 850, `cooldown respected, got ${gap}ms`);
    await waitFor(
      () => ws.conns[1].appendsAfterUpdated >= 5,
      "buffered speech replayed on the second session",
    );
    c.proc.kill("SIGTERM");
    const exited = await c.exited;
    assert.equal(exited.code, 0);
  },
);

test(
  "child: reaching the daily spend ceiling closes the WS and blocks reconnect",
  { timeout: 25000 },
  async (t) => {
    const ws = await startMockWs(t);
    const { wallet, base, userId } = await startFakeWallet(t, {
      credit: 2.0,
    });
    wallet.queue = [2.0, 1.98, 1.93];
    wallet.credit = 1.93;
    const c = spawnVoice(t, {
      ws,
      wallet: { base, userId },
      extraEnv: {
        FISH_VOICE_DAILY_MAX_SPEND_USD: "0.05",
        FISH_VOICE_MIN_CREDIT_USD: "0.5",
        FISH_VOICE_CREDIT_POLL_MS: "120",
        FISH_VOICE_CREDIT_RECHECK_MS: "200",
      },
    });
    await waitFor(
      () => ws.conns.length >= 1 && ws.conns[0].closed !== null,
      "WS closed at daily spend cap",
    );
    assert.equal(ws.conns[0].closed.code, 1000);
    assert.equal(ws.conns[0].closed.reason, "daily_budget");
    const log = c.logText();
    assert.match(log, /daily_budget_close/);
    assert.match(log, /"spent_today_usd":0\.07/);
    await waitFor(
      () => hasBlockedListening(c, "daily_budget"),
      "local listening with daily_budget reason",
    );
    await sleep(500);
    assert.equal(ws.conns.length, 1, "no reconnect after daily budget cap");
    assert.equal(c.proc.exitCode, null);
    c.proc.kill("SIGTERM");
    const exited = await c.exited;
    assert.equal(exited.code, 0);
  },
);

test(
  "child: single poll failure keeps the session; the fail limit closes and blocks until a poll succeeds",
  { timeout: 30000 },
  async (t) => {
    const ws = await startMockWs(t);
    const { wallet, base, userId } = await startFakeWallet(t, {
      credit: 2.0,
    });
    wallet.queue = [2.0, "fail", 2.0];
    wallet.fail = true;
    wallet.credit = 2.0;
    const c = spawnVoice(t, {
      ws,
      wallet: { base, userId },
      extraEnv: {
        FISH_VOICE_CREDIT_POLL_MS: "120",
        FISH_VOICE_CREDIT_RECHECK_MS: "200",
        FISH_VOICE_CREDIT_FAIL_LIMIT: "3",
      },
    });
    await waitFor(
      () => c.logText().includes("credit_poll_failed"),
      "first poll failure logged",
    );
    assert.equal(ws.conns.length, 1);
    assert.equal(
      ws.conns[0].closed,
      null,
      "single failed poll must not close the session",
    );
    await waitFor(
      () => ws.conns[0].closed !== null,
      "WS closed at the failure limit",
    );
    assert.equal(ws.conns[0].closed.code, 1000);
    assert.equal(ws.conns[0].closed.reason, "credit_check_unavailable");
    assert.match(c.logText(), /credit_check_unavailable/);
    await sleep(400);
    assert.equal(
      ws.conns.length,
      1,
      "no reopen while the credit check keeps failing",
    );

    wallet.fail = false;
    wallet.credit = 2.0;
    await waitFor(
      () => ws.conns.length >= 2,
      "reopen after a successful credit poll",
      8000,
    );
    c.proc.kill("SIGTERM");
    const exited = await c.exited;
    assert.equal(exited.code, 0);
  },
);

test(
  "child: guard off and loopback auto-bypass never poll the wallet API",
  { timeout: 25000 },
  async (t) => {
    const ws1 = await startMockWs(t);
    const fake1 = await startFakeWallet(t, { credit: 0.01 });
    const off = spawnVoice(t, {
      ws: ws1,
      wallet: { base: fake1.base, userId: fake1.userId },
      extraEnv: { FISH_VOICE_CREDIT_GUARD: "off" },
    });
    await waitFor(() => ws1.conns.length >= 1, "WS opens with guard off");
    await sleep(300);
    assert.equal(fake1.wallet.walletHits, 0, "guard off makes no wallet poll");
    assert.match(off.logText(), /"enabled":false/);
    assert.equal(
      logKinds(off.logText()).some((kind) => kind === "credit_floor"),
      false,
    );
    off.proc.kill("SIGTERM");
    assert.equal((await off.exited).code, 0);

    const ws2 = await startMockWs(t);
    const fake2 = await startFakeWallet(t, { credit: 0.01 });
    const bypass = spawnVoice(t, {
      ws: ws2,
      wallet: { base: fake2.base, userId: fake2.userId },
      omitEnv: ["FISH_VOICE_CREDIT_GUARD"],
      extraEnv: {
        FISH_VOICE_CREDIT_API_BASE: "http://127.0.0.1:1",
      },
    });
    await waitFor(
      () => ws2.conns.length >= 1,
      "WS opens for loopback with guard unset",
    );
    await sleep(300);
    assert.equal(
      fake2.wallet.walletHits,
      0,
      "loopback bypass makes no wallet poll",
    );
    assert.match(bypass.logText(), /"bypassed":"loopback"/);
    bypass.proc.kill("SIGTERM");
    assert.equal((await bypass.exited).code, 0);
  },
);
