// Controller daemon: one long-lived loopback service that owns the active
// desktop run, the goal queue, the confirmation mailbox events and the shared
// event bus. The single-instance lock, crash-recovery rules and atomic state
// files keep a restarted daemon from replaying an unverified desktop action or
// auto-confirming a pending question.
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { connect } from "node:net";
import { join, resolve } from "node:path";

import { createApiHandler, loadOrCreateDaemonToken } from "./api.mjs";
import { createGameApi } from "./game-api.mjs";
import { startCapsuleBridge } from "./capsule/capsule-bridge.mjs";
import { createChatBrain } from "./chat-brain.mjs";
import { createConversation } from "./conversation.mjs";
import {
  answerConfirm,
  clearPending,
  isPendingExpired,
  readAnswer,
  readPending,
} from "./confirm-channel.mjs";
import {
  loadConfig,
  resolveAuditDir,
  resolveConfirmStateDir,
  resolveConfigPath,
} from "./config.mjs";
import { createDeskEventHub } from "./desk-events.mjs";
import { createDeskScreenProvider } from "./desk-screen.mjs";
import { createEventBus } from "./events.mjs";
import { GOAL_MODES, MAX_GOAL_QUEUE, createRunSupervisor } from "./runner.mjs";
import { buildControllerStatus, writeControllerStatusFile } from "./status.mjs";
import {
  createLiveSession,
  createVoiceDriver,
  readVoiceStatus,
  resolveVoiceDir,
} from "./voice.mjs";

export const LOCK_FILE = "daemon.lock";
export const STATE_FILE = "daemon-state.json";
export const DEFAULT_CONFIRM_POLL_MS = 250;
export const VOICE_STATE_EVENT_MS = 2000;
export const VOICE_SHUTDOWN_TIMEOUT_MS = 5000;
export const CONFIRM_DECISIONS = ["allow", "deny"];
export { GOAL_MODES, MAX_GOAL_QUEUE };

function daemonPackageVersion() {
  try {
    const parsed = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    return typeof parsed.version === "string" ? parsed.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const VOICE_CHILD_SCRIPTS = [
  "fish-realtime-voice.mjs",
  "local-voice-client.mjs",
];
const VOICE_STATE_LOG_KINDS = new Set([
  "listening",
  "voice_session_started",
  "voice_session_settled",
  "voice_child_exit",
  "voice_error",
]);

/** Scan the process table read-only for another voice child. A failed scan
 *  never blocks a start; it reports no owner. */
export function scanVoiceOwnerPids({
  psImpl = spawnSync,
  pid = process.pid,
  childPid = null,
} = {}) {
  let out;
  try {
    out = psImpl("ps", ["-axo", "pid=,args="], {
      encoding: "utf8",
      timeout: 5000,
    });
  } catch {
    return { busy: false, pids: [] };
  }
  const text = typeof out?.stdout === "string" ? out.stdout : "";
  const pids = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const otherPid = Number(match[1]);
    const args = match[2];
    if (!Number.isInteger(otherPid) || otherPid <= 0) continue;
    if (otherPid === pid || otherPid === childPid) continue;
    if (args.includes("ps -axo")) continue;
    const tokens = args.trim().split(/\s+/);
    const exe = (tokens[0] || "").split("/").pop();
    if (!/^(?:node|nodejs)(?:\d+(?:\.\d+)*)?$/i.test(exe)) continue;
    if (tokens.includes("-e") || tokens.includes("--eval")) continue;
    const hasScript = tokens
      .slice(1, 6)
      .some((t) =>
        VOICE_CHILD_SCRIPTS.some(
          (name) => t === name || t.endsWith(`/${name}`),
        ),
      );
    if (!hasScript) continue;
    pids.push(otherPid);
  }
  return { busy: pids.length > 0, pids };
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveClock(now) {
  if (typeof now === "function") return () => now();
  if (now && typeof now.now === "function") return () => now.now();
  return () => Date.now();
}

function refusalError(reason, extra = {}) {
  const err = new Error(reason);
  err.reason = reason;
  err.refused = true;
  Object.assign(err, extra);
  return err;
}

/** True while a pid exists (EPERM still means another user's live process). */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function resolveDaemonStateDir({
  config,
  env = process.env,
  stateDir = null,
} = {}) {
  if (typeof stateDir === "string" && stateDir.trim()) return resolve(stateDir);
  const fromConfig = resolveConfirmStateDir(config, { env });
  if (fromConfig) return resolve(fromConfig);
  throw new Error("daemon: cannot resolve the controller state dir");
}

export function resolveDaemonRunsDir({
  config,
  env = process.env,
  stateDir,
  runsDir = null,
} = {}) {
  if (typeof runsDir === "string" && runsDir.trim()) return resolve(runsDir);
  const fromConfig = resolveAuditDir(config, { env });
  if (fromConfig) return resolve(fromConfig);
  return join(resolve(stateDir), "runs");
}

export function lockPathFor(stateDir) {
  return join(resolve(stateDir), LOCK_FILE);
}

export function readDaemonLock(stateDir) {
  const path = lockPathFor(stateDir);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!isObject(parsed)) return null;
    if (
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      !Number.isInteger(parsed.port) ||
      parsed.port < 0 ||
      typeof parsed.startedAt !== "number"
    ) {
      return null;
    }
    return {
      pid: parsed.pid,
      port: parsed.port,
      startedAt: parsed.startedAt,
    };
  } catch {
    return null;
  }
}

