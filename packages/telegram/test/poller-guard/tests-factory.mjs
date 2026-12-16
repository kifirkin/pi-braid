/**
 * Factory-level role gate and seat control: worker role registers no tools or
 * commands and never polls; seat enable/disable/reload drives the ownership
 * lock; /telegram enable, default lock path, send warn text and exit hook.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";

import telegramExtension, {
  ENV_POLL_ENABLED,
  ENV_POLLER_LOCK_FILE,
  ENV_SESSION_ROLE,
} from "../../dist/index.js";
import {
  acquirePollerLock,
  defaultPollerLockPath,
  POLLER_HEARTBEAT_STALE_MS,
  readPollerLock,
  releaseHeldLockAtExit,
  resolveInstanceId,
} from "../../dist/lib/poller-lock.js";
import { runTelegramSend } from "../../dist/lib/tool-logic.js";
import {
  BOT_TOKEN,
  jsonResponse,
  makeFakeFetch,
  sendMessageResult,
} from "../fixtures.mjs";
import { sleep, waitFor } from "../helpers/poll.mjs";
import {
  FOREIGN_INSTANCE,
  FOREIGN_PID,
  baseEnv,
  emptyUpdatesFetch,
  makeFakePi,
  tmpLockFile,
  withEnv,
  writeLock,
} from "./helpers.mjs";

export function registerFactoryTests({ test }) {
  test("worker role: no tool, no command, no turn_end sender", async () => {
    const pi = makeFakePi();
    await withEnv(baseEnv({ [ENV_SESSION_ROLE]: "worker" }), async () => {
      await telegramExtension(pi, { fetch: emptyUpdatesFetch() });
    });
    assert.deepEqual(pi.tools, []);
    assert.deepEqual(pi.commands, []);
    assert.deepEqual(
      [...pi.handlers.keys()].sort(),
      ["session_shutdown", "session_start"],
      "the pre-gate TUI log sink is the only handler left; the turn_end senders are absent",
    );
  });

  test("worker role: env auto-start is suppressed — no poll, no lock file", async () => {
    const env = baseEnv({
      [ENV_SESSION_ROLE]: "worker",
      [ENV_POLL_ENABLED]: "1",
    });
    const fetchFn = emptyUpdatesFetch();
    const pi = makeFakePi();
    await withEnv(env, async () => {
      await telegramExtension(pi, { fetch: fetchFn });
    });
    await sleep(150);
    assert.equal(
      fetchFn.calls.length,
      0,
      "worker role must never engage the getUpdates long-poll",
    );
    assert.equal(
      existsSync(env[ENV_POLLER_LOCK_FILE]),
      false,
      "worker role must never take the ownership lock",
    );
  });

  test("no marker (seat default): all three tools, warn still advises telegram_poller", async () => {
    const pi = makeFakePi();
    await withEnv(baseEnv(), async () => {
      await telegramExtension(pi, { fetch: emptyUpdatesFetch() });
    });
    assert.deepEqual(pi.tools.map((t) => t.name).sort(), [
      "telegram_inbox",
      "telegram_poller",
      "telegram_send",
    ]);

    const fetchFn = makeFakeFetch(async () =>
      jsonResponse(sendMessageResult(8)),
    );
    const pi2 = makeFakePi();
    await withEnv(baseEnv(), async () => {
      await telegramExtension(pi2, { fetch: fetchFn });
      const send = pi2.tools.find((t) => t.name === "telegram_send");
      const r = await send.execute(
        "id",
        { text: "hello" },
        undefined,
        undefined,
      );
      const outcome = JSON.parse(r.content[0].text);
      assert.match(outcome.warn, /enable via telegram_poller action=enable/);
    });
  });

  test("seat enable refused while another boot's holder keeps its heartbeat current", async () => {
    const lockFile = tmpLockFile("live-holder");
    const env = baseEnv({ [ENV_POLLER_LOCK_FILE]: lockFile });
    // Dead pid here, current heartbeat: the shape a live holder in another
    // container has. A pid-only check would displace it and put two pollers on
    // one bot, so this is the case the refusal exists for.
    writeLock(lockFile, {
      pid: FOREIGN_PID,
      startedAt: Date.now() - 4_000,
      instanceId: FOREIGN_INSTANCE,
      heartbeatAt: Date.now() - 1_500,
      role: "seat",
      startedBy: "orchestrator seat",
    });
    const fetchFn = emptyUpdatesFetch();
    const pi = makeFakePi();
    await withEnv(env, async () => {
      await telegramExtension(pi, {
        fetch: fetchFn,
        pidAlive: () => false,
      });
      const poller = pi.tools.find((t) => t.name === "telegram_poller");
      const r = await poller.execute(
        "id",
        { action: "enable" },
        undefined,
        undefined,
      );
      assert.equal(r.details.ok, false);
      assert.equal(r.details.running, false);
      // The refusal names the holder: pid, its boot, its heartbeat age, and
      // which rule decision this is.
      assert.match(r.details.error, /pid 424242/);
      assert.ok(r.details.error.includes(FOREIGN_INSTANCE));
      assert.match(r.details.error, /heartbeat 1\.\ds ago/);
      assert.match(r.details.error, /its pid is not evidence here/);
      assert.equal(r.details.reason, "held-across-namespace");
      assert.equal(r.details.lockFile, lockFile);
      assert.equal(r.details.holder.pid, FOREIGN_PID);
      await sleep(120);
      assert.equal(
        fetchFn.calls.length,
        0,
        "a refused enable must not long-poll",
      );
      assert.equal(
        readPollerLock(lockFile).pid,
        FOREIGN_PID,
        "refused acquirer must not rewrite the holder's lock",
      );
    });
  });

  test("seat enable takes over a lock whose heartbeat stopped on another boot", async () => {
    const lockFile = tmpLockFile("stale-takeover");
    const env = baseEnv({ [ENV_POLLER_LOCK_FILE]: lockFile });
    writeLock(lockFile, {
      pid: FOREIGN_PID,
      startedAt: Date.now() - 600_000,
      instanceId: FOREIGN_INSTANCE,
      heartbeatAt: Date.now() - POLLER_HEARTBEAT_STALE_MS - 30_000,
      role: "worker",
      startedBy: "some dead worker",
    });
    const fetchFn = emptyUpdatesFetch();
    const pi = makeFakePi();
    await withEnv(env, async () => {
      await telegramExtension(pi, { fetch: fetchFn, pidAlive: () => false });
      const poller = pi.tools.find((t) => t.name === "telegram_poller");
      const r = await poller.execute(
        "id",
        { action: "enable" },
        undefined,
        undefined,
      );
      assert.equal(r.details.ok, true);
      assert.equal(r.details.running, true);
      assert.deepEqual(r.details.lock, {
        tookOver: true,
        reason: "stale-across-namespace",
      });
      await waitFor(
        () => fetchFn.calls.some((c) => c.url.includes("getUpdates")),
        2000,
      );
      assert.equal(
        readPollerLock(lockFile).pid,
        process.pid,
        "the takeover must record the new holder",
      );
      assert.equal(
        readPollerLock(lockFile).instanceId,
        resolveInstanceId(),
        "the new holder stamps its own boot",
      );
      pi.emit("session_shutdown");
      await sleep(50);
    });
  });

  test("seat enable takes over this instance's lock after the holder stopped heartbeating", async () => {
    const lockFile = tmpLockFile("dead-poller");
    const env = baseEnv({ [ENV_POLLER_LOCK_FILE]: lockFile });
    // The crash-in-process shape: the pid still answers alive (a live sibling
    // process), the heartbeat stopped. Refusing on the pid alone is what turns
    // this into a channel that never comes back.
    writeLock(lockFile, {
      pid: process.ppid,
      startedAt: Date.now() - 600_000,
      instanceId: resolveInstanceId(),
      heartbeatAt: Date.now() - POLLER_HEARTBEAT_STALE_MS - 1_000,
      role: "seat",
    });
    const fetchFn = emptyUpdatesFetch();
    const pi = makeFakePi();
    await withEnv(env, async () => {
      await telegramExtension(pi, { fetch: fetchFn });
      const poller = pi.tools.find((t) => t.name === "telegram_poller");
      const r = await poller.execute(
        "id",
        { action: "enable" },
        undefined,
        undefined,
      );
      assert.equal(r.details.ok, true);
      assert.deepEqual(r.details.lock, {
        tookOver: true,
        reason: "stale-same-instance",
      });
      assert.equal(readPollerLock(lockFile).pid, process.pid);
      pi.emit("session_shutdown");
      await sleep(50);
    });
  });

  test("seat: disable releases the lock, re-enable keeps working", async () => {
    const lockFile = tmpLockFile("re-enable");
    const env = baseEnv({ [ENV_POLLER_LOCK_FILE]: lockFile });
    const fetchFn = emptyUpdatesFetch();
    const pi = makeFakePi();
    await withEnv(env, async () => {
      await telegramExtension(pi, { fetch: fetchFn });
      const poller = pi.tools.find((t) => t.name === "telegram_poller");
      const r1 = await poller.execute(
        "id",
        { action: "enable" },
        undefined,
        undefined,
      );
      assert.equal(r1.details.ok, true);
      assert.equal(existsSync(lockFile), true, "running poller holds the lock");
      const held = readPollerLock(lockFile);
      assert.equal(held.instanceId, resolveInstanceId());
      assert.ok(
        Number.isFinite(held.heartbeatAt),
        "the running poller stamps a heartbeat another boot can read",
      );
      const r2 = await poller.execute(
        "id",
        { action: "disable" },
        undefined,
        undefined,
      );
      assert.equal(r2.details.wasRunning, true);
      assert.equal(existsSync(lockFile), false, "disable releases the lock");
      const r3 = await poller.execute(
        "id",
        { action: "enable" },
        undefined,
        undefined,
      );
      assert.equal(r3.details.ok, true);
      assert.equal(r3.details.running, true);
      pi.emit("session_shutdown");
      await sleep(50);
    });
  });

  test("seat: reload re-arm re-acquires its own pid's lock without release", async () => {
    const lockFile = tmpLockFile("rearm");
    const env = baseEnv({ [ENV_POLLER_LOCK_FILE]: lockFile });
    const fetchFn = emptyUpdatesFetch();
    const pi = makeFakePi();
    await withEnv(env, async () => {
      await telegramExtension(pi, { fetch: fetchFn });
      const poller = pi.tools.find((t) => t.name === "telegram_poller");
      await poller.execute("id", { action: "enable" }, undefined, undefined);
      const callsAfterEnable = fetchFn.calls.length;

      // reload(): session_shutdown stops the poller but the lock STAYS (our
      // pid) — then session_start re-arms with fresh bindings.
      pi.emit("session_shutdown");
      await sleep(50);
      assert.equal(readPollerLock(lockFile).pid, process.pid);
      pi.emit("session_start", {}, undefined);
      await waitFor(() => fetchFn.calls.length > callsAfterEnable, 2000);
      assert.equal(readPollerLock(lockFile).pid, process.pid);
      pi.emit("session_shutdown");
      await sleep(50);
    });
  });

  test("seat /telegram enable refused under another boot's holder names pid and heartbeat", async () => {
    const lockFile = tmpLockFile("seat-cmd");
    const env = baseEnv({ [ENV_POLLER_LOCK_FILE]: lockFile });
    writeLock(lockFile, {
      pid: FOREIGN_PID,
      startedAt: Date.now() - 2_000,
      instanceId: FOREIGN_INSTANCE,
      heartbeatAt: Date.now() - 500,
      role: "seat",
    });
    const pi = makeFakePi();
    const notices = [];
    const ctx = { ui: { notify: (m, t) => notices.push([m, t]) } };
    await withEnv(env, async () => {
      await telegramExtension(pi, {
        fetch: emptyUpdatesFetch(),
        pidAlive: () => false,
      });
      await pi.commands[0].handler("enable", ctx);
      const [msg, type] = notices.at(-1);
      assert.match(msg, /pid 424242/);
      assert.match(msg, /heartbeat 0\.\ds ago/);
      assert.equal(type, "error");
    });
  });

  test("default lock path resolves beside the braid telegram state (BRAID_HOME-overridable)", () => {
    const saved = process.env.BRAID_HOME;
    try {
      process.env.BRAID_HOME = "/tmp/braid-home-pin";
      assert.equal(
        defaultPollerLockPath(),
        join("/tmp/braid-home-pin", "telegram-poller.lock"),
      );
    } finally {
      if (saved === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = saved;
    }
  });

  test("runTelegramSend workerRole swap is purely the warn text", async () => {
    const client = {
      sendMessage: async () => ({ ok: true, messageId: 1 }),
      sendVoiceNote: async () => ({ ok: true, messageId: 1 }),
    };
    const deps = {
      client,
      token: BOT_TOKEN,
      chatId: 1,
      pollerRunning: () => false,
    };
    const worker = await runTelegramSend(
      { text: "hi" },
      { ...deps, workerRole: true },
    );
    const seat = await runTelegramSend({ text: "hi" }, deps);
    assert.match(worker.warn, /orchestrator seat owns/);
    assert.doesNotMatch(worker.warn, /enable via/);
    assert.match(seat.warn, /enable via telegram_poller action=enable/);
  });

  test("exit hook: releases our own lock", () => {
    const path = tmpLockFile("exit-ours");
    acquirePollerLock(path, { pid: process.pid, startedAt: 10 });
    assert.equal(existsSync(path), true);
    releaseHeldLockAtExit();
    assert.equal(existsSync(path), false);
  });

  test("exit hook: never removes a lock a successor has taken over", () => {
    const path = tmpLockFile("exit-successor");
    acquirePollerLock(path, { pid: process.pid, startedAt: 11 });
    // The handover: another seat acquires the channel while this process lives.
    writeLock(path, { pid: FOREIGN_PID, startedAt: 12 });
    releaseHeldLockAtExit();
    assert.equal(
      existsSync(path),
      true,
      "the successor's lock survives our exit",
    );
    assert.equal(readPollerLock(path).pid, FOREIGN_PID);
  });
}
