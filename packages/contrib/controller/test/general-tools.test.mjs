import test from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";

import {
  CLEAN_SHELL_PATH,
  DEFAULT_RUN_SHELL_MAX_OUTPUT_BYTES,
  DEFAULT_RUN_SHELL_TIMEOUT_MS,
  createRunShellTool,
  normalizeAppKey,
  resolveMacAppName,
} from "../tools.mjs";
import { createRunSupervisor } from "../runner.mjs";

const CANDIDATES = [
  "/Applications/Mail.app",
  "/Applications/Safari.app",
  "/Applications/Calculator.app",
  "/System/Applications/Terminal.app",
  "/System/Applications/Notes.app",
  "/System/Applications/System Settings.app",
  "/System/Applications/Utilities/Finder.app",
  "/System/Applications/Messages.app",
  "/System/Applications/Calendar.app",
  "/System/Applications/Reminders.app",
  "/System/Applications/Music.app",
];

test("resolveMacAppName maps generic OS aliases to present candidates", () => {
  const cases = [
    ["email", "Mail"],
    ["email app", "Mail"],
    ["mail app", "Mail"],
    ["mail", "Mail"],
    ["browser", "Safari"],
    ["web browser", "Safari"],
    ["calculator", "Calculator"],
    ["calc", "Calculator"],
    ["calculator app", "Calculator"],
    ["terminal", "Terminal"],
    ["terminal app", "Terminal"],
    ["shell", "Terminal"],
    ["notes", "Notes"],
    ["settings", "System Settings"],
    ["system settings", "System Settings"],
    ["system preferences", "System Settings"],
    ["preferences", "System Settings"],
    ["finder", "Finder"],
    ["files", "Finder"],
    ["messages", "Messages"],
    ["calendar", "Calendar"],
    ["reminders", "Reminders"],
    ["music", "Music"],
  ];
  for (const [phrase, expected] of cases) {
    assert.equal(
      resolveMacAppName(phrase, { candidates: CANDIDATES }),
      expected,
      phrase,
    );
  }
  assert.equal(
    resolveMacAppName("Browser", { candidates: CANDIDATES }),
    "Safari",
  );
});

test("resolveMacAppName falls back to the first browser when Safari is absent", () => {
  assert.equal(
    resolveMacAppName("browser", {
      candidates: ["Mail", "Google Chrome", "Firefox"],
    }),
    "Google Chrome",
  );
  assert.equal(
    resolveMacAppName("web browser", { candidates: ["Mail", "Notes"] }),
    null,
  );
});

test("resolveMacAppName keeps only names present in candidates and skips missing alias targets", () => {
  assert.equal(resolveMacAppName("calculator", { candidates: ["Mail"] }), null);
  assert.equal(
    resolveMacAppName("calculator", { candidates: ["Calculator Plus"] }),
    "Calculator Plus",
  );
  assert.equal(
    resolveMacAppName("email", { candidates: ["/Applications/Mail.app"] }),
    "Mail",
  );
  assert.equal(
    resolveMacAppName("Safari", { candidates: ["Safari.app"] }),
    "Safari",
  );
  assert.equal(
    resolveMacAppName("/System/Applications/Notes.app", {
      candidates: CANDIDATES,
    }),
    "Notes",
  );
});

test("resolveMacAppName fuzzy matching prefers exact then unique prefix and substring and refuses ambiguity", () => {
  assert.equal(
    resolveMacAppName("mail", { candidates: ["Mail", "Gmail", "Airmail"] }),
    "Mail",
  );
  assert.equal(
    resolveMacAppName("note", { candidates: ["Notes", "Calendar"] }),
    "Notes",
  );
  assert.equal(
    resolveMacAppName("note", { candidates: ["Notes", "Notebook"] }),
    null,
  );
  assert.equal(
    resolveMacAppName("ail", { candidates: ["Mail", "Gmail", "Airmail"] }),
    null,
  );
  assert.equal(
    resolveMacAppName("settings", {
      candidates: ["Quick Settings", "Settings Plus"],
    }),
    "Settings Plus",
  );
  assert.equal(
    resolveMacAppName("ettings", { candidates: ["System Settings", "Notes"] }),
    "System Settings",
  );
  assert.equal(
    resolveMacAppName("Google Chrome App", {
      candidates: ["Google Chrome", "Safari"],
    }),
    "Google Chrome",
  );
  assert.equal(
    resolveMacAppName("System Settings Extra", {
      candidates: ["System Settings", "Notes"],
    }),
    "System Settings",
  );
  assert.equal(normalizeAppKey("System Settings!"), "systemsettings");
});

