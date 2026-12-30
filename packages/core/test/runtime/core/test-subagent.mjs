/**
 * Fixture: `subagent` tool - NDJSON parsing, bounded output, lean runner flags,
 * concurrency, background completion wake, timeout kill and prompt pin.
 *
 * Run: node test/runtime/core/test-subagent.mjs (built first: npm run build)
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST = join(HERE, "..", "..", "..", "dist");

const {
  createNdjsonParser,
  createEventAccumulator,
  truncateAssistantText,
  boundSummary,
  formatWakeMessage,
  DEFAULT_MODEL,
  DEFAULT_TOOLS,
  DEFAULT_THINKING,
} = await import(join(DIST, "extensions", "core", "subagent", "protocol.js"));
const { buildPiArgs, resolveProvidersExtension } = await import(
  join(DIST, "extensions", "core", "subagent", "runner.js")
);
const { createSubagentManager, parseMaxConcurrency } = await import(
  join(DIST, "extensions", "core", "subagent", "manager.js")
);
const { createSubagentTool } = await import(
  join(DIST, "extensions", "core", "subagent", "tool.js")
);
const { identitySection } = await import(
  join(DIST, "extensions", "core", "prompt-builder", "index.js")
);

class FakeStream extends EventEmitter {
  setEncoding() {}
}

class FakeChild extends EventEmitter {
  constructor(pid) {
    super();
    this.pid = pid;
    this.stdout = new FakeStream();
    this.stderr = new FakeStream();
    this.killed = [];
  }
  kill(signal) {
    this.killed.push(signal);
    return true;
  }
}

function assistantLine(text, usage = { input: 10, output: 2, cost: { total: 0.001 } }) {
  return JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      usage,
    },
  });
}

function makeSpawnHarness() {
  const calls = [];
  let nextPid = 10_000;
  const spawnImpl = (command, args, options) => {
    const child = new FakeChild(nextPid++);
    calls.push({ command, args, options, child });
    return child;
  };
  return { calls, spawnImpl };
}

async function waitFor(predicate, label = "condition") {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function makeToolContext(cwd) {
  return { cwd, sessionManager: { getSessionId: () => "subagent-fixture" } };
}

function makeManager(spawnImpl, overrides = {}) {
  return createSubagentManager({
    maxConcurrent: 4,
    slotWaitMs: 0,
    spawnImpl,
    env: { PATH: "/usr/bin" },
    platform: "linux",
    resolveProviders: () => "/virtual/pi-braid-providers/index.ts",
    resolvePi: () => "/virtual/bin/pi",
    nextTaskId: (() => {
      let n = 0;
      return () => `task-${++n}`;
    })(),
    ...overrides,
  });
}

describe("protocol: NDJSON parsing and text shaping", () => {
  it("parses split chunks, extracts last assistant text, sums usage, ignores non-message events", () => {
    const accumulator = createEventAccumulator();
    const parser = createNdjsonParser((event) => accumulator.push(event));
    const first = assistantLine("first draft", {
      input: 100,
      output: 10,
      cost: { total: 0.01 },
    });
    const second = assistantLine("final answer", {
      input: 50,
      output: 5,
      cost: { total: 0.02 },
    });
    const noise = [
      JSON.stringify({ type: "turn_start" }),
      JSON.stringify({ type: "message_update", text: "ignored" }),
      JSON.stringify({ type: "message_end", message: { role: "system", content: "sys" } }),
      "{not json",
    ].join("\n");
    const all = `${noise}\n${first}\n${second}`;
    // Split inside JSON tokens and across newlines.
    parser.push(all.slice(0, 37));
    parser.push(all.slice(37, 211));
    parser.push(all.slice(211));
    parser.flush();

    const snapshot = accumulator.snapshot();
    assert.equal(snapshot.text, "final answer");
    assert.equal(snapshot.usage.inputTokens, 150);
    assert.equal(snapshot.usage.outputTokens, 15);
    assert.ok(Math.abs(snapshot.usage.costUsd - 0.03) < 1e-9);
    assert.equal(snapshot.assistantMessages, 2);
  });

  it("truncates long assistant text inside the character budget with a marker", () => {
    const text = `HEAD-${"x".repeat(9000)}-TAIL`;
    const truncated = truncateAssistantText(text, 6000);
    assert.ok(truncated.length <= 6000, `length ${truncated.length} must stay in budget`);
    assert.ok(truncated.startsWith("HEAD-"));
    assert.ok(truncated.endsWith("-TAIL"));
    assert.match(truncated, /chars omitted/);
    assert.equal(truncateAssistantText("short", 6000), "short");
    assert.ok(boundSummary("y".repeat(5000), 2000).length <= 2000);
    const wake = formatWakeMessage({
      taskId: "task-1",
      status: "completed",
      model: DEFAULT_MODEL,
      durationMs: 1234,
      summary: "z".repeat(5000),
    });
    assert.ok(wake.startsWith(`[subagent task-1 completed] ${DEFAULT_MODEL} (1.2s):`));
    assert.ok(wake.length < 2200, "wake body stays bounded to ~2000 chars");
  });
});

describe("runner: lean invocation and child env", () => {
  it("builds default flags and omits lean flags for full_extensions", () => {
    const args = buildPiArgs({
      task: "do it",
      model: DEFAULT_MODEL,
      tools: DEFAULT_TOOLS,
      thinking: DEFAULT_THINKING,
      fullExtensions: false,
      providersExtension: "/p/index.ts",
    });
    assert.ok(args.includes("--no-session"));
    assert.ok(args.includes("--mode"));
    assert.ok(args.includes("json"));
    assert.ok(args.includes("--no-extensions"));
    assert.ok(args.includes("-e"));
    assert.deepEqual(args.slice(-9), [
      "-e",
      "/p/index.ts",
      "--model",
      DEFAULT_MODEL,
      "--thinking",
      DEFAULT_THINKING,
      "--tools",
      DEFAULT_TOOLS,
      "do it",
    ]);
    const full = buildPiArgs({
      task: "do it",
      model: DEFAULT_MODEL,
      tools: DEFAULT_TOOLS,
      thinking: "high",
      fullExtensions: true,
      providersExtension: "/p/index.ts",
    });
    assert.ok(!full.includes("--no-extensions"));
    assert.ok(!full.includes("--no-skills"));
    assert.ok(!full.includes("-e"));
  });

  it("resolveProvidersExtension honors the env override", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const resolved = resolveProvidersExtension(
      { BRAID_SUBAGENT_PROVIDERS_EXTENSION: join(here, "test-subagent.mjs"), PATH: "" },
      "/nonexistent-home",
    );
    assert.equal(resolved, join(here, "test-subagent.mjs"));
  });

  it("always sets BRAID_SESSION_ROLE=worker, applies defaults and returns parsed text/usage", async () => {
    const { calls, spawnImpl } = makeSpawnHarness();
    const manager = makeManager(spawnImpl, { maxConcurrent: 2 });
    const tool = createSubagentTool({ manager, env: {} });
    const cwd = mkdtempSync(join(tmpdir(), "subagent-tool-"));
    try {
      const promise = tool.execute("call-1", { task: "say hi" }, undefined, undefined, makeToolContext(cwd));
      await waitFor(() => calls.length === 1, "spawn");
      const call = calls[0];
      assert.equal(call.command, "/virtual/bin/pi");
      assert.ok(call.args.includes("--no-session"));
      assert.ok(call.args.includes("--mode"));
      assert.ok(call.args.includes("--no-extensions"));
      assert.deepEqual(
        call.args.slice(call.args.indexOf("--model"), call.args.indexOf("--model") + 2),
        ["--model", DEFAULT_MODEL],
      );
      assert.deepEqual(
        call.args.slice(call.args.indexOf("--thinking"), call.args.indexOf("--thinking") + 2),
        ["--thinking", DEFAULT_THINKING],
      );
      assert.deepEqual(
        call.args.slice(call.args.indexOf("--tools"), call.args.indexOf("--tools") + 2),
        ["--tools", DEFAULT_TOOLS],
      );
      assert.equal(call.args[call.args.length - 1], "say hi");
      assert.equal(call.options.cwd, cwd);
      assert.equal(call.options.env.BRAID_SESSION_ROLE, "worker");
      assert.equal(call.options.shell, false);
      assert.equal(call.options.detached, true);

      call.child.stdout.emit("data", `${assistantLine("PONG", {
        input: 123,
        output: 4,
        cost: { total: 0.0005 },
      })}\n`);
      call.child.emit("close", 0);
      const result = await promise;
      assert.equal(result.content[0].text, "PONG");
      assert.equal(result.details.status, "completed");
      assert.equal(result.details.taskId, "task-1");
      assert.equal(result.details.model, DEFAULT_MODEL);
      assert.equal(result.details.exitCode, 0);
      assert.equal(result.details.inputTokens, 123);
      assert.equal(result.details.outputTokens, 4);
      assert.ok(Math.abs(result.details.costUsd - 0.0005) < 1e-9);
      assert.equal(result.details.leanProvidersExtension, true);
      assert.equal(result.isError, false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      manager.shutdown();
    }
  });

  it("notes lean providers fallback and includes stderr tail on failure with no assistant text", async () => {
    const { calls, spawnImpl } = makeSpawnHarness();
    const manager = makeManager(spawnImpl, { resolveProviders: () => null });
    const tool = createSubagentTool({ manager, env: {} });
    const cwd = mkdtempSync(join(tmpdir(), "subagent-fail-"));
    try {
      const promise = tool.execute("call-f", { task: "fail" }, undefined, undefined, makeToolContext(cwd));
      await waitFor(() => calls.length === 1, "spawn");
      assert.equal(calls[0].options.env.BRAID_SESSION_ROLE, "worker");
      assert.ok(!calls[0].args.includes("--no-extensions"));
      calls[0].child.stderr.emit("data", "boom: provider unavailable");
      calls[0].child.emit("close", 1);
      const result = await promise;
      assert.equal(result.details.status, "error");
      assert.equal(result.details.leanProvidersExtension, false);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /boom: provider unavailable/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      manager.shutdown();
    }
  });
});

describe("concurrency and background completion", () => {
  it("caps active children at maxConcurrent and reports busy for an extra foreground call", async () => {
    const { calls, spawnImpl } = makeSpawnHarness();
    const manager = makeManager(spawnImpl, { maxConcurrent: 2, slotWaitMs: 0 });
    const one = manager.runForeground({ task: "one", cwd: "/tmp", model: DEFAULT_MODEL, tools: DEFAULT_TOOLS, thinking: "low", fullExtensions: false, timeoutMs: 5000, taskId: "" });
    const two = manager.runForeground({ task: "two", cwd: "/tmp", model: DEFAULT_MODEL, tools: DEFAULT_TOOLS, thinking: "low", fullExtensions: false, timeoutMs: 5000, taskId: "" });
    await waitFor(() => calls.length === 2, "two spawns");
    const third = await manager.runForeground({ task: "three", cwd: "/tmp", model: DEFAULT_MODEL, tools: DEFAULT_TOOLS, thinking: "low", fullExtensions: false, timeoutMs: 5000, taskId: "" });
    assert.equal(third.kind, "busy");
    assert.equal(third.active, 2);
    assert.equal(calls.length, 2, "a third child must not spawn past the cap");

    calls[0].child.stdout.emit("data", `${assistantLine("one done")}\n`);
    calls[0].child.emit("close", 0);
    calls[1].child.stdout.emit("data", `${assistantLine("two done")}\n`);
    calls[1].child.emit("close", 0);
    await Promise.all([one, two]);
    assert.equal(calls.length, 2);
    manager.shutdown();
  });

  it("queues background work under the cap and notifies once with bounded wake text", async () => {
    const { calls, spawnImpl } = makeSpawnHarness();
    const wakes = [];
    let next = 0;
    const manager = makeManager(spawnImpl, {
      maxConcurrent: 2,
      notifier: (text, result) => wakes.push({ text, result }),
      nextTaskId: () => `bg-${++next}`,
    });
    const tool = createSubagentTool({ manager, env: {} });
    const cwd = mkdtempSync(join(tmpdir(), "subagent-bg-"));
    try {
      const first = await tool.execute("b1", { task: "bg one", background: true }, undefined, undefined, makeToolContext(cwd));
      const second = await tool.execute("b2", { task: "bg two", background: true }, undefined, undefined, makeToolContext(cwd));
      const third = await tool.execute("b3", { task: "bg three", background: true }, undefined, undefined, makeToolContext(cwd));
      assert.deepEqual(JSON.parse(first.content[0].text), { taskId: "bg-1", status: "running" });
      assert.deepEqual(JSON.parse(second.content[0].text), { taskId: "bg-2", status: "running" });
      assert.deepEqual(JSON.parse(third.content[0].text), { taskId: "bg-3", status: "running" });
      await waitFor(() => calls.length === 2, "two background spawns");
      assert.equal(calls.length, 2, "third background task waits for a slot");
      assert.equal(memoryActive(calls), 2);

      const longText = "A".repeat(6000);
      calls[0].child.stdout.emit("data", `${assistantLine(longText)}\n`);
      calls[0].child.emit("close", 0);
      await waitFor(() => calls.length === 3, "queued background starts");
      assert.equal(wakes.length, 1);
      assert.match(wakes[0].text, /^\[subagent bg-1 completed\]/);
      assert.ok(wakes[0].text.length < 2200);

      const query = await tool.execute("q1", { task_id: "bg-1", wait_ms: 10 }, undefined, undefined, makeToolContext(cwd));
      assert.equal(query.details.status, "completed");
      assert.ok(query.content[0].text.length <= 6000);
      assert.equal(wakes.length, 1, "querying a completed task must not notify again");

      calls[1].child.stdout.emit("data", `${assistantLine("second")}\n`);
      calls[1].child.emit("close", 0);
      calls[2].child.stdout.emit("data", `${assistantLine("third")}\n`);
      calls[2].child.emit("close", 0);
      await waitFor(() => wakes.length === 3, "all background wakes");
      assert.equal(wakes.length, 3);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      manager.shutdown();
    }
  });

  it("kills the process group on timeout and resolves timeout status", async () => {
    const { calls, spawnImpl } = makeSpawnHarness();
    const manager = makeManager(spawnImpl, { resolvePi: () => "/virtual/bin/pi" });
    const originalKill = process.kill;
    const killCalls = [];
    process.kill = (pid, signal) => {
      killCalls.push({ pid, signal });
      return true;
    };
    try {
      const pending = manager.runForeground({
        task: "slow",
        cwd: "/tmp",
        model: DEFAULT_MODEL,
        tools: DEFAULT_TOOLS,
        thinking: "low",
        fullExtensions: false,
        timeoutMs: 25,
        taskId: "",
      });
      await waitFor(() => calls.length === 1, "spawn for timeout");
      const child = calls[0].child;
      await waitFor(() => child.killed.length > 0, "child kill on timeout");
      assert.ok(
        killCalls.some((call) => call.pid === -child.pid && call.signal === "SIGKILL"),
        "timeout must kill the detached process group",
      );
      child.emit("close", null);
      const outcome = await pending;
      assert.equal(outcome.kind, "done");
      assert.equal(outcome.record.result.status, "timeout");
      assert.equal(outcome.record.result.exitCode, null);
    } finally {
      process.kill = originalKill;
      manager.shutdown();
    }
  });
});

function memoryActive(calls) {
  return calls.filter((call) => call.child.killed.length === 0).length;
}

describe("validation", () => {
  it("returns a clear recoverable error when neither task nor task_id is given", async () => {
    const { spawnImpl } = makeSpawnHarness();
    const manager = makeManager(spawnImpl);
    const tool = createSubagentTool({ manager, env: {} });
    const result = await tool.execute("v1", {}, undefined, undefined, makeToolContext(tmpdir()));
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /provide task .* or task_id/);
    assert.equal(result.details.status, "error");

    const unknown = await tool.execute("v2", { task_id: "nope" }, undefined, undefined, makeToolContext(tmpdir()));
    assert.equal(unknown.isError, true);
    assert.match(unknown.content[0].text, /unknown task_id "nope"/);

    const badCwd = await tool.execute("v3", { task: "x", cwd: "/no/such/path/for/subagent" }, undefined, undefined, makeToolContext(tmpdir()));
    assert.equal(badCwd.isError, true);
    assert.match(badCwd.content[0].text, /does not exist or is not a directory/);
    manager.shutdown();
  });

  it("clamps BRAID_SUBAGENT_MAX_CONCURRENCY to 1..16", () => {
    assert.equal(parseMaxConcurrency(undefined), 4);
    assert.equal(parseMaxConcurrency("0"), 1);
    assert.equal(parseMaxConcurrency("99"), 16);
    assert.equal(parseMaxConcurrency("3"), 3);
  });
});

describe("prompt pin: delegation block survives in the identity seat", () => {
  it("renders DELEGATION text with numeric tripwire, born-visible rule and background mode", () => {
    const rendered = identitySection().render();
    assert.equal(identitySection().name, "identity");
    assert.ok(rendered.includes("more than 5 tool calls or touch more than 2 files"), "delegation block states the numeric tripwire");
    assert.ok(rendered.includes("subagent"), "delegation block names the subagent tool");
    assert.ok(rendered.includes("born-visible"), "delegation block states subagent is born-visible");
    assert.ok(rendered.includes("NEVER call `tool_search`"), "delegation block forbids searching for subagent");
    assert.ok(rendered.includes("background: true"), "delegation block names background mode");
    assert.ok(rendered.includes("Verify subagent claims") || rendered.includes("verify their claims"), "delegation block requires verification");
    assert.ok(rendered.includes("BRAID_SESSION_ROLE=worker"), "delegation block states role is automatic");
  });
});
