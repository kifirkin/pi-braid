/**
 * Test: the dispatch guard - a `herdr_agent prompt` runs without waiting, and
 * a fire-and-forget dispatch that lands staged in the input editor is fired
 * once and reported.
 *
 * The guard is an example extension, so the fixture drives it the way pi does:
 * build a stand-in `pi`, load the extension's factory into it, then call the
 * captured handlers the way pi's loop does. In pi's loop the `tool_call`
 * handler and the tool share the argument object (validate, then the hook,
 * then execute with the same args), so what the fixture reads after the hook
 * is what the tool would execute. The `tool_result` handler's returned
 * `content` replaces the result content, so the fixture copies it the same way.
 *
 * Cases:
 * 1. A prompt with `wait` absent, or `true`, executes with `wait: false`.
 * 2. Another action of the same tool, and another tool entirely, arrive
 *    byte-identical.
 * 3. `wait: "settle"` passes through: the escape hatch.
 * 4. One line per session, and a counter that counts every rewrite; a call
 *    that already passes `wait: false` leaves no line and no record.
 * 5. Control: with no guard registered, the same call reaches the tool with no
 *    `wait` at all. That is the red run case 1 is quoted against.
 * 6. Auto-Enter verification on `tool_result`: an idle target with no fresh
 *    session write after two probes receives exactly one agent-level Enter;
 *    `working`, fresh session writes, `done`, `blocked` and `unknown` never
 *    receive one; a failing probe is caught and bounded.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..", "..", "..");
const ENTRY = join(ROOT, "examples", "dispatch-guard", "index.ts");
const NOTICE = "dispatch guard: wait forced to false on prompt";

const { default: dispatchGuard, createDispatchGuard } = await import(pathToFileURL(ENTRY).href);

/** A copy of a JSON argument object, so an assertion compares against what was passed. */
const snapshot = (input) => JSON.parse(JSON.stringify(input));

/**
 * A pi stand-in. `handlers` is what the extension registered, per event;
 * `entries` and `notices` are what it wrote; every call shares one `ctx`, so a
 * stand-in is one session.
 */
function standIn({ guard = true, deps } = {}) {
  const handlers = new Map();
  const entries = [];
  const notices = [];

  const pi = {
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    appendEntry(customType, data) {
      entries.push({ customType, data });
    },
  };
  if (guard) {
    if (deps) createDispatchGuard(deps)(pi);
    else dispatchGuard(pi);
  }

  const ctx = {
    sessionManager: {},
    ui: { notify: (text, level) => notices.push({ text, level }) },
  };

  /**
   * One tool call as the loop runs it: the handler receives the object the tool
   * is executed with, so the returned object is what the tool would see.
   */
  async function call(toolName, input, { toolCallId = "call" } = {}) {
    for (const hook of handlers.get("tool_call") ?? []) {
      await hook({ type: "tool_call", toolCallId, toolName, input }, ctx);
    }
    return input;
  }

  /**
   * One tool result as the loop delivers it: every `tool_result` handler sees
   * the current content, and a handler's returned `content` replaces it.
   */
  async function result(
    toolName,
    input,
    content = [{ type: "text", text: "Prompt submitted" }],
    { isError = false, toolCallId = "call" } = {},
  ) {
    let current = content;
    let changed = false;
    for (const hook of handlers.get("tool_result") ?? []) {
      const out = await hook(
        { type: "tool_result", toolCallId, toolName, input, content: current, isError },
        ctx,
      );
      if (out && out.content !== undefined) {
        current = out.content;
        changed = true;
      }
    }
    return { content: current, changed };
  }

  /** Concatenated text blocks of a tool result content array. */
  function textOf(content) {
    return content
      .filter((block) => block?.type === "text")
      .map((block) => block.text)
      .join("\n");
  }

  return { handlers, entries, notices, call, result, textOf };
}

/**
 * Scripted herdr stand-in. `states` feeds successive `herdr agent get`
 * answers (the last entry repeats), `fresh` feeds `hasFreshSessionWrite`, and
 * `sendKeys` feeds the `agent send-keys` replies. No real herdr call and no
 * real sleep runs.
 */
