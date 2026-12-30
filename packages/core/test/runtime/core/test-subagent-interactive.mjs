/**
 * Fixture: interactive subagent mode and subagent_control (actions, reload survival, shutdown safety).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const HERE = dirname(fileURLToPath(import.meta.url));
const DIST = join(HERE, "..", "..", "..", "dist");
const {
  DEFAULT_MODEL,
  DEFAULT_TOOLS,
  DEFAULT_THINKING,
} = await import(join(DIST, "extensions", "core", "subagent", "protocol.js"));
const { buildInteractivePiArgs } = await import(
  join(DIST, "extensions", "core", "subagent", "runner.js")
);
const { createSubagentManager } = await import(
  join(DIST, "extensions", "core", "subagent", "manager.js")
);
const { createSubagentTool } = await import(
  join(DIST, "extensions", "core", "subagent", "tool.js")
);
const { createSubagentControlTool } = await import(
  join(DIST, "extensions", "core", "subagent", "control.js")
);
const { default: subagentExtension } = await import(
  join(DIST, "extensions", "core", "subagent", "index.js")
);
function jsonEnvelope(result) {
  return { stdout: JSON.stringify({ result }), stderr: "", code: 0 };
}
function errorEnvelope(message, code = "herdr_error") {
  return {
    stdout: "",
    stderr: JSON.stringify({ error: { message, code } }),
    code: 1,
  };
}
function makeHerdrHarness(overrides = {}) {
  const calls = [];
  const agents = new Map();
  let nextPane = 1;
  const execHerdr = async (args, options = {}) => {
    calls.push({ args: [...args], options });
    if (overrides.exec) {
      const custom = await overrides.exec(args, options);
      if (custom !== undefined) return custom;
    }
    const key = `${args[0]} ${args[1] ?? ""}`.trim();
    switch (key) {
      case "pane split": {
        const paneId = `pane-${nextPane++}`;
        return jsonEnvelope({
          pane: { pane_id: paneId, workspace_id: "ws-1", tab_id: "tab-1" },
        });
      }
      case "pane get":
        return jsonEnvelope({
          pane: { pane_id: args[2], workspace_id: "ws-1", tab_id: "tab-1" },
        });
      case "pane current":
        return jsonEnvelope({
          pane: { pane_id: "caller-pane", workspace_id: "ws-1", tab_id: "tab-1" },
        });
      case "pane close":
        return { stdout: "", stderr: "", code: 0 };
      case "tab create": {
        const paneId = `pane-tab-${nextPane++}`;
        return jsonEnvelope({
          tab: { tab_id: "tab-2" },
          root_pane: { pane_id: paneId, workspace_id: "ws-1", tab_id: "tab-2" },
        });
      }
      case "agent list":
        return jsonEnvelope({ agents: [...agents.values()] });
      case "agent get": {
        const target = args[2];
        const agent =
          agents.get(target) ?? [...agents.values()].find((a) => a.pane_id === target);
        if (!agent) return errorEnvelope(`agent not found: ${target}`, "agent_not_found");
        return jsonEnvelope({ agent });
      }
      case "agent start": {
        const name = args[2];
        const paneIndex = args.indexOf("--pane");
        const paneId = paneIndex >= 0 ? args[paneIndex + 1] : "";
        const agent = {
          name,
          pane_id: paneId,
          agent_status: "idle",
          focused: false,
          workspace_id: "ws-1",
          tab_id: "tab-1",
        };
        agents.set(name, agent);
        return jsonEnvelope({ agent });
      }
      case "agent prompt": {
        const target = args[2];
        const agent = agents.get(target);
        if (!agent) return errorEnvelope(`agent not found: ${target}`, "agent_not_found");
        const wait = args.includes("--wait");
        agent.agent_status = wait ? "done" : "working";
        return jsonEnvelope({ agent });
      }
      case "agent wait": {
        const target = args[2];
        const agent = agents.get(target);
        if (!agent) return errorEnvelope(`agent not found: ${target}`, "agent_not_found");
        agent.agent_status = "done";
        return jsonEnvelope({ agent });
      }
      case "agent read":
        return {
          stdout: overrides.readOutput ?? "recent output line\n",
          stderr: "",
          code: 0,
        };
      case "agent send-keys":
        return { stdout: "", stderr: "", code: 0 };
      case "agent focus": {
        const target = args[2];
        const agent = agents.get(target);
        if (agent) agent.focused = true;
        return jsonEnvelope({ agent });
      }
      case "agent rename": {
        const target = args[2];
        const newName = args[3];
        const agent = agents.get(target);
        if (!agent) return errorEnvelope(`agent not found: ${target}`, "agent_not_found");
        agents.delete(target);
        agent.name = newName;
        agents.set(newName, agent);
        return jsonEnvelope({ agent });
      }
      default:
        return errorEnvelope(`unexpected herdr command: ${args.join(" ")}`);
    }
  };
  return { calls, execHerdr, agents, nextPane: () => nextPane };
}
function makeManager(overrides = {}) {
  let n = 0;
  return createSubagentManager({
    maxConcurrent: 4,
    slotWaitMs: 0,
    nextTaskId: overrides.nextTaskId ?? (() => `subagent-${++n}`),
    ...overrides,
  });
}
function herdrEnv(overrides = {}) {
  return {
    HERDR_ENV: "1",
    HERDR_PANE_ID: "caller-pane",
    HERDR_WORKSPACE_ID: "ws-1",
    BRAID_SUBAGENT_PROVIDERS_EXTENSION: "/virtual/providers/index.ts",
    PATH: "/usr/bin",
    ...overrides,
  };
}
function makeToolContext(cwd) {
  return { cwd, sessionManager: { getSessionId: () => "subagent-interactive-fixture" } };
}
function callsFor(harness, prefix) {
  const head = prefix.split(" ");
  return harness.calls.filter((call) =>
    head.every((part, index) => call.args[index] === part),
  );
}
function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "subagent-interactive-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}
describe("interactive spawn", () => {
  it("creates a right-split pane, starts lean TUI pi, submits the prompt without wait and registers the task", async () => {
    await withTempDir(async (cwd) => {
      const harness = makeHerdrHarness();
      const manager = makeManager();
      const tool = createSubagentTool({
        manager,
        env: herdrEnv(),
        execHerdr: harness.execHerdr,
        resolveProviders: () => "/virtual/providers/index.ts",
        now: () => 1000,
      });
      try {
        const result = await tool.execute(
          "spawn-1",
          { task: "inspect the module", interactive: true, cwd },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(result.isError, false);
        const payload = JSON.parse(result.content[0].text);
        assert.equal(payload.task_id, "subagent-1");
        assert.equal(payload.pane_id, "pane-1");
        assert.equal(payload.agent_name, "subagent-1");
        assert.equal(payload.layout, "right");
        assert.equal(payload.status, "interactive");
        assert.match(payload.next, /subagent_control/);
        assert.equal(result.details.status, "interactive");
        assert.equal(result.details.taskId, "subagent-1");
        assert.equal(result.details.paneId, "pane-1");
        assert.equal(result.details.agentName, "subagent-1");
        assert.equal(result.details.interactive, true);
        const split = callsFor(harness, "pane split")[0];
        assert.deepEqual(split.args, [
          "pane",
          "split",
          "caller-pane",
          "--direction",
          "right",
          "--cwd",
          cwd,
          "--env",
          "BRAID_SESSION_ROLE=worker",
          "--no-focus",
        ]);
        const start = callsFor(harness, "agent start")[0];
        assert.deepEqual(start.args.slice(0, 10), [
          "agent",
          "start",
          "subagent-1",
          "--kind",
          "pi",
          "--pane",
          "pane-1",
          "--timeout",
          "45000",
          "--",
        ]);
        const piArgs = start.args.slice(10);
        assert.deepEqual(piArgs, [
          "--no-session",
          "--no-extensions",
          "-e",
          "/virtual/providers/index.ts",
          "--no-skills",
          "--model",
          DEFAULT_MODEL,
          "--thinking",
          DEFAULT_THINKING,
          "--tools",
          DEFAULT_TOOLS,
        ]);
        assert.ok(!piArgs.includes("--mode"));
        assert.ok(!piArgs.includes("inspect the module"));
        const prompt = callsFor(harness, "agent prompt")[0];
        assert.deepEqual(prompt.args, ["agent", "prompt", "subagent-1", "inspect the module"]);
        assert.ok(!prompt.args.includes("--wait"));
        const record = manager.getInteractive("subagent-1");
        assert.ok(record, "interactive registry record exists");
        assert.equal(record.kind, "interactive");
        assert.equal(record.name, "subagent-1");
        assert.equal(record.paneId, "pane-1");
        assert.equal(record.model, DEFAULT_MODEL);
        assert.equal(record.cwd, cwd);
        assert.equal(record.createdAt, 1000);
        assert.equal(record.status, "interactive");
        assert.equal(record.lastPromptAt, 1000);
        assert.equal(record.lastKnownState, "working");
      } finally {
        manager.shutdown();
      }
    });
  });
  it("builds interactive pi args with full extensions omitted lean flags", () => {
    const args = buildInteractivePiArgs({
      model: "m",
      tools: "read,bash",
      thinking: "high",
      fullExtensions: true,
      providersExtension: "/p/index.ts",
    });
    assert.deepEqual(args, [
      "--no-session",
      "--model",
      "m",
      "--thinking",
      "high",
      "--tools",
      "read,bash",
    ]);
  });
  it("supports tab layout, focus, provider resolution and unique derived names", async () => {
    await withTempDir(async (cwd) => {
      const harness = makeHerdrHarness();
      harness.agents.set("subagent-1", {
        name: "subagent-1",
        pane_id: "other-pane",
        agent_status: "idle",
      });
      const manager = makeManager({ nextTaskId: () => "subagent-1" });
      const tool = createSubagentTool({
        manager,
        env: herdrEnv(),
        execHerdr: harness.execHerdr,
        resolveProviders: () => "/virtual/providers/index.ts",
        now: () => 42,
      });
      try {
        const result = await tool.execute(
          "spawn-tab",
          { task: "tab task", interactive: true, layout: "tab", focus: true, cwd },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(result.isError, false);
        const payload = JSON.parse(result.content[0].text);
        assert.equal(payload.pane_id, "pane-tab-1");
        assert.equal(payload.agent_name, "subagent-1-2");
        assert.equal(payload.layout, "tab");
        const tab = callsFor(harness, "tab create")[0];
        assert.deepEqual(tab.args, [
          "tab",
          "create",
          "--workspace",
          "ws-1",
          "--cwd",
          cwd,
          "--env",
          "BRAID_SESSION_ROLE=worker",
          "--focus",
        ]);
        const start = callsFor(harness, "agent start")[0];
        assert.equal(start.args[2], "subagent-1-2");
        assert.equal(start.args[start.args.indexOf("--pane") + 1], "pane-tab-1");
      } finally {
        manager.shutdown();
      }
    });
  });
  it("rejects invalid or duplicate explicit names and errors clearly without a Herdr session", async () => {
    await withTempDir(async (cwd) => {
      const harness = makeHerdrHarness();
      harness.agents.set("taken", {
        name: "taken",
        pane_id: "other-pane",
        agent_status: "idle",
      });
      const manager = makeManager();
      const tool = createSubagentTool({
        manager,
        env: herdrEnv(),
        execHerdr: harness.execHerdr,
        resolveProviders: () => "/virtual/providers/index.ts",
      });
      try {
        const invalid = await tool.execute(
          "bad-name",
          { task: "x", interactive: true, name: "Bad Name", cwd },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(invalid.isError, true);
        assert.match(invalid.content[0].text, /invalid agent name/);
        const duplicate = await tool.execute(
          "dup-name",
          { task: "x", interactive: true, name: "taken", cwd },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(duplicate.isError, true);
        assert.match(duplicate.content[0].text, /already in use/);
        assert.equal(callsFor(harness, "pane split").length, 0);
        const noHerdr = createSubagentTool({
          manager,
          env: { PATH: "/usr/bin" },
          execHerdr: harness.execHerdr,
        });
        const missing = await noHerdr.execute(
          "no-herdr",
          { task: "x", interactive: true, cwd },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(missing.isError, true);
        assert.match(missing.content[0].text, /requires a Herdr session/);
        assert.equal(callsFor(harness, "pane split").length, 0);
      } finally {
        manager.shutdown();
      }
    });
  });
  it("querying an interactive task_id returns an honest status summary with excerpt", async () => {
    await withTempDir(async (cwd) => {
      const harness = makeHerdrHarness({ readOutput: "worker finished output\n" });
      const manager = makeManager();
      const tool = createSubagentTool({
        manager,
        env: herdrEnv(),
        execHerdr: harness.execHerdr,
        resolveProviders: () => "/virtual/providers/index.ts",
      });
      try {
        const spawned = await tool.execute(
          "spawn-q",
          { task: "run", interactive: true, cwd },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(spawned.isError, false);
        const query = await tool.execute(
          "query",
          { task_id: "subagent-1" },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(query.isError, false);
        assert.equal(query.details.status, "interactive");
        assert.equal(query.details.interactive, true);
        assert.match(query.content[0].text, /interactive subagent subagent-1/);
        assert.match(query.content[0].text, /pane=pane-1/);
        assert.match(query.content[0].text, /subagent_control/);
        assert.match(query.content[0].text, /worker finished output/);
      } finally {
        manager.shutdown();
      }
    });
  });
});
describe("subagent_control", () => {
  async function spawnOne(cwd, harnessOverrides = {}, options = {}) {
    const harness = makeHerdrHarness(harnessOverrides);
    const manager = makeManager(options.managerOverrides ?? {});
    let nowValue = 1000;
    const env = herdrEnv(options.env ?? {});
    const execHerdr = options.execHerdr ?? harness.execHerdr;
    const subagent = createSubagentTool({
      manager,
      env,
      execHerdr,
      resolveProviders: () => "/virtual/providers/index.ts",
      now: () => 1000,
    });
    const control = createSubagentControlTool({
      manager,
      env,
      execHerdr,
      now: () => (nowValue += 100),
    });
    const spawned = await subagent.execute(
      "spawn",
      { task: "initial task", interactive: true, cwd },
      undefined,
      undefined,
      makeToolContext(cwd),
    );
    assert.equal(spawned.isError, false, spawned.content[0].text);
    return { harness, manager, subagent, control, env, execHerdr };
  }
  it("prompts without wait by default and appends wait/until/timeout when requested", async () => {
    await withTempDir(async (cwd) => {
      const { harness, manager, control } = await spawnOne(cwd);
      try {
        const first = await control.execute(
          "p1",
          { action: "prompt", task_id: "subagent-1", text: "keep going" },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(first.isError, false);
        assert.match(first.content[0].text, /Prompt submitted/);
        const prompts = callsFor(harness, "agent prompt");
        assert.deepEqual(prompts[prompts.length - 1].args, [
          "agent",
          "prompt",
          "subagent-1",
          "keep going",
        ]);
        assert.equal(manager.getInteractive("subagent-1").lastPromptAt, 1100);
        const waited = await control.execute(
          "p2",
          {
            action: "prompt",
            task_id: "subagent-1",
            text: "finish",
            wait: true,
            until: ["done", "idle"],
            timeout_ms: 12345,
          },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(waited.isError, false);
        assert.match(waited.content[0].text, /Prompt settled/);
        const last = callsFor(harness, "agent prompt").at(-1);
        assert.deepEqual(last.args, [
          "agent",
          "prompt",
          "subagent-1",
          "finish",
          "--wait",
          "--until",
          "done",
          "--until",
          "idle",
          "--timeout",
          "12345",
        ]);
        const invalid = await control.execute(
          "p3",
          {
            action: "prompt",
            task_id: "subagent-1",
            text: "bad",
            until: ["done"],
          },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(invalid.isError, true);
        assert.match(invalid.content[0].text, /requires wait: true/);
        const blockedHarness = makeHerdrHarness({
          exec: (args) =>
            args[0] === "agent" && args[1] === "prompt"
              ? errorEnvelope("agent is blocked", "agent_blocked")
              : undefined,
        });
        const blockedControl = createSubagentControlTool({
          manager,
          env: herdrEnv(),
          execHerdr: blockedHarness.execHerdr,
        });
        const blocked = await blockedControl.execute(
          "p4",
          { action: "prompt", task_id: "subagent-1", text: "x" },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(blocked.isError, true);
        assert.match(blocked.content[0].text, /agent is blocked/);
      } finally {
        manager.shutdown();
      }
    });
  });
  it("delegates read with source/lines/format and truncates output", async () => {
    await withTempDir(async (cwd) => {
      const longOutput = Array.from({ length: 2100 }, (_, i) => `line-${i}`).join("\n");
      const { harness, manager, control } = await spawnOne(cwd, { readOutput: longOutput });
      try {
        const read = await control.execute(
          "r1",
          {
            action: "read",
            task_id: "subagent-1",
            source: "visible",
            lines: 50,
            format: "ansi",
          },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(read.isError, false);
        assert.equal(read.details.action, "read");
        assert.equal(read.details.truncated, true);
        const call = callsFor(harness, "agent read").at(-1);
        assert.deepEqual(call.args, [
          "agent",
          "read",
          "subagent-1",
          "--source",
          "visible",
          "--lines",
          "50",
          "--format",
          "ansi",
        ]);
        assert.match(read.content[0].text, /Showing last 2000 of 2100 lines/);
        const defaults = await control.execute(
          "r2",
          { action: "read", task_id: "subagent-1" },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(defaults.isError, false);
        const defaultCall = callsFor(harness, "agent read").at(-1);
        assert.deepEqual(defaultCall.args, [
          "agent",
          "read",
          "subagent-1",
          "--source",
          "recent-unwrapped",
          "--format",
          "text",
        ]);
      } finally {
        manager.shutdown();
      }
    });
  });
  it("handles list, status, wait, keys, focus and rename", async () => {
    await withTempDir(async (cwd) => {
      const { harness, manager, control } = await spawnOne(cwd);
      try {
        harness.agents.get("subagent-1").agent_status = "working";
        const list = await control.execute(
          "l1",
          { action: "list" },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(list.isError, false);
        assert.equal(list.details.action, "list");
        assert.equal(list.details.agents.length, 1);
        assert.deepEqual(list.details.agents[0], {
          taskId: "subagent-1",
          name: "subagent-1",
          paneId: "pane-1",
          state: "working",
          model: DEFAULT_MODEL,
          cwd,
        });
        assert.equal(list.details.headless.count, 0);
        assert.match(list.content[0].text, /subagent-1 name=subagent-1 pane=pane-1 state=working/);
        harness.agents.get("subagent-1").title = "Worker Title";
        const status = await control.execute(
          "s1",
          { action: "status", task_id: "subagent-1" },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(status.isError, false);
        assert.equal(status.details.state, "working");
        assert.match(status.content[0].text, /pane=pane-1/);
        assert.match(status.content[0].text, /state=working/);
        assert.match(status.content[0].text, /title=Worker Title/);
        const wait = await control.execute(
          "w1",
          { action: "wait", task_id: "subagent-1", until: ["done"], timeout_ms: 5000 },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(wait.isError, false);
        assert.equal(wait.details.state, "done");
        const waitCall = callsFor(harness, "agent wait").at(-1);
        assert.deepEqual(waitCall.args, [
          "agent",
          "wait",
          "subagent-1",
          "--until",
          "done",
          "--timeout",
          "5000",
        ]);
        assert.match(wait.content[0].text, /subagent_control action="read"/);
        const keys = await control.execute(
          "k1",
          { action: "keys", task_id: "subagent-1", keys: ["esc", "ctrl+c"] },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(keys.isError, false);
        assert.match(keys.content[0].text, /Sent esc ctrl\+c/);
        assert.deepEqual(callsFor(harness, "agent send-keys").at(-1).args, [
          "agent",
          "send-keys",
          "subagent-1",
          "esc",
          "ctrl+c",
        ]);
        const focus = await control.execute(
          "f1",
          { action: "focus", task_id: "subagent-1" },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(focus.isError, false);
        assert.match(focus.content[0].text, /Focused/);
        assert.deepEqual(callsFor(harness, "agent focus").at(-1).args, [
          "agent",
          "focus",
          "subagent-1",
        ]);
        const rename = await control.execute(
          "rn1",
          { action: "rename", task_id: "subagent-1", text: "worker-renamed" },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(rename.isError, false);
        assert.equal(manager.getInteractive("subagent-1").name, "worker-renamed");
        assert.deepEqual(callsFor(harness, "agent rename").at(-1).args, [
          "agent",
          "rename",
          "subagent-1",
          "worker-renamed",
        ]);
        const badRename = await control.execute(
          "rn2",
          { action: "rename", task_id: "subagent-1", text: "Bad Name" },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(badRename.isError, true);
        assert.match(badRename.content[0].text, /invalid agent name/);
      } finally {
        manager.shutdown();
      }
    });
  });
  it("reports a missing pane gracefully on status", async () => {
    await withTempDir(async (cwd) => {
      const { harness, manager, control } = await spawnOne(cwd);
      try {
        harness.agents.delete("subagent-1");
        const status = await control.execute(
          "missing",
          { action: "status", task_id: "subagent-1" },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(status.isError, false);
        assert.equal(status.details.status, "closed");
        assert.equal(status.details.state, "closed");
        assert.match(status.content[0].text, /no longer available/);
        assert.equal(manager.getInteractive("subagent-1").status, "closed");
      } finally {
        manager.shutdown();
      }
    });
  });
  it("close refuses the caller pane, removes records on close, and handles an already-closed pane", async () => {
    await withTempDir(async (cwd) => {
      const { harness, manager, control, env } = await spawnOne(cwd, {}, {
        env: { HERDR_PANE_ID: "pane-1" },
      });
      try {
        const refused = await control.execute(
          "close-self",
          { action: "close", task_id: "subagent-1" },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(refused.isError, true);
        assert.match(refused.content[0].text, /refusing to close pane pane-1/);
        assert.ok(manager.getInteractive("subagent-1"));
        assert.equal(callsFor(harness, "pane close").length, 0);
        env.HERDR_PANE_ID = "caller-pane";
        const closed = await control.execute(
          "close-ok",
          { action: "close", task_id: "subagent-1" },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(closed.isError, false);
        assert.equal(closed.details.removed, true);
        assert.equal(manager.getInteractive("subagent-1"), undefined);
        assert.deepEqual(callsFor(harness, "pane close").at(-1).args, [
          "pane",
          "close",
          "pane-1",
        ]);
        manager.registerInteractive({
          taskId: "subagent-gone",
          kind: "interactive",
          name: "gone-agent",
          paneId: "gone-pane",
          model: DEFAULT_MODEL,
          cwd,
          createdAt: 1,
          status: "interactive",
        });
        const goneHarness = makeHerdrHarness({
          exec: (args) =>
            args[0] === "pane" && args[1] === "close"
              ? errorEnvelope("pane not found", "pane_not_found")
              : undefined,
        });
        const goneControl = createSubagentControlTool({
          manager,
          env: herdrEnv(),
          execHerdr: goneHarness.execHerdr,
        });
        const gone = await goneControl.execute(
          "close-gone",
          { action: "close", task_id: "subagent-gone" },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(gone.isError, false);
        assert.match(gone.content[0].text, /already closed/);
        assert.equal(manager.getInteractive("subagent-gone"), undefined);
      } finally {
        manager.shutdown();
      }
    });
  });
  it("returns specific errors for headless and unknown task ids", async () => {
    await withTempDir(async (cwd) => {
      const { manager, control } = await spawnOne(cwd, {}, {
        managerOverrides: {
          spawnWorker: () => ({
            promise: new Promise(() => {}),
            kill() {},
          }),
        },
      });
      try {
        manager.startBackground({
          taskId: "",
          task: "headless",
          cwd,
          model: DEFAULT_MODEL,
          tools: DEFAULT_TOOLS,
          thinking: "low",
          fullExtensions: false,
          timeoutMs: 5000,
        });
        const headless = await control.execute(
          "headless",
          { action: "status", task_id: "subagent-2" },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(headless.isError, true);
        assert.match(headless.content[0].text, /headless background task/);
        assert.match(headless.content[0].text, /no Herdr pane/);
        const unknown = await control.execute(
          "unknown",
          { action: "status", task_id: "nope" },
          undefined,
          undefined,
          makeToolContext(cwd),
        );
        assert.equal(unknown.isError, true);
        assert.match(unknown.content[0].text, /unknown task_id "nope"/);
      } finally {
        manager.shutdown();
      }
    });
  });
});
const EXT_FAKE_HERDR = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (process.env.FAKE_HERDR_LOG) fs.appendFileSync(process.env.FAKE_HERDR_LOG, JSON.stringify(args) + "\\n");
const cmd = args.slice(0, 2).join(" ");
function out(value) { process.stdout.write(JSON.stringify({ result: value })); }
if (cmd === "pane split") out({ pane: { pane_id: "pane-ext-1", workspace_id: "ws-1", tab_id: "tab-1" } });
else if (cmd === "agent list") out({ agents: [] });
else if (cmd === "agent start") out({ agent: { name: args[2], pane_id: "pane-ext-1", agent_status: "idle" } });
else if (cmd === "agent prompt") out({ agent: { name: args[2], pane_id: "pane-ext-1", agent_status: "working" } });
else if (cmd === "agent get") out({ agent: { name: args[2], pane_id: "pane-ext-1", agent_status: "idle" } });
else if (cmd === "agent read") process.stdout.write("FAKE_EXT_OUTPUT\\n");
else if (cmd === "agent rename") out({ agent: { name: args[3], pane_id: "pane-ext-1", agent_status: "idle" } });
else if (cmd === "agent focus") out({ agent: { name: args[2], pane_id: "pane-ext-1", agent_status: "idle" } });
else if (cmd === "pane close") out({});
else out({});
`;
function makePiHarness() {
  const handlers = new Map();
  const tools = new Map();
  const api = {
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    sendMessage() {},
    appendEntry() {},
  };
  return {
    api,
    tools,
    emit(event, payload, ctx) {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(payload, ctx);
    },
  };
}
describe("reload survival and shutdown safety", () => {
  it("keeps the interactive registry across reload and never closes visible panes on shutdown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-interactive-rel-"));
    const scriptPath = join(dir, "fake-herdr.cjs");
    const logPath = join(dir, "herdr.log");
    writeFileSync(scriptPath, EXT_FAKE_HERDR);
    chmodSync(scriptPath, 0o755);
    const saved = new Map();
    const keys = [
      "HERDR_ENV",
      "HERDR_PANE_ID",
      "HERDR_WORKSPACE_ID",
      "BRAID_HERDR_BIN",
      "FAKE_HERDR_LOG",
      "BRAID_SUBAGENT_PROVIDERS_EXTENSION",
    ];
    for (const key of keys) saved.set(key, process.env[key]);
    process.env.HERDR_ENV = "1";
    process.env.HERDR_PANE_ID = "caller-pane";
    process.env.HERDR_WORKSPACE_ID = "ws-1";
    process.env.BRAID_HERDR_BIN = scriptPath;
    process.env.FAKE_HERDR_LOG = logPath;
    process.env.BRAID_SUBAGENT_PROVIDERS_EXTENSION = "/virtual/providers/index.ts";
    const ctx = makeToolContext(dir);
    const pi1 = makePiHarness();
    const pi2 = makePiHarness();
    let latest = pi1;
    try {
      subagentExtension(pi1.api);
      pi1.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
      assert.ok(pi1.tools.has("subagent"));
      assert.ok(pi1.tools.has("subagent_control"));
      const spawn = await pi1.tools.get("subagent").execute(
        "spawn",
        { task: "reload survivor", interactive: true, cwd: dir },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(spawn.isError, false, spawn.content[0].text);
      const payload = JSON.parse(spawn.content[0].text);
      assert.equal(payload.task_id, "subagent-1");
      assert.equal(payload.pane_id, "pane-ext-1");
      pi1.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);
      subagentExtension(pi2.api);
      latest = pi2;
      pi2.emit("session_start", { type: "session_start", reason: "reload" }, ctx);
      const list = await pi2.tools.get("subagent_control").execute(
        "list-after-reload",
        { action: "list" },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(list.isError, false);
      assert.equal(list.details.agents.length, 1);
      assert.equal(list.details.agents[0].taskId, "subagent-1");
      assert.equal(list.details.agents[0].paneId, "pane-ext-1");
      const query = await pi2.tools.get("subagent").execute(
        "query-after-reload",
        { task_id: "subagent-1" },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(query.isError, false);
      assert.equal(query.details.status, "interactive");
      assert.match(query.content[0].text, /FAKE_EXT_OUTPUT/);
      pi2.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
      latest = pi2;
      const logged = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.ok(
        !logged.some((args) => args[0] === "pane" && args[1] === "close"),
        "shutdown must not close visible interactive panes",
      );
    } finally {
      pi1.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
      if (latest !== pi1) {
        pi2.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
      }
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
