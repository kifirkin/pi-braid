/**
 * Test: the dispatch guard - a `herdr_agent prompt` runs without waiting, and
 * a fire-and-forget dispatch is verified by probes that NEVER send keys.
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
 *    that already passes `wait: false` leaves no rewrite line and no record.
 * 5. Control: with no guard registered, neither `wait` rewriting nor probe
 *    verification happens. That is the red run proving the probe device is
 *    load-bearing for NEVER-AGAIN row 10.
 * 6. Probe verification on `tool_result` never sends keys in any state:
 *    `working`, fresh session writes, `done`, `blocked`, `unknown`, throwing
 *    probes, non-zero probe exits and still-`idle` staged prompts all send zero
 *    `send-keys` commands and write zero `autoEnter` entries. A still-`idle`
 *    prompt with no fresh write gets a `WARNING ... no keys sent` line naming
 *    the pane-level `herdr_pane` Enter recovery, one `unfired` entry and one
 *    `warning` notify. Source text carries no key-sending code path.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

  async function call(toolName, input, { toolCallId = "call" } = {}) {
    for (const hook of handlers.get("tool_call") ?? []) {
      await hook({ type: "tool_call", toolCallId, toolName, input }, ctx);
    }
    return input;
  }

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
 * answers (the last entry repeats), and `fresh` feeds `hasFreshSessionWrite`.
 * `send-keys` is answered with success so a key-injecting regression is caught
 * by the call-count and entry assertions rather than an early throw.
 */