function fakeHerdr({
  states = ["idle"],
  fresh = [false],
  sendKeys = [{ code: 0, stdout: "", stderr: "" }],
  getFail,
} = {}) {
  const calls = [];
  const sleeps = [];
  let stateIndex = 0;
  let freshIndex = 0;
  let sendIndex = 0;
  let clock = 1000;

  const exec = async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd !== "herdr") throw new Error(`unexpected command: ${cmd}`);
    if (args[0] === "agent" && args[1] === "get") {
      if (getFail) {
        if (getFail instanceof Error) throw getFail;
        return getFail;
      }
      const state = states[Math.min(stateIndex++, states.length - 1)];
      return {
        code: 0,
        stdout: JSON.stringify({
          id: "cli:agent:get",
          result: {
            agent: {
              agent_status: state,
              agent_session: { kind: "path", value: "/tmp/herdr-test-session.jsonl" },
            },
            type: "agent_info",
          },
        }),
        stderr: "",
      };
    }
    if (args[0] === "agent" && args[1] === "send-keys") {
      const reply = sendKeys[Math.min(sendIndex++, sendKeys.length - 1)];
      if (reply instanceof Error) throw reply;
      return reply;
    }
    throw new Error(`unexpected herdr argv: ${args.join(" ")}`);
  };

  const deps = {
    now: () => {
      clock += 10;
      return clock;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    exec,
    hasFreshSessionWrite: () => {
      const value = fresh[Math.min(freshIndex++, fresh.length - 1)];
      if (value instanceof Error) throw value;
      return value === true;
    },
  };

  const callsTo = (verb) =>
    calls.filter((c) => c.cmd === "herdr" && c.args[0] === "agent" && c.args[1] === verb);
  return { deps, calls, sleeps, callsTo };
}

/** Run one fire-and-forget prompt through tool_call then tool_result. */
async function dispatchPrompt({
  deps,
  target = "worker-a",
  input = {},
  toolCallId = "dispatch-1",
} = {}) {
  const session = standIn({ deps });
  const executed = await session.call(
    "herdr_agent",
    { action: "prompt", target, prompt: "read the brief", ...input },
    { toolCallId },
  );
  const out = await session.result("herdr_agent", executed, undefined, { toolCallId });
  return { session, executed, ...out };
}

describe("the rewrite happens", () => {
  it("a prompt with no `wait` executes without waiting", async () => {
    const session = standIn();
    const executed = await session.call("herdr_agent", {
      action: "prompt",
      target: "reviewer",
      prompt: "read the brief",
    });
    assert.equal(executed.wait, false);
  });

  it("a prompt with `wait: true` executes without waiting", async () => {
    const session = standIn();
    const executed = await session.call("herdr_agent", {
      action: "prompt",
      target: "reviewer",
      prompt: "read the brief",
      wait: true,
    });
    assert.equal(executed.wait, false);
  });
});

describe("nothing else moves", () => {
  it("another action of the same tool arrives byte-identical", async () => {
    for (const input of [
      { action: "get", target: "reviewer" },
      { action: "read", target: "reviewer", lines: 40, format: "text" },
      { action: "list" },
    ]) {
      const before = snapshot(input);
      const session = standIn();
      assert.deepEqual(await session.call("herdr_agent", input), before);
    }
  });

  it("another tool arrives byte-identical", async () => {
    for (const [toolName, input] of [
      ["herdr_pane", { action: "read", pane: "pane-1", lines: 40 }],
      ["bash", { command: "npm test", timeout: 600000 }],
      ["read", { path: "examples/README.md", offset: 1, limit: 20 }],
    ]) {
      const before = snapshot(input);
      const session = standIn();
      assert.deepEqual(await session.call(toolName, input), before);
    }
  });
});

describe("the escape hatch", () => {
  it("`wait: settle` passes through untouched", async () => {
    const session = standIn();
    const executed = await session.call("herdr_agent", {
      action: "prompt",
      target: "reviewer",
      prompt: "read the brief",
      wait: "settle",
    });
    assert.equal(executed.wait, "settle");
    assert.deepEqual(session.notices, []);
    assert.deepEqual(session.entries, []);
  });
});

describe("the visibility", () => {
  it("one line per session, and the counter counts every rewrite", async () => {
    const session = standIn();
    await session.call("herdr_agent", { action: "prompt", target: "first", prompt: "one" });
    await session.call("herdr_agent", { action: "prompt", target: "second", prompt: "two" });

    assert.deepEqual(
      session.notices.map((notice) => notice.text),
      [NOTICE],
    );
    assert.deepEqual(
      session.entries.map((entry) => entry.customType),
      ["dispatch-guard", "dispatch-guard"],
    );
    assert.deepEqual(
      session.entries.map((entry) => entry.data.rewrites),
      [1, 2],
    );
    assert.equal(session.entries.filter((entry) => entry.data.notice === NOTICE).length, 1);
  });

  it("a new session starts its own line and its own count", async () => {
    const first = standIn();
    await first.call("herdr_agent", { action: "prompt", target: "a", prompt: "one" });
    const second = standIn();
    await second.call("herdr_agent", { action: "prompt", target: "b", prompt: "two" });

    assert.equal(second.notices.length, 1);
    assert.deepEqual(
      second.entries.map((entry) => entry.data.rewrites),
      [1],
    );
  });

  it("a call that already passes `wait: false` leaves no line and no record", async () => {
    const session = standIn();
    await session.call("herdr_agent", {
      action: "prompt",
      target: "reviewer",
      prompt: "read the brief",
      wait: false,
    });
    assert.deepEqual(session.notices, []);
    assert.deepEqual(session.entries, []);
  });
});

