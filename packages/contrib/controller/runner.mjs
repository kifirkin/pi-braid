// Controller run supervisor: at most one desktop-driving session at a time,
// a bounded FIFO of waiting goals, and the lifecycle events each transition
// emits. The daemon owns the lock, the mailbox and the event bus; this module
// owns the run handle and the queue around it so the two stay separable.
import { randomBytes } from "node:crypto";

export const MAX_GOAL_QUEUE = 20;
export const GOAL_MODES = ["new", "steer", "pause", "resume", "stop"];

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cloneJson(value) {
  return value == null ? null : JSON.parse(JSON.stringify(value));
}

function safeStatus(handle) {
  if (!handle || typeof handle.status !== "function") return {};
  try {
    const value = handle.status();
    return isObject(value) ? value : {};
  } catch {
    return {};
  }
}

/** Create the run supervisor over one session runner and one event emitter. */
export function createRunSupervisor({
  runner,
  emit,
  clock,
  onPersist = () => {},
  stopping = () => false,
  lastRun: initialLastRun = null,
} = {}) {
  let active = null;
  let starting = false;
  let draining = false;
  let lastRun = isObject(initialLastRun) ? cloneJson(initialLastRun) : null;
  const queue = [];

  function activeRunSnapshot() {
    if (!active) return null;
    const status = safeStatus(active.handle);
    return {
      runId: active.runId,
      goal: active.goal,
      source: active.source,
      startedAt: active.startedAt,
      status: typeof status.status === "string" ? status.status : "running",
      reason: status.reason ?? null,
      pauseReason: status.pauseReason ?? null,
      userTakeover: status.userTakeover === true,
      paused: status.paused === true,
      steps: Number.isInteger(status.steps) ? status.steps : 0,
      lastAction: status.lastAction ?? null,
      pending: status.pending ?? null,
      question: status.question ?? null,
      auditPath: active.auditPath ?? null,
    };
  }

  function queueSnapshot() {
    return queue.map((item, index) => ({
      position: index + 1,
      goal: item.text,
      source: item.source,
      enqueuedAt: item.enqueuedAt,
    }));
  }

  function makeRunId() {
    return `run-${clock()}-${randomBytes(3).toString("hex")}`;
  }

  function lastRunSnapshot() {
    return cloneJson(lastRun);
  }

  function handleSettled(run, result) {
    if (active !== run) return;
    const status = safeStatus(run.handle);
    const finalStatus =
      typeof result?.status === "string"
        ? result.status
        : typeof status.status === "string"
          ? status.status
          : "done";
    const reason =
      result?.reason !== undefined ? result.reason : (status.reason ?? null);
    const auditPath =
      typeof result?.auditPath === "string"
        ? result.auditPath
        : typeof run.auditPath === "string"
          ? run.auditPath
          : null;
    const steps = Number.isInteger(status.steps)
      ? status.steps
      : typeof result?.summary?.steps === "number"
        ? result.summary.steps
        : 0;
    lastRun = {
      runId: run.runId,
      goal: run.goal,
      source: run.source,
      startedAt: run.startedAt,
      settledAt: clock(),
      status: finalStatus,
      reason: reason ?? null,
      steps,
      lastAction: status.lastAction ?? null,
      question: result?.question ?? status.question ?? null,
      answer: typeof result?.answer === "string" ? result.answer : null,
      auditPath,
    };
    active = null;
    onPersist();
    if (stopping()) return;
    emit(
      "run.settled",
      {
        runId: run.runId,
        goal: run.goal,
        status: finalStatus,
        reason: reason ?? null,
        auditPath,
      },
      { runId: run.runId },
    );
    void drainQueue();
  }

  function watchSettled(run) {
    const settled = run.handle?.settled;
    if (!settled || typeof settled.then !== "function") return;
    Promise.resolve(settled).then(
      (result) => handleSettled(run, isObject(result) ? result : {}),
      (error) =>
        handleSettled(run, {
          status: "error",
          reason: "session_error",
          error: String(error?.message ?? error),
        }),
    );
  }

  /** Start one session. The caller guarantees no active run and no start in
   *  flight; a runner refusal returns its structured 409 body unchanged. */
  async function startRun(text, source, context = {}) {
    starting = true;
    const runId = makeRunId();
    let handle;
    try {
      handle = await Promise.resolve(
        runner.start(text, {
          runId,
          goal: text,
          source,
          ...context,
        }),
      );
    } catch (err) {
      starting = false;
      const reason =
        typeof err?.reason === "string" && err.reason
          ? err.reason
          : typeof err?.code === "string" && err.code
            ? err.code
            : "session_start_failed";
      return {
        status: 409,
        body: { accepted: false, queued: false, runId: null, reason },
      };
    }
    starting = false;
    if (!handle || typeof handle !== "object") {
      return {
        status: 500,
        body: {
          accepted: false,
          queued: false,
          runId: null,
          reason: "session_start_failed",
        },
      };
    }
    active = {
      runId,
      goal: text,
      source,
      startedAt: clock(),
      handle,
      auditPath: typeof handle.auditPath === "string" ? handle.auditPath : null,
    };
    emit(
      "run.started",
      {
        runId,
        goal: text,
        source,
        auditPath: active.auditPath,
      },
      { runId },
    );
    onPersist();
    watchSettled(active);
    return { status: 200, body: { accepted: true, queued: false, runId } };
  }

  async function drainQueue(context = {}) {
    if (draining) return;
    draining = true;
    try {
      while (!active && !starting && !stopping() && queue.length > 0) {
        const next = queue.shift();
        await startRun(next.text, next.source, context);
      }
    } finally {
      draining = false;
    }
  }

  /** Submit a goal in one of the five modes. Returns { status, body }. */
  async function submitGoal(body = {}, context = {}) {
    if (!isObject(body)) {
      return { status: 400, body: { accepted: false, reason: "invalid_body" } };
    }
    const mode = body.mode === undefined ? "new" : body.mode;
    if (!GOAL_MODES.includes(mode)) {
      return { status: 400, body: { accepted: false, reason: "invalid_mode" } };
    }
    const text = typeof body.text === "string" ? body.text.trim() : "";
    const source =
      typeof body.source === "string" && body.source.trim()
        ? body.source.trim().slice(0, 64)
        : "unknown";
    if ((mode === "new" || mode === "steer") && !text) {
      return {
        status: 400,
        body: { accepted: false, reason: "text_required" },
      };
    }
    if (mode === "new") {
      if (active || starting || draining) {
        if (queue.length >= MAX_GOAL_QUEUE) {
          return {
            status: 409,
            body: { accepted: false, reason: "queue_full" },
          };
        }
        queue.push({ text, source, enqueuedAt: clock() });
        emit("run.queued", { position: queue.length, goal: text, source });
        onPersist();
        return {
          status: 202,
          body: {
            accepted: true,
            queued: true,
            position: queue.length,
            runId: null,
          },
        };
      }
      return await startRun(text, source, context);
    }
    if (!active) {
      return {
        status: 409,
        body: { accepted: false, reason: "no_active_run" },
      };
    }
    const { runId } = active;
    if (mode === "steer") {
      let result;
      try {
        result =
          typeof active.handle.steer === "function"
            ? active.handle.steer(text)
            : { ok: false, reason: "steer_unsupported" };
      } catch (err) {
        result = { ok: false, reason: String(err?.message ?? err) };
      }
      if (result && result.ok === false) {
        return {
          status: 409,
          body: {
            accepted: false,
            runId,
            reason:
              typeof result.reason === "string"
                ? result.reason
                : "steer_refused",
          },
        };
      }
      return {
        status: 200,
        body: { accepted: true, runId, queued: false, mode: "steer" },
      };
    }
    if (mode === "pause") {
      if (typeof active.handle.pause === "function") active.handle.pause();
      emit("run.paused", { runId }, { runId });
      onPersist();
      return {
        status: 200,
        body: { accepted: true, runId, queued: false, mode: "pause" },
      };
    }
    if (mode === "resume") {
      if (typeof active.handle.resume === "function") active.handle.resume();
      emit("run.resumed", { runId }, { runId });
      onPersist();
      return {
        status: 200,
        body: { accepted: true, runId, queued: false, mode: "resume" },
      };
    }
    if (typeof active.handle.abort === "function") {
      try {
        active.handle.abort("owner_stop");
      } catch {
        // The session settle path still records the run outcome.
      }
    }
    emit("run.stopped", { runId, reason: "owner_stop" }, { runId });
    onPersist();
    return {
      status: 200,
      body: { accepted: true, runId, queued: false, mode: "stop" },
    };
  }

  /** Start the first run for one caller-held handle (used by the daemon voice
   *  driver so voice goals share the supervisor's active slot). Returns
   *  { ok, runId, handle } or { ok: false, reason }; busy never queues. */
  async function runGoalHandle(text, source = "voice", context = {}) {
    if (active || starting) {
      return { ok: false, reason: "run_already_active" };
    }
    const res = await startRun(String(text || "").trim(), source, context);
    if (res.status === 200 && res.body?.accepted && active) {
      return { ok: true, runId: active.runId, handle: active.handle };
    }
    return { ok: false, reason: res.body?.reason || "session_start_failed" };
  }

  return {
    submitGoal,
    startRun,
    runGoalHandle,
    drainQueue,
    activeRunSnapshot,
    lastRunSnapshot,
    queueSnapshot,
    activeRun: () => active,
  };
}