test("resolveMacAppName rejects empty, non-string and never invents names", () => {
  for (const raw of [null, undefined, "", "   ", 42, {}]) {
    assert.equal(resolveMacAppName(raw, { candidates: CANDIDATES }), null);
  }
  assert.equal(resolveMacAppName("Mail", { candidates: [] }), null);
  assert.equal(
    resolveMacAppName("Zzz Uninstalled Program", { candidates: CANDIDATES }),
    null,
  );
  const liveNonsense = resolveMacAppName("Qzxvbnm 98765 Nonexistent App");
  assert.equal(liveNonsense, null);
  const live = resolveMacAppName("Mail");
  assert.ok(live === null || typeof live === "string");
});

test("createRunShellTool defaults and execImpl normalization", async () => {
  assert.equal(DEFAULT_RUN_SHELL_TIMEOUT_MS, 15000);
  assert.equal(DEFAULT_RUN_SHELL_MAX_OUTPUT_BYTES, 8192);
  const seen = [];
  const tool = createRunShellTool({
    execImpl: async (input) => {
      seen.push(input);
      return { exitCode: 2, stdout: "out", stderr: "err" };
    },
  });
  const result = await tool({ command: "do-something" });
  assert.deepEqual(seen, [
    { command: "do-something", timeoutMs: 15000, maxOutputBytes: 8192 },
  ]);
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 2);
  assert.equal(result.stdout, "out");
  assert.equal(result.stderr, "err");
  assert.equal(result.timedOut, false);
  assert.equal(result.truncated, false);
  assert.equal(typeof result.durationMs, "number");

  const custom = await createRunShellTool({
    timeoutMs: 4000,
    maxOutputBytes: 1024,
    execImpl: async (input) => {
      seen.push(input);
      return {
        ok: true,
        exitCode: 0,
        stdout: "ok",
        stderr: "",
        timedOut: false,
        truncated: false,
        durationMs: 7,
      };
    },
  })({ command: "x" });
  assert.deepEqual(seen[1], {
    command: "x",
    timeoutMs: 4000,
    maxOutputBytes: 1024,
  });
  assert.equal(custom.ok, true);
  assert.equal(custom.durationMs, 7);

  const missing = await tool({ command: "   " });
  assert.equal(missing.ok, false);
  assert.equal(missing.exitCode, null);
  assert.equal(missing.stderr, "shell_command_missing");
});

test("createRunShellTool runs printf in a clean environment and never throws on a non-zero exit", async () => {
  const tool = createRunShellTool();
  const hello = await tool({ command: "printf hello" });
  assert.equal(hello.ok, true);
  assert.equal(hello.exitCode, 0);
  assert.equal(hello.stdout, "hello");
  assert.equal(hello.stderr, "");
  assert.equal(hello.timedOut, false);
  assert.equal(hello.truncated, false);
  assert.ok(hello.durationMs >= 0);

  const env = await tool({
    command: `printf '%s|%s' "$PATH" "$HOME"`,
  });
  assert.equal(env.ok, true);
  assert.equal(env.stdout, `${CLEAN_SHELL_PATH}|${homedir()}`);

  const failed = await tool({ command: "printf nope >&2; exit 3" });
  assert.equal(failed.ok, false);
  assert.equal(failed.exitCode, 3);
  assert.equal(failed.stderr, "nope");
  assert.equal(failed.timedOut, false);
});