describe("the honest control", () => {
  it("with no guard registered the tool receives no `wait` at all", async () => {
    const control = standIn({ guard: false });
    assert.equal(control.handlers.size, 0);

    const executed = await control.call("herdr_agent", {
      action: "prompt",
      target: "reviewer",
      prompt: "read the brief",
    });

    assert.equal(executed.wait, undefined);
    assert.equal("wait" in executed, false);
    assert.deepEqual(control.notices, []);
    assert.deepEqual(control.entries, []);
  });
});

describe("auto-enter on a staged prompt", () => {
  it("idle on the first two probes, working after Enter: one Enter and the turn runs", async () => {
    const herdr = fakeHerdr({ states: ["idle", "idle", "working"], fresh: [false] });
    const run = await dispatchPrompt({ deps: herdr.deps });

    const sendKeys = herdr.callsTo("send-keys");
    assert.equal(sendKeys.length, 1);
    assert.equal(sendKeys[0].cmd, "herdr");
    assert.deepEqual(sendKeys[0].args, ["agent", "send-keys", "worker-a", "enter"]);
    // no re-prompt: only the probes and the one Enter execute, in that order
    assert.equal(herdr.callsTo("prompt").length, 0);
    assert.deepEqual(
      herdr.calls.map((c) => c.args[1]),
      ["get", "get", "send-keys", "get"],
    );
    assert.deepEqual(herdr.sleeps, [4000, 5000, 5000]);

    const text = run.session.textOf(run.content);
    assert.match(text, /sent one Enter and turn is now running for worker-a/);
    assert.match(text, /Prompt submitted/);

    const autoEntries = run.session.entries.filter((entry) => entry.data?.autoEnter);
    assert.equal(autoEntries.length, 1);
    assert.deepEqual(autoEntries[0].data.autoEnter, {
      target: "worker-a",
      fired: true,
      confirmed: true,
    });
    assert.equal(
      run.session.notices.filter((notice) => notice.level === "warning").length,
      0,
    );
  });

  it("a target already working on the first probe gets no Enter", async () => {
    const herdr = fakeHerdr({ states: ["working"], fresh: [false] });
    const run = await dispatchPrompt({ deps: herdr.deps });

    assert.equal(herdr.callsTo("send-keys").length, 0);
    assert.equal(herdr.calls.length, 1);
    assert.deepEqual(herdr.sleeps, [4000]);

    const text = run.session.textOf(run.content);
    assert.match(text, /turn confirmed running for worker-a/);
    assert.match(text, /state=working/);
    assert.equal(run.session.entries.filter((entry) => entry.data?.autoEnter).length, 0);
  });

  it("a fresh session write confirms the turn without an Enter", async () => {
    const herdr = fakeHerdr({ states: ["idle"], fresh: [true] });
    const run = await dispatchPrompt({ deps: herdr.deps });

    assert.equal(herdr.callsTo("send-keys").length, 0);
    const text = run.session.textOf(run.content);
    assert.match(text, /turn confirmed running for worker-a/);
    assert.match(text, /fresh session write/);
  });

  it("done, blocked and unknown never receive an Enter; the warning names the state", async () => {
    for (const state of ["done", "blocked", "unknown"]) {
      const herdr = fakeHerdr({ states: [state], fresh: [false] });
      const run = await dispatchPrompt({ deps: herdr.deps });

      assert.equal(herdr.callsTo("send-keys").length, 0, `${state}: no Enter`);
      assert.equal(herdr.calls.length, 3, `${state}: three bounded probes`);
      assert.deepEqual(herdr.sleeps, [4000, 5000, 5000]);

      const text = run.session.textOf(run.content);
      assert.match(text, /WARNING/);
      assert.ok(text.includes(`state=${state}`), `${state}: warning names the state`);
      assert.equal(run.session.entries.filter((entry) => entry.data?.autoEnter).length, 0);
    }
  });

  it("still idle after the one Enter: one Enter total, warning, warning notify, unconfirmed entry", async () => {
    const herdr = fakeHerdr({ states: ["idle"], fresh: [false] });
    const run = await dispatchPrompt({ deps: herdr.deps });

    assert.equal(herdr.callsTo("send-keys").length, 1);
    assert.equal(herdr.callsTo("get").length, 3);
    assert.deepEqual(herdr.sleeps, [4000, 5000, 5000]);

    const text = run.session.textOf(run.content);
    assert.match(text, /WARNING prompt still unfired for worker-a after one Enter/);
    assert.match(text, /do NOT re-prompt/);
    assert.match(text, /state=idle/);

    const warnings = run.session.notices.filter((notice) => notice.level === "warning");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0].text, /prompt still unfired/);

    const autoEntries = run.session.entries.filter((entry) => entry.data?.autoEnter);
    assert.equal(autoEntries.length, 1);
    assert.deepEqual(autoEntries[0].data.autoEnter, {
      target: "worker-a",
      fired: true,
      confirmed: false,
    });
  });

  it("a failing send-keys command still caps at one attempt and warns", async () => {
    const herdr = fakeHerdr({
      states: ["idle"],
      fresh: [false],
      sendKeys: [{ code: 1, stdout: "", stderr: "agent not found" }],
    });
    const run = await dispatchPrompt({ deps: herdr.deps });

    assert.equal(herdr.callsTo("send-keys").length, 1);
    const text = run.session.textOf(run.content);
    assert.match(text, /WARNING prompt still unfired/);
    assert.match(text, /do NOT re-prompt/);
    assert.match(text, /send-keys exit 1/);
  });
});