function fakeHerdr({ states = ["idle"], fresh = [false], getFail } = {}) {
  const calls = [];
  const sleeps = [];
  let stateIndex = 0;
  let freshIndex = 0;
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
      return { code: 0, stdout: "{}", stderr: "" };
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

/** Assert the invariant that separates this guard from the removed auto-Enter device. */
function assertNoKeysSent(herdr, session) {
  assert.equal(herdr.callsTo("send-keys").length, 0, "guard must never call herdr agent send-keys");
  for (const call of herdr.calls) {
    assert.ok(!call.args.some((a) => /send-?keys/i.test(a)), `unexpected key argv: ${call.args}`);
  }
  assert.equal(
    session.entries.filter((entry) => entry.data?.autoEnter).length,
    0,
    "guard must never write an autoEnter entry",
  );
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
  it("`wait: settle` passes through untouched on tool_call and tool_result", async () => {
    const herdr = fakeHerdr();
    const session = standIn({ deps: herdr.deps });
    const executed = await session.call(
      "herdr_agent",
      { action: "prompt", target: "worker-a", prompt: "block on this", wait: "settle" },
      { toolCallId: "settle-1" },
    );
    assert.equal(executed.wait, "settle");

    const out = await session.result("herdr_agent", executed, undefined, { toolCallId: "settle-1" });
    assert.equal(out.changed, false);
    assert.equal(herdr.calls.length, 0);
    assert.deepEqual(session.entries, []);
    assert.deepEqual(session.notices, []);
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

  it("a call that already passes `wait: false` leaves no rewrite line, but is still probed", async () => {
    const herdr = fakeHerdr({ states: ["working"] });
    const run = await dispatchPrompt({ deps: herdr.deps, input: { wait: false } });

    assert.equal(herdr.callsTo("get").length, 1);
    assertNoKeysSent(herdr, run.session);
    assert.deepEqual(run.session.entries, []);
    assert.deepEqual(
      run.session.notices.map((n) => n.level),
      [],
    );
    assert.match(run.session.textOf(run.content), /turn confirmed running for worker-a/);
  });
});

describe("the honest control", () => {
  it("with no guard registered the tool receives no `wait` and no probe verdict", async () => {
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

    const out = await control.result("herdr_agent", { ...executed, wait: false });
    assert.equal(out.changed, false);
    assert.deepEqual(out.content, [{ type: "text", text: "Prompt submitted" }]);
  });
});

describe("probe verification without key injection", () => {
  it("source carries no key-sending or auto-Enter code path", () => {
    const source = readFileSync(ENTRY, "utf8");
    for (const forbidden of ['"send-keys"', '"send_keys"', "sendEnter", "autoEnter", "auto-enter"]) {
      assert.ok(!source.includes(forbidden), `index.ts must not contain ${forbidden}`);
    }
  });

  it("a target already working on the first probe is confirmed after one probe", async () => {
    const herdr = fakeHerdr({ states: ["working"], fresh: [false] });
    const run = await dispatchPrompt({ deps: herdr.deps });

    assert.equal(herdr.calls.length, 1);
    assert.deepEqual(herdr.sleeps, [4000]);
    assertNoKeysSent(herdr, run.session);

    const text = run.session.textOf(run.content);
    assert.match(text, /turn confirmed running for worker-a/);
    assert.match(text, /state=working/);
    assert.equal(run.session.entries.filter((entry) => entry.data?.unfired).length, 0);
    assert.equal(run.session.notices.filter((n) => n.level === "warning").length, 0);
  });

  it("a fresh session write confirms the turn without keys", async () => {
    const herdr = fakeHerdr({ states: ["idle"], fresh: [true] });
    const run = await dispatchPrompt({ deps: herdr.deps });

    assertNoKeysSent(herdr, run.session);
    assert.match(run.session.textOf(run.content), /turn confirmed running for worker-a/);
    assert.match(run.session.textOf(run.content), /fresh session write/);
  });

  it("idle on the first probe then working on the second is confirmed with no warning", async () => {
    const herdr = fakeHerdr({ states: ["idle", "working"], fresh: [false, false] });
    const run = await dispatchPrompt({ deps: herdr.deps });

    assert.equal(herdr.callsTo("get").length, 2);
    assert.deepEqual(herdr.sleeps, [4000, 5000]);
    assertNoKeysSent(herdr, run.session);
    assert.match(run.session.textOf(run.content), /turn confirmed running for worker-a/);
    assert.equal(run.session.entries.filter((entry) => entry.data?.unfired).length, 0);
    assert.equal(run.session.notices.filter((n) => n.level === "warning").length, 0);
  });

  it("still idle after both probes: NO Enter, pane-level recovery warning, unfired entry, warning notify", async () => {
    const herdr = fakeHerdr({ states: ["idle"], fresh: [false] });
    const run = await dispatchPrompt({ deps: herdr.deps, target: "wC5:pF2" });

    assert.equal(herdr.callsTo("get").length, 2);
    assert.deepEqual(herdr.sleeps, [4000, 5000]);
    assert.deepEqual(
      herdr.calls.map((c) => c.args.slice(0, 2).join(" ")),
      ["agent get", "agent get"],
    );
    assertNoKeysSent(herdr, run.session);

    const text = run.session.textOf(run.content);
    assert.match(text, /Prompt submitted/);
    assert.match(text, /WARNING prompt not confirmed running for wC5:pF2/);
    assert.match(text, /state=idle/);
    assert.match(text, /no keys sent/);
    assert.match(text, /Do NOT re-prompt/);
    assert.match(text, /session \.jsonl/);
    assert.match(text, /herdr_pane action=send_keys pane=wC5:pF2 keys=\["enter"\]/);
    assert.match(text, /never herdr_agent send_keys/);

    const unfiredEntries = run.session.entries.filter((entry) => entry.data?.unfired);
    assert.equal(unfiredEntries.length, 1);
    assert.deepEqual(unfiredEntries[0].data.unfired, { target: "wC5:pF2", state: "idle" });

    const warnings = run.session.notices.filter((notice) => notice.level === "warning");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0].text, /no keys sent/);
  });

  it("a named (non-pane) target gets a <paneId> placeholder in the recovery hint", async () => {
    const herdr = fakeHerdr({ states: ["idle"], fresh: [false] });
    const run = await dispatchPrompt({ deps: herdr.deps, target: "worker-a" });
    assert.match(run.session.textOf(run.content), /pane=<paneId>/);
    assertNoKeysSent(herdr, run.session);
  });

  it("done, blocked and unknown never receive keys; fresh write on blocked is not proof", async () => {
    for (const [state, fresh] of [
      ["done", false],
      ["blocked", false],
      ["blocked", true],
      ["unknown", false],
    ]) {
      const herdr = fakeHerdr({ states: [state], fresh: [fresh] });
      const run = await dispatchPrompt({ deps: herdr.deps });

      assert.equal(herdr.callsTo("get").length, 2, `${state}: two bounded probes`);
      assert.deepEqual(herdr.sleeps, [4000, 5000]);
      assertNoKeysSent(herdr, run.session);

      const text = run.session.textOf(run.content);
      assert.match(text, /WARNING/);
      assert.ok(text.includes(`state=${state}`), `${state}: warning names the state`);
      assert.match(text, /no keys sent/);
      assert.equal(run.session.entries.filter((entry) => entry.data?.unfired).length, 0);
      assert.equal(run.session.notices.filter((n) => n.level === "warning").length, 0);
    }
  });

  it("an exec that throws on probe is caught: bounded probes, no keys, diagnostic note", async () => {
    const herdr = fakeHerdr({ getFail: new Error("herdr exploded") });
    const run = await dispatchPrompt({ deps: herdr.deps });

    assert.equal(herdr.callsTo("get").length, 2);
    assert.deepEqual(herdr.sleeps, [4000, 5000]);
    assertNoKeysSent(herdr, run.session);

    const text = run.session.textOf(run.content);
    assert.match(text, /probe failed for worker-a/);
    assert.match(text, /herdr exploded/);
    assert.match(text, /no keys sent/);
    assert.equal(run.session.entries.filter((entry) => entry.data?.unfired).length, 0);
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

    assert.equal(herdr.callsTo("get").length, 2);
    assertNoKeysSent(herdr, run.session);
    const text = run.session.textOf(run.content);
    assert.match(text, /probe failed for worker-a/);
    assert.match(text, /agent get exit 1/);
  });

  it("non-prompt actions, other tools and error results pass through with no exec calls", async () => {
    const cases = [
      ["herdr_agent", { action: "send_keys", target: "worker-a", keys: ["enter"] }, false],
      ["herdr_agent", { action: "get", target: "worker-a" }, false],
      ["herdr_agent", { action: "read", target: "worker-a", lines: 20 }, false],
      ["bash", { command: "npm test" }, false],
      ["herdr_agent", { action: "prompt", target: "worker-a", prompt: "go", wait: false }, true],
      ["herdr_agent", { action: "prompt", target: "worker-a", prompt: "go" }, true],
    ];
    for (const [toolName, input, isError] of cases) {
      const herdr = fakeHerdr();
      const session = standIn({ deps: herdr.deps });
      const label = `${toolName} ${input.action ?? "call"}`;
      const toolCallId = `passthrough-${toolName}-${input.action ?? "call"}-${isError}`;
      const executed = await session.call(toolName, input, { toolCallId });
      const out = await session.result(toolName, executed, undefined, { toolCallId, isError });

      assert.equal(out.changed, false, `${label}: unchanged`);
      assert.equal(herdr.calls.length, 0, `${label}: no exec`);
      assertNoKeysSent(herdr, session);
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
    assertNoKeysSent(herdr, session);
  });
});