test("createRunShellTool bounds each stream and kills a command past its timeout", async () => {
  const bounded = createRunShellTool({ maxOutputBytes: 4 });
  const truncated = await bounded({ command: "printf abcdefgh" });
  assert.equal(truncated.ok, true);
  assert.equal(truncated.stdout, "abcd");
  assert.equal(truncated.truncated, true);

  const truncatedErr = await bounded({
    command: "printf 123456 >&2; exit 0",
  });
  assert.equal(truncatedErr.ok, true);
  assert.equal(truncatedErr.stderr, "1234");
  assert.equal(truncatedErr.truncated, true);

  const timed = createRunShellTool({ timeoutMs: 150 });
  const started = Date.now();
  const timeout = await timed({ command: "sleep 5" });
  assert.equal(timeout.timedOut, true);
  assert.equal(timeout.ok, false);
  assert.equal(timeout.exitCode, null);
  assert.ok(Date.now() - started < 4000);
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSupervisor(overrides = {}) {
  const events = [];
  let persists = 0;
  let ticks = 0;
  const clock = overrides.clock ?? (() => ++ticks);
  const base = {
    runner: {
      async start(goal, ctx) {
        const d = deferred();
        const handle = {
          runId: ctx.runId,
          status: () => ({
            status: "running",
            reason: null,
            steps: 0,
            lastAction: null,
            question: null,
          }),
          settled: d.promise,
          settle: d.resolve,
        };
        return handle;
      },
    },
    emit: (type, payload, meta) => events.push({ type, payload, meta }),
    clock,
    onPersist: () => {
      persists++;
    },
    stopping: () => false,
  };
  const options = { ...base, ...overrides };
  if (overrides.runner) options.runner = overrides.runner;
  const supervisor = createRunSupervisor(options);
  return {
    supervisor,
    events,
    persists: () => persists,
  };
}

test("run supervisor captures lastRun on settle and returns JSON clones", async () => {
  let handle = null;
  const { supervisor, events, persists } = makeSupervisor({
    runner: {
      async start(goal, ctx) {
        const d = deferred();
        handle = {
          auditPath: "/tmp/runs/test.jsonl",
          status: () => ({
            status: "needs_owner",
            reason: "model_ask",
            steps: 3,
            lastAction: "ask",
            question: "Status question?",
          }),
          settled: d.promise,
          settle: d.resolve,
        };
        return handle;
      },
    },
    clock: () => 1000,
  });
  assert.equal(supervisor.lastRunSnapshot(), null);
  const started = await supervisor.submitGoal({
    text: "open Mail",
    mode: "new",
  });
  assert.equal(started.status, 200);
  assert.equal(started.body.accepted, true);
  const before = supervisor.lastRunSnapshot();
  assert.equal(before, null);

  handle.settle({
    status: "needs_owner",
    reason: "model_ask",
    question: "Result question?",
    auditPath: "/tmp/runs/test.jsonl",
    summary: { steps: 3 },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  const last = supervisor.lastRunSnapshot();
  assert.deepEqual(last, {
    runId: started.body.runId,
    goal: "open Mail",
    source: "unknown",
    startedAt: 1000,
    settledAt: 1000,
    status: "needs_owner",
    reason: "model_ask",
    steps: 3,
    lastAction: "ask",
    question: "Result question?",
    answer: null,
    auditPath: "/tmp/runs/test.jsonl",
  });
  assert.equal(
    events.some((e) => e.type === "run.started"),
    true,
  );
  assert.equal(
    events.some((e) => e.type === "run.settled"),
    true,
  );
  assert.ok(persists() >= 2);
  last.goal = "mutated";
  assert.equal(supervisor.lastRunSnapshot().goal, "open Mail");
});

test("run supervisor accepts an initial lastRun record as a defensive clone", () => {
  const initial = {
    runId: "run-old",
    goal: "old goal",
    source: "desk",
    startedAt: 1,
    settledAt: 2,
    status: "done",
    reason: "goal_reached",
    steps: 4,
    lastAction: "stop",
    question: null,
    auditPath: null,
  };
  const { supervisor } = makeSupervisor({
    lastRun: initial,
    clock: () => 50,
  });
  const seeded = supervisor.lastRunSnapshot();
  assert.deepEqual(seeded, initial);
  seeded.goal = "changed";
  assert.equal(supervisor.lastRunSnapshot().goal, "old goal");
});

test("run supervisor lastRun reads status.question and result summary steps when status lacks them", async () => {
  let settleHandle = null;
  const { supervisor } = makeSupervisor({
    clock: () => 500,
    runner: {
      async start(goal, ctx) {
        const d = deferred();
        settleHandle = {
          status: () => ({
            status: "running",
            reason: null,
            question: "From status?",
          }),
          settled: d.promise,
        };
        settleHandle.resolve = d.resolve;
        return settleHandle;
      },
    },
  });
  const started = await supervisor.submitGoal({ text: "ask me", mode: "new" });
  assert.equal(started.status, 200);
  settleHandle.resolve({
    status: "needs_owner",
    reason: "model_ask",
    summary: { steps: 5 },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const last = supervisor.lastRunSnapshot();
  assert.equal(last.question, "From status?");
  assert.equal(last.steps, 5);
  assert.equal(last.lastAction, null);
  assert.equal(last.status, "needs_owner");
  assert.equal(last.startedAt, 500);
  assert.equal(last.settledAt, 500);
});

test("runGoalHandle starts one run in the active slot and refuses while busy", async () => {
  const starts = [];
  const { supervisor } = makeSupervisor({
    runner: {
      async start(goal, ctx) {
        starts.push({ goal, ctx });
        const d = deferred();
        return {
          status: () => ({ status: "running", steps: 0 }),
          settled: d.promise,
          resolve: d.resolve,
        };
      },
    },
  });
  const started = await supervisor.runGoalHandle("  voice task  ", "voice", {
    sourceChannel: "tg",
  });
  assert.equal(started.ok, true);
  assert.equal(typeof started.runId, "string");
  assert.equal(typeof started.handle.status, "function");
  assert.equal(starts.length, 1);
  assert.equal(starts[0].goal, "voice task");
  assert.equal(starts[0].ctx.source, "voice");
  assert.equal(starts[0].ctx.sourceChannel, "tg");
  assert.equal(supervisor.activeRunSnapshot().goal, "voice task");
  assert.equal(supervisor.activeRunSnapshot().source, "voice");
  assert.equal(supervisor.queueSnapshot().length, 0);

  const busy = await supervisor.runGoalHandle("second task", "voice");
  assert.deepEqual(busy, { ok: false, reason: "run_already_active" });
  assert.equal(starts.length, 1);

  await started.handle.resolve({ status: "done", reason: "goal_reached" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(supervisor.activeRunSnapshot(), null);
  const next = await supervisor.runGoalHandle("after settle");
  assert.equal(next.ok, true);
  assert.equal(supervisor.activeRunSnapshot().source, "voice");
});

test("runGoalHandle surfaces runner failures as reasons and treats a missing handle as session_start_failed", async () => {
  const failing = makeSupervisor({
    runner: {
      async start() {
        const err = new Error("live disabled");
        err.code = "live_disabled";
        throw err;
      },
    },
  });
  const refused = await failing.supervisor.runGoalHandle("do it", "voice");
  assert.deepEqual(refused, { ok: false, reason: "live_disabled" });
  assert.equal(failing.supervisor.activeRunSnapshot(), null);

  const empty = makeSupervisor({
    runner: {
      async start() {
        return null;
      },
    },
  });
  const missing = await empty.supervisor.runGoalHandle("do it", "voice");
  assert.deepEqual(missing, {
    ok: false,
    reason: "session_start_failed",
  });

  const pending = makeSupervisor({
    runner: {
      start() {
        return new Promise(() => {});
      },
    },
  });
  const firstStart = pending.supervisor.runGoalHandle("slow", "voice");
  await new Promise((resolve) => setTimeout(resolve, 0));
  const duringStart = await pending.supervisor.runGoalHandle("other", "voice");
  assert.deepEqual(duringStart, {
    ok: false,
    reason: "run_already_active",
  });
  void firstStart;
});