describe("the tool_result hook leaves everything else alone", () => {
  it("`wait: settle` returns passthrough and makes no exec calls", async () => {
    const herdr = fakeHerdr();
    const session = standIn({ deps: herdr.deps });
    const executed = await session.call(
      "herdr_agent",
      { action: "prompt", target: "worker-a", prompt: "block on this", wait: "settle" },
      { toolCallId: "settle-1" },
    );
    const out = await session.result("herdr_agent", executed, undefined, { toolCallId: "settle-1" });

    assert.equal(out.changed, false);
    assert.equal(herdr.calls.length, 0);
    assert.deepEqual(session.entries, []);
  });

  it("non-prompt actions, other tools and error results pass through with no exec calls", async () => {
    const cases = [
      ["herdr_agent", { action: "send_keys", target: "worker-a", keys: ["enter"] }, false],
      ["herdr_agent", { action: "get", target: "worker-a" }, false],
      ["herdr_agent", { action: "read", target: "worker-a", lines: 20 }, false],
      ["bash", { command: "npm test" }, false],
      ["herdr_agent", { action: "prompt", target: "worker-a", prompt: "go", wait: false }, true],
    ];
    for (const [toolName, input, isError] of cases) {
      const herdr = fakeHerdr();
      const session = standIn({ deps: herdr.deps });
      const label = `${toolName} ${input.action ?? "call"}`;
      const toolCallId = `passthrough-${toolName}-${input.action ?? "call"}`;
      const executed = await session.call(toolName, input, { toolCallId });
      const out = await session.result(toolName, executed, undefined, { toolCallId, isError });

      assert.equal(out.changed, false, `${label}: unchanged`);
      assert.equal(herdr.calls.length, 0, `${label}: no exec`);
    }
  });

  it("a prompt with no target passes through with no exec calls", async () => {
    const herdr = fakeHerdr();
    const session = standIn({ deps: herdr.deps });
    const executed = await session.call(
      "herdr_agent",
      { action: "prompt", prompt: "go", wait: false },
      { toolCallId: "no-target" },
    );
    const out = await session.result("herdr_agent", executed, undefined, { toolCallId: "no-target" });

    assert.equal(out.changed, false);
    assert.equal(herdr.calls.length, 0);
  });

  it("an exec that throws on probe is caught: bounded probes, no Enter, diagnostic note", async () => {
    const herdr = fakeHerdr({ getFail: new Error("herdr exploded") });
    const run = await dispatchPrompt({ deps: herdr.deps });

    assert.equal(herdr.callsTo("get").length, 3);
    assert.equal(herdr.callsTo("send-keys").length, 0);
    assert.deepEqual(herdr.sleeps, [4000, 5000, 5000]);

    const text = run.session.textOf(run.content);
    assert.match(text, /probe failed for worker-a/);
    assert.match(text, /herdr exploded/);
    assert.equal(run.session.entries.filter((entry) => entry.data?.autoEnter).length, 0);
  });

  it("a non-zero probe exit is caught the same way", async () => {
    const herdr = fakeHerdr({
      getFail: {
        code: 1,
        stdout: '{"error":{"code":"agent_not_found","message":"agent target worker-a not found"}}',
        stderr: "",
      },
    });
    const run = await dispatchPrompt({ deps: herdr.deps });

    assert.equal(herdr.callsTo("get").length, 3);
    assert.equal(herdr.callsTo("send-keys").length, 0);
    const text = run.session.textOf(run.content);
    assert.match(text, /probe failed for worker-a/);
    assert.match(text, /agent get exit 1/);
  });
});