function writeLockAtomic(stateDir, record) {
  const dir = resolve(stateDir);
  const target = join(dir, LOCK_FILE);
  const tmp = join(
    dir,
    `.${LOCK_FILE}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  chmodSync(target, 0o600);
  return target;
}

function writeJsonAtomic(dir, name, value) {
  const target = join(dir, name);
  const tmp = join(
    dir,
    `.${name}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  chmodSync(target, 0o600);
  return target;
}

function removeOurLock(stateDir) {
  const lock = readDaemonLock(stateDir);
  if (!lock) return false;
  if (lock.pid !== process.pid) return false;
  try {
    rmSync(lockPathFor(stateDir), { force: true });
    return true;
  } catch {
    return false;
  }
}

function isPortListening(port, { host = "127.0.0.1", timeoutMs = 300 } = {}) {
  return new Promise((resolveProbe) => {
    let settled = false;
    const socket = connect({ host, port });
    const timer = setTimeout(() => done(false), timeoutMs);
    function done(value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolveProbe(value);
    }
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function readPersistedState(stateDir) {
  const path = join(resolve(stateDir), STATE_FILE);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function defaultSessionRunner({
  config,
  env,
  stateDir,
  runsDir,
  log,
  sessionDeps,
  onLoopEvent = null,
}) {
  return {
    async start(goalText, ctx = {}) {
      if (config.live?.enabled !== true) {
        throw refusalError("live_disabled");
      }
      const deps = { ...(sessionDeps ?? {}) };
      if (
        typeof deps.onEvent !== "function" &&
        typeof onLoopEvent === "function"
      ) {
        deps.onEvent = onLoopEvent;
      }
      return createLiveSession({
        goal: goalText,
        config,
        env,
        runsDir,
        stateDir,
        runId: ctx.runId,
        log,
        ...deps,
      });
    },
  };
}

function sanitizePending(pending, nowValue) {
  return {
    confirmId: pending.confirmId,
    runId: typeof pending.runId === "string" ? pending.runId : null,
    goal: pending.goal,
    proposed: pending.proposed,
    label: pending.label ?? null,
    ...(typeof pending.question === "string"
      ? { question: pending.question }
      : {}),
    frameSeq: pending.frameSeq ?? null,
    askedAt: pending.askedAt ?? null,
    expiresAt: pending.expiresAt,
    expired: isPendingExpired(pending, nowValue),
  };
}

function listenServer(serverInstance, listenHost, listenPort) {
  return new Promise((resolveListen, rejectListen) => {
    function onError(err) {
      serverInstance.removeListener("listening", onListening);
      rejectListen(err);
    }
    function onListening() {
      serverInstance.removeListener("error", onError);
      resolveListen();
    }
    serverInstance.once("error", onError);
    serverInstance.once("listening", onListening);
    serverInstance.listen(listenPort, listenHost);
  });
}

/**
 * Create the controller daemon. `start()` acquires the lock, recovers prior
 * state, opens the event bus and starts the loopback server; `stop()` aborts
 * the active session, closes SSE clients and the server, releases only its
 * own lock and resolves once shutdown finished.
 */
export function createControllerDaemon({
  config = null,
  env = process.env,
  configPath,
  stateDir = null,
  runsDir = null,
  voiceDir = null,
  host = null,
  port = null,
  tokenFile = null,
  sessionRunner = null,
  sessionDeps = null,
  chatAnswer = null,
  conversation = null,
  conversationOptions = null,
  deskDir = undefined,
  log = () => {},
  now = null,
  confirmPollMs = DEFAULT_CONFIRM_POLL_MS,
  confirmWatcher = true,
  voiceOwnerCheck = null,
  voiceDriverFactory = createVoiceDriver,
  voiceStateEventMs = VOICE_STATE_EVENT_MS,
  voiceShutdownTimeoutMs = VOICE_SHUTDOWN_TIMEOUT_MS,
  capsuleBridgeFactory = null,
  openDeskImpl = null,
  deskScreenProvider = null,
} = {}) {
  const clock = resolveClock(now);
  const effectiveConfig = config ?? loadConfig({ env, configPath }).config;
  const resolvedConfigPath =
    configPath ?? resolveConfigPath({ env }) ?? undefined;
  const effectiveStateDir = resolveDaemonStateDir({
    config: effectiveConfig,
    env,
    stateDir,
  });
  const effectiveRunsDir = resolveDaemonRunsDir({
    config: effectiveConfig,
    env,
    stateDir: effectiveStateDir,
    runsDir,
  });
  const effectiveHost = host ?? effectiveConfig.daemon?.host ?? "127.0.0.1";
  const configuredPort = Number.isInteger(port)
    ? port
    : (effectiveConfig.daemon?.port ?? 8792);
  const effectiveTokenFile =
    tokenFile ?? effectiveConfig.daemon?.tokenFile ?? null;
  const effectiveVoiceDir = resolveVoiceDir({ env, voiceDir });
  const sharedChatAnswer =
    typeof chatAnswer === "function" ? chatAnswer : createChatBrain({ env });
  const persistedInitial = readPersistedState(effectiveStateDir);
  const initialLastRun = isObject(persistedInitial?.lastRun)
    ? persistedInitial.lastRun
    : null;
  const deskHub = createDeskEventHub({ now: clock });
  const runner =
    sessionRunner ??
    defaultSessionRunner({
      config: effectiveConfig,
      env,
      stateDir: effectiveStateDir,
      runsDir: effectiveRunsDir,
      log,
      sessionDeps,
      onLoopEvent: (event) => deskHub.ingestLoopEvent(event),
    });
  if (!runner || typeof runner.start !== "function") {
    throw new Error("daemon: sessionRunner must provide start(goalText)");
  }

  const startedAtMs = clock();
  let portValue = 0;
  let started = false;
  let stopping = false;
  let server = null;
  let events = null;
  let deskBusSub = null;
  let apiHandle = null;
  let gameApi = null;
  let tokenInfo = null;
  let confirmTimer = null;
  let announcedConfirmId = null;
  let closedResolve = null;
  const closedPromise = new Promise((resolveClosed) => {
    closedResolve = resolveClosed;
  });
  let voiceDriver = null;
  let voiceStarting = false;
  let voiceStateTimer = null;
  let capsuleBridge = null;

  function emit(type, payload = null, options = {}) {
    if (!events) return null;
    return events.emit(type, payload, options);
  }

  const supervisor = createRunSupervisor({
    runner,
    emit,
    clock,
    onPersist: () => persistAfterChange(),
    stopping: () => stopping,
    lastRun: initialLastRun,
  });

  const sessionContext = () => ({
    stateDir: effectiveStateDir,
    runsDir: effectiveRunsDir,
    config: effectiveConfig,
    env,
  });

  let conversationInstance = conversation;

  /** One conversation per daemon lifetime: the transcript and its serialized
   *  turn chain are shared by every HTTP client, the Desk and the CLI. */
  function getConversation() {
    if (!conversationInstance) {
      conversationInstance = createConversation({
        supervisor,
        chatAnswer: sharedChatAnswer,
        stateDir: effectiveStateDir,
        now: clock,
        ...(isObject(conversationOptions) ? conversationOptions : {}),
        onMessage: (message) => {
          emit("chat.message", { ...message });
        },
      });
    }
    return conversationInstance;
  }

  async function chatRequest(body) {
    const conv = getConversation();
    let result;
    try {
      result = await conv.handle(isObject(body) ? body : {});
    } catch (err) {
      log("chat_handle_error", { error: String(err?.message ?? err) });
      result = {
        ok: false,
        kind: "reply",
        text: "The controller could not process that message.",
      };
    }
    if (result && result.kind === "confirm" && result.ok === true) {
      try {
        checkConfirmMailbox();
      } catch {
        // The mailbox watcher retries on its next tick.
      }
    }
    return result;
  }

  function statusSnapshot() {
    const base = buildControllerStatus({
      env,
      configPath: resolvedConfigPath,
      runsDir: effectiveRunsDir,
      stateDir: effectiveStateDir,
      now: clock(),
    });
    const active = supervisor.activeRun();
    return {
      ...base,
      daemon: {
        pid: process.pid,
        port: portValue,
        startedAt: startedAtMs,
        clients: apiHandle ? apiHandle.clientCount() : 0,
        queueDepth: supervisor.queueSnapshot().length,
        activeRunId: active ? active.runId : null,
      },
    };
  }

  function writeStatus() {
    try {
      writeControllerStatusFile(effectiveStateDir, statusSnapshot());
    } catch (err) {
      log("daemon_status_write_error", {
        error: String(err?.message ?? err),
      });
    }
  }

  function currentLastRun() {
    const live =
      typeof supervisor.lastRunSnapshot === "function"
        ? supervisor.lastRunSnapshot()
        : null;
    if (live) return live;
    const persisted = readPersistedState(effectiveStateDir);
    return isObject(persisted?.lastRun) ? persisted.lastRun : initialLastRun;
  }

  function persistDaemonState() {
    const active = supervisor.activeRun();
    const summary = active
      ? {
          runId: active.runId,
          goal: active.goal,
          source: active.source,
          startedAt: active.startedAt,
          status: supervisor.activeRunSnapshot()?.status ?? "running",
          auditPath: active.auditPath ?? null,
        }
      : null;
    try {
      writeJsonAtomic(effectiveStateDir, STATE_FILE, {
        activeRun: summary,
        lastRun: currentLastRun(),
        updatedAt: clock(),
      });
    } catch (err) {
      log("daemon_state_write_error", {
        error: String(err?.message ?? err),
      });
    }
  }

  function persistAfterChange() {
    persistDaemonState();
    writeStatus();
  }

  /** Fold the shared mailbox into bus events. Recovery runs once at startup:
   *  a pending question from a dead daemon is cleared and expired, never
   *  announced or answered. */
  function checkConfirmMailbox({ recovery = false } = {}) {
    const nowValue = clock();
    const pending = readPending(effectiveStateDir);
    const answer = readAnswer(effectiveStateDir);
    const activeRunId = supervisor.activeRun()?.runId ?? null;
    if (pending) {
      const answered = answer && answer.confirmId === pending.confirmId;
      if (answered) {
        if (announcedConfirmId === pending.confirmId) {
          emit(
            "confirm.resolved",
            {
              confirmId: answer.confirmId,
              ok: answer.ok === true,
              at: answer.at,
            },
            { runId: pending.runId ?? activeRunId },
          );
          announcedConfirmId = null;
          writeStatus();
        }
        return null;
      }
      if (recovery) {
        clearPending(effectiveStateDir);
        emit(
          "confirm.expired",
          { confirmId: pending.confirmId, reason: "daemon_restart" },
          { runId: pending.runId ?? null },
        );
        announcedConfirmId = null;
        return null;
      }
      if (isPendingExpired(pending, nowValue)) {
        clearPending(effectiveStateDir);
        emit(
          "confirm.expired",
          { confirmId: pending.confirmId, reason: "expired" },
          { runId: pending.runId ?? activeRunId },
        );
        if (announcedConfirmId === pending.confirmId) announcedConfirmId = null;
        writeStatus();
        return null;
      }
      if (announcedConfirmId !== pending.confirmId) {
        announcedConfirmId = pending.confirmId;
        emit("confirm.requested", sanitizePending(pending, nowValue), {
          runId: pending.runId ?? activeRunId,
        });
        writeStatus();
      }
      return sanitizePending(pending, nowValue);
    }
    if (announcedConfirmId) {
      const resolvedId = announcedConfirmId;
      announcedConfirmId = null;
      if (answer && answer.confirmId === resolvedId) {
        emit(
          "confirm.resolved",
          { confirmId: resolvedId, ok: answer.ok === true, at: answer.at },
          { runId: activeRunId },
        );
      } else {
        emit(
          "confirm.expired",
          { confirmId: resolvedId, reason: "cleared" },
          { runId: activeRunId },
        );
      }
      writeStatus();
    }
    return null;
  }

  function readVoiceFileStatus() {
    const fromState = readVoiceStatus(effectiveStateDir);
    if (fromState) return fromState;
    if (effectiveVoiceDir && effectiveVoiceDir !== effectiveStateDir) {
      return readVoiceStatus(effectiveVoiceDir);
    }
    return null;
  }

  function voiceSnapshot() {
    const fileStatus = readVoiceFileStatus();
    if (voiceDriver) {
      const live =
        typeof voiceDriver.status === "function" ? voiceDriver.status() : null;
      return {
        ...(fileStatus ?? {}),
        ...(isObject(live) ? live : {}),
        managedByDaemon: true,
      };
    }
    return {
      ...(fileStatus ?? {}),
      running: false,
      listening: false,
      managedByDaemon: false,
    };
  }

  function emitVoiceState(reason = null) {
    const payload = voiceSnapshot();
    if (reason) payload.reason = reason;
    emit("voice.state", payload);
  }

  function stopVoiceStateTimer() {
    if (voiceStateTimer) {
      clearInterval(voiceStateTimer);
      voiceStateTimer = null;
    }
  }

  function startVoiceStateTimer() {
    if (voiceStateTimer) return;
    const intervalMs =
      Number.isFinite(voiceStateEventMs) && voiceStateEventMs > 0
        ? voiceStateEventMs
        : VOICE_STATE_EVENT_MS;
    voiceStateTimer = setInterval(() => {
      if (voiceDriver) emitVoiceState();
    }, intervalMs);
    voiceStateTimer.unref?.();
  }

  async function checkVoiceOwner(childPid = null) {
    if (typeof voiceOwnerCheck === "function") {
      const result = await Promise.resolve(
        voiceOwnerCheck({ childPid, pid: process.pid }),
      );
      if (isObject(result)) {
        return {
          busy: result.busy === true,
          pids: Array.isArray(result.pids) ? result.pids : [],
        };
      }
      return { busy: Boolean(result), pids: [] };
    }
    return scanVoiceOwnerPids({ childPid });
  }

  async function voiceSessionRunner(ctx = {}) {
    const goalText =
      typeof ctx.goal === "string"
        ? ctx.goal
        : typeof ctx.goalText === "string"
          ? ctx.goalText
          : "";
    if (typeof supervisor.runGoalHandle === "function") {
      const res = await supervisor.runGoalHandle(goalText, "voice", ctx);
      if (!res || res.ok !== true) {
        const reason =
          typeof res?.reason === "string" && res.reason
            ? res.reason
            : "session_start_failed";
        throw refusalError(reason);
      }
      return res.handle;
    }
    const current =
      typeof supervisor.activeRun === "function"
        ? supervisor.activeRun()
        : null;
    if (current) throw refusalError("run_already_active");
    const res = await supervisor.submitGoal(
      { text: goalText, mode: "new", source: "voice" },
      sessionContext(),
    );
    const startedRun =
      typeof supervisor.activeRun === "function"
        ? supervisor.activeRun()
        : null;
    if (!res || res.body?.accepted !== true || !startedRun) {
      const reason =
        typeof res?.body?.reason === "string" && res.body.reason
          ? res.body.reason
          : "session_start_failed";
      throw refusalError(reason);
    }
    return startedRun.handle;
  }

  function finalizeVoiceDriver(driver, reason = null) {
    if (voiceDriver !== driver) return;
    voiceDriver = null;
    stopVoiceStateTimer();
    emitVoiceState(reason);
  }

  function watchVoiceDriver(driver) {
    const done = driver?.done;
    if (!done || typeof done.then !== "function") return;
    Promise.resolve(done).then(
      () => finalizeVoiceDriver(driver, "voice_driver_done"),
      () => finalizeVoiceDriver(driver, "voice_driver_done"),
    );
  }

  async function voiceStart() {
    if (voiceDriver) {
      return {
        status: 200,
        body: { ok: true, alreadyRunning: true, voice: voiceSnapshot() },
      };
    }
    if (voiceStarting) {
      return {
        status: 409,
        body: { ok: false, reason: "voice_starting", voice: voiceSnapshot() },
      };
    }
    voiceStarting = true;
    try {
      const owner = await checkVoiceOwner();
      if (owner.busy) {
        return {
          status: 409,
          body: {
            ok: false,
            reason: "voice_owner_busy",
            pids: owner.pids,
          },
        };
      }
      const clientPath =
        effectiveConfig.voice?.clientPath ||
        String(env?.FISH_VOICE_CLIENT ?? "").trim() ||
        null;
      let created;
      try {
        created = await voiceDriverFactory({
          voiceDir: effectiveVoiceDir,
          runsDir: effectiveRunsDir,
          stateDir: effectiveStateDir,
          env,
          config: effectiveConfig,
          log: (kind, data) => {
            log("voice", { kind, data });
            if (VOICE_STATE_LOG_KINDS.has(kind) && voiceDriver) {
              emitVoiceState(kind);
            }
          },
          ...(clientPath ? { voiceClientPath: clientPath } : {}),
          sessionRunner: voiceSessionRunner,
          chatAnswer: sharedChatAnswer,
        });
        if (!created || typeof created !== "object") {
          throw new Error("voice driver factory returned no handle");
        }
      } catch (err) {
        if (err?.code === "realtime_spend_gate_refused") {
          emitVoiceState("realtime_spend_gate_refused");
          return {
            status: 403,
            body: {
              ok: false,
              reason: err.gateReason ?? "realtime_spend_gate_refused",
              error: String(err?.message ?? "").slice(0, 300),
              voice: voiceSnapshot(),
            },
          };
        }
        const reason =
          typeof err?.code === "string" && err.code
            ? err.code
            : typeof err?.reason === "string" && err.reason
              ? err.reason
              : "voice_start_failed";
        const error = String(err?.message ?? err ?? "").slice(0, 200);
        return {
          status: 400,
          body: { ok: false, reason, ...(error ? { error } : {}) },
        };
      }
      voiceDriver = created;
      watchVoiceDriver(created);
      startVoiceStateTimer();
      emitVoiceState("voice_start");
      return { status: 200, body: { ok: true, voice: voiceSnapshot() } };
    } finally {
      voiceStarting = false;
    }
  }

  async function voiceStop() {
    const active = voiceDriver;
    if (!active) {
      return {
        status: 200,
        body: { ok: true, alreadyStopped: true, voice: voiceSnapshot() },
      };
    }
    voiceDriver = null;
    stopVoiceStateTimer();
    let result = null;
    if (typeof active.shutdown === "function") {
      const limitMs =
        Number.isFinite(voiceShutdownTimeoutMs) && voiceShutdownTimeoutMs > 0
          ? voiceShutdownTimeoutMs
          : VOICE_SHUTDOWN_TIMEOUT_MS;
      result = await Promise.race([
        Promise.resolve(active.shutdown("voice_stop")).catch(() => null),
        new Promise((resolveTimeout) => {
          const timer = setTimeout(() => resolveTimeout(null), limitMs);
          timer.unref?.();
        }),
      ]);
    }
    emitVoiceState("voice_stop");
    return {
      status: 200,
      body: { ok: true, voice: voiceSnapshot() },
    };
  }

  function snapshot() {
    return {
      status: statusSnapshot(),
      activeRun: supervisor.activeRunSnapshot(),
      lastRun: currentLastRun(),
      queue: supervisor.queueSnapshot(),
      pendingConfirm: checkConfirmMailbox(),
      voice: voiceSnapshot(),
      chat: getConversation().snapshot(),
      eventsCursor: {
        lastSeq: events ? events.lastSeq : 0,
        oldestSeq: events ? events.oldestAvailableSeq() : 1,
      },
    };
  }

  async function submitGoal(body) {
    const result = await supervisor.submitGoal(body, sessionContext());
    if (
      result &&
      typeof result.status === "number" &&
      result.status >= 200 &&
      result.status < 300 &&
      isObject(body) &&
      body.mode === "steer" &&
      typeof body.text === "string" &&
      body.text.trim()
    ) {
      deskHub.emit(
        "steer.sent",
        { text: body.text.trim().slice(0, 300) },
        {
          runId: result.body?.runId ?? supervisor.activeRun()?.runId ?? null,
        },
      );
    }
    return result;
  }

  function deskState() {
    return deskHub.snapshot({
      daemonVersion: daemonPackageVersion(),
      status: statusSnapshot(),
      activeRun: supervisor.activeRunSnapshot(),
      lastRun: currentLastRun(),
      queue: supervisor.queueSnapshot(),
      pendingConfirm: checkConfirmMailbox(),
      safetyMode: effectiveConfig.safety?.mode === "yolo" ? "yolo" : "strict",
      capabilities: {
        gameFrames: false,
        mjpegUrl: "/v1/game/frames.mjpeg",
        screenUrl: "/v1/desk/screen.jpg",
        gameSkillsUrl: "/v1/game/skills",
      },
    });
  }

  async function answerConfirmRequest(body = {}) {
    if (!isObject(body)) {
      return { status: 400, body: { ok: false, reason: "invalid_body" } };
    }
    const decision = body.decision;
    if (!CONFIRM_DECISIONS.includes(decision)) {
      return { status: 400, body: { ok: false, reason: "invalid_decision" } };
    }
    const ok = decision === "allow";
    const pendingBefore = readPending(effectiveStateDir);
    let confirmId = body.confirmId;
    if (confirmId === undefined || confirmId === null || confirmId === "") {
      if (!pendingBefore) {
        return {
          status: 409,
          body: { ok: false, reason: "no_pending_confirmation" },
        };
      }
      confirmId = pendingBefore.confirmId;
    }
    const result = answerConfirm(effectiveStateDir, {
      confirmId,
      ok,
      now: clock(),
    });
    const activeRunId = supervisor.activeRun()?.runId ?? null;
    if (result.refused === true) {
      if (result.reason === "confirmation_expired") {
        clearPending(effectiveStateDir);
        if (announcedConfirmId === confirmId) announcedConfirmId = null;
        emit(
          "confirm.expired",
          {
            confirmId: typeof confirmId === "string" ? confirmId : null,
            reason: "confirmation_expired",
          },
          { runId: pendingBefore?.runId ?? activeRunId },
        );
        writeStatus();
      }
      return {
        status: 409,
        body: {
          ok: false,
          reason: result.reason,
          ...(result.expected ? { expected: result.expected } : {}),
        },
      };
    }
    if (announcedConfirmId === result.confirmId) announcedConfirmId = null;
    emit(
      "confirm.resolved",
      { confirmId: result.confirmId, ok: result.ok === true, at: result.at },
      { runId: pendingBefore?.runId ?? activeRunId },
    );
    writeStatus();
    return {
      status: 200,
      body: { ok: true, confirmId: result.confirmId, decision },
    };
  }

  const screenProvider =
    deskScreenProvider ??
    createDeskScreenProvider({
      getPort: () => portValue,
      getToken: () => tokenInfo?.token ?? null,
      fetchImpl: globalThis.fetch,
      now: clock,
    });

  const surface = {
    get events() {
      return events;
    },
    get deskEvents() {
      return deskHub;
    },
    deskState,
    deskScreenJpeg: () => screenProvider.screenJpeg(),
    snapshot,
    statusSnapshot,
    submitGoal,
    answerConfirm: answerConfirmRequest,
    chat: chatRequest,
    voiceStart: (body) => voiceStart(body),
    voiceStop: () => voiceStop(),
  };

  async function acquireLock() {
    mkdirSync(effectiveStateDir, { recursive: true, mode: 0o700 });
    chmodSync(effectiveStateDir, 0o700);
    const lockPath = lockPathFor(effectiveStateDir);
    if (existsSync(lockPath)) {
      const existing = readDaemonLock(effectiveStateDir);
      if (existing && isPidAlive(existing.pid)) {
        throw refusalError("already_running", {
          pid: existing.pid,
          port: existing.port,
        });
      }
      if (existing && existing.port > 0) {
        const listening = await isPortListening(existing.port);
        if (listening) {
          throw refusalError("port_busy", { port: existing.port });
        }
      }
      rmSync(lockPath, { force: true });
    }
    let fd;
    try {
      fd = openSync(lockPath, "wx", 0o600);
    } catch (err) {
      const existing = readDaemonLock(effectiveStateDir);
      if (err?.code === "EEXIST" || (existing && isPidAlive(existing.pid))) {
        throw refusalError("already_running", {
          pid: existing?.pid ?? null,
          port: existing?.port ?? null,
        });
      }
      throw err;
    }
    try {
      writeFileSync(
        fd,
        JSON.stringify({
          pid: process.pid,
          port: 0,
          startedAt: startedAtMs,
        }),
      );
    } finally {
      closeSync(fd);
    }
    chmodSync(lockPath, 0o600);
    writeLockAtomic(effectiveStateDir, {
      pid: process.pid,
      port: 0,
      startedAt: startedAtMs,
    });
  }

  function recoverOnStartup() {
    const prior = readPersistedState(effectiveStateDir);
    const priorRun = isObject(prior?.activeRun) ? prior.activeRun : null;
    if (priorRun) {
      const previousStatus =
        typeof priorRun.status === "string" ? priorRun.status : null;
      if (
        previousStatus === "running" ||
        previousStatus === "awaiting_confirmation"
      ) {
        emit(
          "run.interrupted",
          {
            runId: typeof priorRun.runId === "string" ? priorRun.runId : null,
            goal: typeof priorRun.goal === "string" ? priorRun.goal : "",
            previousStatus,
            reason: "daemon_restart",
          },
          { runId: typeof priorRun.runId === "string" ? priorRun.runId : null },
        );
      }
    }
    persistDaemonState();
    checkConfirmMailbox({ recovery: true });
  }

  function toCapsuleCommandResult(result, fallbackReason = "command_failed") {
    const status =
      result && typeof result.status === "number" ? result.status : null;
    const body = isObject(result?.body) ? result.body : {};
    const ok =
      status !== null
        ? status >= 200 &&
          status < 300 &&
          body.ok !== false &&
          body.accepted !== false
        : Boolean(result?.ok);
    if (ok) return { ok: true };
    const reason =
      typeof body.reason === "string" && body.reason
        ? body.reason
        : typeof result?.reason === "string" && result.reason
          ? result.reason
          : fallbackReason;
    const message =
      typeof body.error === "string" && body.error.trim()
        ? body.error.trim().slice(0, 140)
        : typeof result?.error === "string" && result.error.trim()
          ? result.error.trim().slice(0, 140)
          : "";
    return { ok: false, reason, ...(message ? { message } : {}) };
  }

  async function openDeskFromCapsule() {
    const url = `http://127.0.0.1:${portValue}/`;
    if (typeof openDeskImpl === "function") {
      try {
        const result = await Promise.resolve(openDeskImpl(url));
        if (result && typeof result === "object" && result.ok === false) {
          return {
            ok: false,
            reason:
              typeof result.reason === "string"
                ? result.reason
                : "open_desk_failed",
          };
        }
        return { ok: true };
      } catch {
        return { ok: false, reason: "open_desk_failed" };
      }
    }
    if (process.platform !== "darwin") {
      return { ok: false, reason: "unsupported_platform" };
    }
    try {
      const child = spawn("open", [url], { stdio: "ignore", detached: true });
      child.unref?.();
      return { ok: true };
    } catch {
      return { ok: false, reason: "open_desk_failed" };
    }
  }

  async function handleCapsuleCommand(cmd, meta = {}) {
    try {
      if (cmd === "toggle_voice") {
        const running = voiceSnapshot().running === true;
        const result = running ? await voiceStop() : await voiceStart();
        try {
          emitVoiceState(cmd);
        } catch {
          // Event emission never breaks a capsule command.
        }
        return toCapsuleCommandResult(result, "voice_toggle_failed");
      }
      if (cmd === "disconnect_voice") {
        const result = await voiceStop();
        try {
          emitVoiceState(cmd);
        } catch {
          // Event emission never breaks a capsule command.
        }
        return toCapsuleCommandResult(result, "voice_stop_failed");
      }
      if (cmd === "allow" || cmd === "deny") {
        const result = await answerConfirmRequest({
          decision: cmd,
          confirmId: meta?.confirmId ?? null,
        });
        return toCapsuleCommandResult(result, "confirm_failed");
      }
      if (cmd === "stop_action") {
        const result = await submitGoal({
          text: "",
          mode: "stop",
          source: "capsule",
        });
        return toCapsuleCommandResult(result, "no_active_run");
      }
      if (cmd === "resume") {
        const result = await submitGoal({
          text: "",
          mode: "resume",
          source: "capsule",
        });
        return toCapsuleCommandResult(result, "no_active_run");
      }
      if (cmd === "open_desk") return await openDeskFromCapsule();
      return { ok: false, reason: "unknown_command" };
    } catch (err) {
      return {
        ok: false,
        reason: "command_failed",
        message: String(err?.message ?? err).slice(0, 140),
      };
    }
  }

  async function startCapsuleBridgeIfEnabled() {
    if (effectiveConfig.capsule?.enabled !== true || capsuleBridge !== null) {
      return;
    }
    const capsuleConfig = effectiveConfig.capsule;
    const factory =
      typeof capsuleBridgeFactory === "function"
        ? capsuleBridgeFactory
        : startCapsuleBridge;
    const getState = async () => ({ ...snapshot(), nowMs: clock() });
    try {
      capsuleBridge = await factory({
        enabled: true,
        pollMs: capsuleConfig.pollMs,
        position: capsuleConfig.position,
        theme: capsuleConfig.theme,
        maxWidth: capsuleConfig.maxWidth,
        bubbleTtlMs: capsuleConfig.bubbleTtlMs,
        getState,
        onCommand: handleCapsuleCommand,
        logger: (kind, data) => log("capsule", { kind, data }),
      });
    } catch (err) {
      capsuleBridge = null;
      log("capsule", {
        kind: "capsule_ready_failed",
        error: String(err?.message ?? err).slice(0, 200),
      });
      return;
    }
    const ready = capsuleBridge?.ready;
    if (ready && typeof ready.then === "function") {
      Promise.resolve(ready).catch((err) => {
        log("capsule", {
          kind: "capsule_ready_failed",
          error: String(err?.message ?? err).slice(0, 200),
        });
      });
    }
    if (typeof capsuleBridge?.pushSnapshot === "function") {
      try {
        await Promise.resolve(capsuleBridge.pushSnapshot(await getState()));
      } catch {
        // Initial push is best-effort; the poll loop will retry.
      }
    }
  }

  async function stopCapsuleBridgeSafe() {
    const bridge = capsuleBridge;
    capsuleBridge = null;
    if (!bridge || typeof bridge.stop !== "function") return;
    try {
      await Promise.race([
        Promise.resolve(bridge.stop()).catch(() => null),
        new Promise((resolveTimeout) => {
          const timer = setTimeout(resolveTimeout, 4000);
          timer.unref?.();
        }),
      ]);
    } catch {
      // Capsule stop is best-effort on daemon shutdown.
    }
  }

  async function start() {
    if (started) {
      return { pid: process.pid, port: portValue, host: effectiveHost };
    }
    if (stopping) throw new Error("daemon: cannot start after stop");
    await acquireLock();
    try {
      tokenInfo = loadOrCreateDaemonToken({
        stateDir: effectiveStateDir,
        tokenFile: effectiveTokenFile,
      });
      events = createEventBus({
        stateDir: effectiveStateDir,
        ringSize: effectiveConfig.events?.ring,
        maxBytes: effectiveConfig.events?.maxBytes,
        clientQueue: effectiveConfig.events?.clientQueue,
        now: clock,
      });
      deskBusSub = events.subscribe({ queue: 256 });
      (async () => {
        try {
          while (deskBusSub && !deskBusSub.closed) {
            const envelope = await deskBusSub.next();
            if (!envelope) break;
            deskHub.ingestEnvelope(envelope);
          }
        } catch {
          // Desk feed fan-out is best-effort; controller events still flow.
        }
      })();
      recoverOnStartup();
      gameApi = createGameApi({ config: effectiveConfig.game });
      apiHandle = createApiHandler({
        daemon: surface,
        conversation: {
          handle: (body) => chatRequest(body),
          snapshot: () => getConversation().snapshot(),
        },
        token: tokenInfo.token,
        getPort: () => portValue,
        heartbeatMs: effectiveConfig.events?.heartbeatMs,
        clientQueue: effectiveConfig.events?.clientQueue,
        deskDir,
        game: gameApi,
        now: clock,
      });
      server = createServer(apiHandle.handle);
      server.on("clientError", (_err, socket) => {
        try {
          socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
        } catch {
          // Socket already closed.
        }
      });
      try {
        await listenServer(server, effectiveHost, configuredPort);
      } catch (err) {
        if (err?.code === "EADDRINUSE") {
          throw refusalError("port_busy", { port: configuredPort });
        }
        if (err?.code === "EADDRNOTAVAIL" || err?.code === "EACCES") {
          throw refusalError("bind_failed", { port: configuredPort });
        }
        throw err;
      }
      const address = server.address();
      portValue =
        address && typeof address === "object" ? address.port : configuredPort;
      writeLockAtomic(effectiveStateDir, {
        pid: process.pid,
        port: portValue,
        startedAt: startedAtMs,
      });
      started = true;
      emit("daemon.started", {
        pid: process.pid,
        port: portValue,
        host: effectiveHost,
        startedAt: startedAtMs,
      });
      writeStatus();
      if (confirmWatcher) {
        confirmTimer = setInterval(
          () => {
            try {
              checkConfirmMailbox();
            } catch {
              // A mailbox read failure leaves the next tick to retry.
            }
          },
          Math.max(1, confirmPollMs),
        );
        confirmTimer.unref?.();
      }
      await startCapsuleBridgeIfEnabled();
      return { pid: process.pid, port: portValue, host: effectiveHost };
    } catch (err) {
      await stopCapsuleBridgeSafe();
      if (server) {
        try {
          server.close();
        } catch {
          // Not listening yet.
        }
      }
      if (apiHandle) {
        try {
          apiHandle.closeSseClients();
        } catch {
          // No clients yet.
        }
      }
      try {
        deskBusSub?.close();
        deskBusSub = null;
        deskHub.close();
        events?.close();
      } catch {
        // Best-effort bus shutdown on a failed start.
      }
      removeOurLock(effectiveStateDir);
      throw err;
    }
  }

  async function stop({ reason = "shutdown" } = {}) {
    if (stopping) return closedPromise;
    stopping = true;
    if (confirmTimer) {
      clearInterval(confirmTimer);
      confirmTimer = null;
    }
    stopVoiceStateTimer();
    await stopCapsuleBridgeSafe();
    const voiceToStop = voiceDriver;
    voiceDriver = null;
    if (voiceToStop && typeof voiceToStop.shutdown === "function") {
      const limitMs =
        Number.isFinite(voiceShutdownTimeoutMs) && voiceShutdownTimeoutMs > 0
          ? voiceShutdownTimeoutMs
          : VOICE_SHUTDOWN_TIMEOUT_MS;
      await Promise.race([
        Promise.resolve(voiceToStop.shutdown("daemon_stopping")).catch(
          () => null,
        ),
        new Promise((resolveTimeout) => {
          const timer = setTimeout(() => resolveTimeout(null), limitMs);
          timer.unref?.();
        }),
      ]);
    }
    if (started && events) {
      try {
        emit("daemon.stopping", { pid: process.pid, reason });
      } catch {
        // The stop path continues even if the event append failed.
      }
      await new Promise((resolveTick) => setImmediate(resolveTick));
    }
    if (deskBusSub) {
      try {
        deskBusSub.close();
      } catch {
        // Already closed.
      }
      deskBusSub = null;
    }
    if (apiHandle) {
      try {
        apiHandle.closeSseClients();
      } catch {
        // Closing a client that went away needs no retry.
      }
    }
    if (gameApi) {
      try {
        await gameApi.close();
      } catch {
        // Closing an idle game helper needs no retry.
      }
      gameApi = null;
    }
    deskHub.close();
    const active = supervisor.activeRun();
    if (active) {
      if (typeof active.handle?.abort === "function") {
        try {
          active.handle.abort("daemon_stopping");
        } catch {
          // The settle path still records the outcome.
        }
      }
      if (
        active.handle?.settled &&
        typeof active.handle.settled.then === "function"
      ) {
        await Promise.race([
          Promise.resolve(active.handle.settled).catch(() => null),
          new Promise((resolveTimeout) => {
            const timer = setTimeout(resolveTimeout, 300);
            timer.unref?.();
          }),
        ]);
      }
    }
    persistDaemonState();
    writeStatus();
    if (server) {
      const toClose = server;
      server = null;
      await new Promise((resolveClose) => {
        try {
          toClose.close(() => resolveClose());
          toClose.closeAllConnections?.();
        } catch {
          resolveClose();
        }
      });
    }
    if (events) {
      try {
        events.close();
      } catch {
        // Best-effort subscriber close.
      }
    }
    removeOurLock(effectiveStateDir);
    started = false;
    closedResolve?.();
    return closedPromise;
  }

  return {
    get stateDir() {
      return effectiveStateDir;
    },
    get runsDir() {
      return effectiveRunsDir;
    },
    get host() {
      return effectiveHost;
    },
    get port() {
      return portValue;
    },
    get startedAt() {
      return startedAtMs;
    },
    get started() {
      return started;
    },
    get events() {
      return events;
    },
    get deskEvents() {
      return deskHub;
    },
    get tokenPath() {
      return tokenInfo?.path ?? null;
    },
    get closed() {
      return closedPromise;
    },
    start,
    stop,
    snapshot,
    statusSnapshot,
    deskState,
    submitGoal: (body) => submitGoal(body),
    answerConfirm: (body) => answerConfirmRequest(body),
    chat: (body) => chatRequest(body),
    voiceStart: (body) => voiceStart(body),
    voiceStop: () => voiceStop(),
    get conversation() {
      return getConversation();
    },
    checkConfirmMailbox,
  };
}
