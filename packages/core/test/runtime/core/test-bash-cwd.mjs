/**
 * Fixture: the `bash` tool's working directory survives the call.
 *
 * The contract this pins, each case quoting the directory a real shell printed:
 *
 *   1. a passing `cd` persists into the next call;
 *   2. a failing `cd` moves nothing;
 *   3. an explicit `cwd` decides that call and leaves the inherited directory alone;
 *   4. a relative `cd` resolves against the directory the call ran in, not the
 *      session start (both targets exist, so a wrong resolution would succeed
 *      and print the wrong path rather than fail);
 *   5. a persisted directory that was removed falls back to the session start;
 *   6. the control, both ways: the identical two-call sequence through pi's own
 *      definition leaves each call at the session start, while the tool under
 *      test carries the directory. The pair is what makes the assertion able to
 *      fail; an arm that only ever ran against the wrapper would pass with no
 *      persistence at all.
 *
 * A `cwd` that names no directory is the argument's own failure, so it is
 * pinned separately: a null, a blank string and the spellings a constrained
 * generator emits when it means either (`"null"`, `"undefined"`) run the call
 * in the directory it would have inherited and leave the note saying so, while
 * a `cwd` naming a file is answered in one line, naming the argument and the
 * path it resolved to, without reaching the shell.
 *
 * The parser's refusals are asserted separately: every shape where the text no
 * longer says where the shell ended up (subshell, pipeline, heredoc, control
 * body, expansion, quoted text that looks like a `cd`) parses to nothing, and
 * the one shape that must not be missed (a `cd` inside `git commit -m "…"`) is
 * quoted text, not a command.
 *
 * The timeout surface is pinned too: the tool description and `timeout`
 * parameter name the configured default, an explicit timeout wins over it, an
 * omitted timeout is bounded by it (0 disables that bound), a non-positive
 * explicit timeout still fails pi's validation, a timeout sends SIGINT first so
 * a shell trap runs and leaves the cwd alone, and a background job that ignored
 * SIGINT survives. The process-tree helpers are driven from fixture strings and
 * a proc-shaped tree, plus a real detached sleep group whose ignored-SIGINT
 * child outlives the leader.
 *
 * Run: node test/runtime/core/test-bash-cwd.mjs
 * (built first: npm run build; this fixture reads dist, not src)
 */

import { after, describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// mkdtemp hands back /var on macOS while the shell prints /private/var: the
// fixture compares canonical paths, so it starts from one.
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "bash-cwd-fixture-")));

const { createBashCwdTool } = await import("../../../dist/extensions/core/bash-cwd/index.js");
const { parseTrailingCd, resolveCdTarget, cwdNote } = await import(
  "../../../dist/extensions/core/bash-cwd/session-cwd.js"
);
const {
  parseSigIgnMask,
  isIgnoringSigInt,
  parseGroupId,
  groupMembers,
  foregroundSurvivors,
  killForegroundSurvivors,
  stopForeground,
} = await import("../../../dist/lib/tools/process-tree.js");
const { BASH_DEFAULT_TIMEOUT_SECONDS, resolveBashDefaultTimeoutSeconds } = await import(
  "../../../dist/lib/config/braid-settings/bash-settings.js"
);
const { waitForChildProcess } = await import("../../../dist/lib/tools/bash-operations.js");
const { createBashToolDefinition, getShellConfig } = await import("@earendil-works/pi-coding-agent");
const { default: bashCwdExtension } = await import(
  "../../../dist/extensions/core/bash-cwd/index.js"
);

// The fixture fixes its default so the suite never reads the user's settings
// file; production resolves the configured value through the settings reader.
const tool = createBashCwdTool({ defaultTimeoutSeconds: 300, graceMs: 300 });

let seq = 0;

/** Spawned background pids this fixture owns; cleaned and checked after the run. */
const trackedPids = new Set();

function trackPid(pid) {
  if (Number.isInteger(pid) && pid > 0) trackedPids.add(pid);
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A fresh session directory, plus the context the handler reads. */
function session(name) {
  const dir = join(ROOT, `${name}-${seq++}`);
  mkdirSync(dir, { recursive: true });
  const sessionId = `bash-cwd-fixture-${dir}`;
  const ctx = {
    cwd: dir,
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => undefined,
    },
  };
  return { dir, ctx };
}

/** Drive a tool the way pi does. */
async function callWith(definition, ctx, params) {
  return definition.execute("call-bash-cwd-fixture", params, undefined, undefined, ctx);
}

/** Drive the shared tool instance. */
async function call(ctx, params) {
  return callWith(tool, ctx, params);
}

/** The model-facing text of a result. */
function textOf(result) {
  return result.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

/** What a `pwd` call printed: the directory the shell actually ran in. */
function printedDir(result) {
  return textOf(result).split("\n")[0].trim();
}

/** The `[cwd ...]` line a result carries, or undefined. */
function cwdLine(result) {
  return /\[cwd [^\]]*\]/.exec(textOf(result))?.[0];
}

after(async () => {
  for (const pid of trackedPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline && [...trackedPids].some((pid) => isAlive(pid))) {
    await sleep(25);
  }
  const leaked = [...trackedPids].filter((pid) => isAlive(pid));
  rmSync(ROOT, { recursive: true, force: true });
  assert.deepEqual(leaked, [], "the fixture left no spawned child alive");
});

describe("bash: the working directory carries across calls", () => {
  it("persists a passing cd: the next call runs where the first one ended", async () => {
    const { dir, ctx } = session("persist");
    const sub = join(dir, "sub");
    mkdirSync(sub);

    const first = await call(ctx, { command: `cd ${sub} && pwd` });
    assert.equal(printedDir(first), sub, "the first call runs where its own cd went");

    const second = await call(ctx, { command: "pwd" });
    assert.equal(printedDir(second), sub, "the second call inherits the first call's directory");
    assert.equal(cwdLine(second), `[cwd ${sub}]`);
  });

  it("persists a trailing cd inside a longer command", async () => {
    const { dir, ctx } = session("trailing");
    const sub = join(dir, "later");
    mkdirSync(sub);

    await call(ctx, { command: `pwd && cd ${sub} && pwd` });
    const next = await call(ctx, { command: "pwd" });
    assert.equal(printedDir(next), sub);
  });

  it("a failed command moves nothing", async () => {
    const { dir, ctx } = session("failed");
    const sub = join(dir, "sub");
    mkdirSync(sub);

    const failed = await call(ctx, { command: `cd ${sub} && false` });
    assert.equal(failed.isError, true, "the call itself fails");

    const next = await call(ctx, { command: "pwd" });
    assert.equal(printedDir(next), dir, "a cd in a failed command did not move the session");
  });

  it("a failing cd moves nothing", async () => {
    const { dir, ctx } = session("missing");
    mkdirSync(join(dir, "sub"));

    const failed = await call(ctx, { command: `cd ${join(dir, "absent")} && pwd` });
    assert.equal(failed.isError, true);

    const next = await call(ctx, { command: "pwd" });
    assert.equal(printedDir(next), dir);
  });

  it("an explicit cwd decides that call and leaves the inherited directory alone", async () => {
    const { dir, ctx } = session("explicit");
    const sub = join(dir, "sub");
    const other = join(dir, "other");
    mkdirSync(sub);
    mkdirSync(other);

    await call(ctx, { command: `cd ${sub} && pwd` });

    const overridden = await call(ctx, { command: "pwd", cwd: other });
    assert.equal(printedDir(overridden), other, "the explicit cwd is where the call runs");
    assert.equal(
      cwdLine(overridden),
      `[cwd ${other}; the next call inherits ${sub}]`,
      "the result states both directories, so the override is not mistaken for a move",
    );

    const next = await call(ctx, { command: "pwd" });
    assert.equal(printedDir(next), sub, "the override did not change what the next call inherits");
  });

  it("a relative cwd resolves against the directory the call would have inherited", async () => {
    const { dir, ctx } = session("relative-cwd");
    const sub = join(dir, "sub");
    const inner = join(sub, "inner");
    mkdirSync(inner, { recursive: true });
    // The same relative name exists under the session start, so a cwd resolved
    // there would succeed and print the other path instead of failing.
    mkdirSync(join(dir, "inner"));

    await call(ctx, { command: `cd ${sub} && pwd` });

    const overridden = await call(ctx, { command: "pwd", cwd: "inner" });
    assert.equal(printedDir(overridden), inner, "relative to the directory the session is in");
    assert.notEqual(printedDir(overridden), join(dir, "inner"));

    const next = await call(ctx, { command: "pwd" });
    assert.equal(printedDir(next), sub, "the override did not change what the next call inherits");
  });

  it("a relative cd resolves against the directory the call ran in", async () => {
    const { dir, ctx } = session("relative");
    const sub = join(dir, "sub");
    const inner = join(sub, "inner");
    mkdirSync(inner, { recursive: true });
    // The same relative name exists under the session start, so a cd resolved
    // there would succeed and print the other path instead of failing.
    mkdirSync(join(dir, "inner"));

    const leading = await call(ctx, { command: "cd sub && pwd" });
    assert.equal(printedDir(leading), sub);

    const relative = await call(ctx, { command: "cd inner && pwd" });
    assert.equal(printedDir(relative), inner, "relative to the directory the call ran in");
    assert.notEqual(printedDir(relative), join(dir, "inner"));

    const next = await call(ctx, { command: "pwd" });
    assert.equal(printedDir(next), inner);
  });

  it("a persisted directory that was removed falls back to the session start", async () => {
    const { dir, ctx } = session("removed");
    const sub = join(dir, "sub");
    mkdirSync(sub);

    await call(ctx, { command: `cd ${sub} && pwd` });
    rmSync(sub, { recursive: true, force: true });

    const next = await call(ctx, { command: "pwd" });
    assert.equal(printedDir(next), dir);
    assert.equal(cwdLine(next), `[cwd ${dir} (the previous directory no longer exists)]`);
  });

  it("the same sequence through pi's own definition starts each call at the session start", async () => {
    const { dir, ctx } = session("control");
    const sub = join(dir, "sub");
    mkdirSync(sub);

    // The control arm: pi's definition, unwrapped, driven exactly like the tool
    // under test. This is the behaviour the assertion above can distinguish.
    const plain = createBashToolDefinition(dir);
    const plainFirst = await plain.execute(
      "call-control-1",
      { command: `cd ${sub} && pwd` },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(printedDir(plainFirst), sub, "the first call's own cd still works");

    const plainSecond = await plain.execute(
      "call-control-2",
      { command: "pwd" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(printedDir(plainSecond), dir, "unwrapped, the second call starts over");

    // The two arms differ only in the wrapper, so the wrapper is what carries
    // the directory.
    const wrappedFirst = await call(ctx, { command: `cd ${sub} && pwd` });
    assert.equal(printedDir(wrappedFirst), sub);
    const wrappedSecond = await call(ctx, { command: "pwd" });
    assert.equal(printedDir(wrappedSecond), sub);
    assert.notEqual(printedDir(wrappedSecond), printedDir(plainSecond));
  });

  it("keeps pi's own arguments and adds cwd", () => {
    const base = createBashToolDefinition(ROOT).parameters;
    const ours = tool.parameters;
    const added = Object.keys(ours.properties).filter((key) => !(key in base.properties));
    assert.deepEqual(added, ["cwd"], "the override adds one argument and no others");
    for (const key of Object.keys(base.properties)) {
      if (key === "timeout") continue;
      assert.deepEqual(ours.properties[key], base.properties[key], `\`${key}\` is pi's own`);
    }
    // `timeout` keeps pi's type and optionality; its description states this
    // tool's default instead of pi's "no default timeout" wording.
    assert.equal(ours.properties.timeout.type, base.properties.timeout.type);
    assert.ok(!ours.properties.timeout.description.includes("no default timeout"));
    assert.ok(ours.properties.timeout.description.includes("300 seconds"));
  });

  it("admits a null cwd, so a provider that sends one is validated rather than stringified", () => {
    const cwd = tool.parameters.properties.cwd;
    const branches = Array.isArray(cwd.anyOf)
      ? cwd.anyOf
      : Array.isArray(cwd.type)
        ? cwd.type.map((type) => ({ type }))
        : [];
    const types = branches.map((branch) => branch.type);
    assert.ok(types.includes("null"), `the schema names null among ${JSON.stringify(types)}`);
    assert.ok(types.includes("string"), "and a string beside it");
  });
});

describe("bash: a cwd that names no directory", () => {
  /** A session already sitting in `sub`, so the inherited directory and the start directory differ. */
  async function parkedInSub(name) {
    const { dir, ctx } = session(name);
    const sub = join(dir, "sub");
    mkdirSync(sub);
    await call(ctx, { command: `cd ${sub} && pwd` });
    return { ctx, sub };
  }

  it("cwd: null runs in the inherited directory and is not reported as an override", async () => {
    const { ctx, sub } = await parkedInSub("cwd-null");
    const result = await call(ctx, { command: "pwd", cwd: null });
    assert.equal(printedDir(result), sub, "the call runs where it would have run without a cwd");
    assert.equal(
      cwdLine(result),
      `[cwd ${sub}]`,
      "the note names the session directory, not a one-call override",
    );
    assert.ok(!result.isError, "nothing failed");
  });

  for (const value of ["null", "undefined", "NULL", "", "   "]) {
    it(`cwd: ${JSON.stringify(value)} is absent, not an override`, async () => {
      const { ctx, sub } = await parkedInSub("cwd-absent");
      const result = await call(ctx, { command: "pwd", cwd: value });
      assert.equal(printedDir(result), sub);
      assert.equal(cwdLine(result), `[cwd ${sub}]`);
      assert.ok(!result.isError);
    });
  }

  it("a directory named after one of those words is still reachable as a path", async () => {
    const { dir, ctx } = session("cwd-word-directory");
    const word = join(dir, "null");
    mkdirSync(word);

    // The rule reads the bare word, not the path: `./null` names the directory.
    const result = await call(ctx, { command: "pwd", cwd: "./null" });
    assert.equal(printedDir(result), word);
  });

  it("cwd naming a file answers one line and never reaches the shell", async () => {
    const { dir, ctx } = session("cwd-file");
    const file = join(dir, "notes.txt");
    writeFileSync(file, "not a directory\n");
    const marker = join(dir, "reached-shell");

    // A relative argument, so the answer has to carry two different texts: the
    // argument as written and the path it resolved to.
    const result = await call(ctx, { command: `touch ${marker}`, cwd: "notes.txt" });

    assert.equal(result.isError, true, "the call failed");
    const lines = textOf(result)
      .split("\n")
      .filter((line) => line.trim() !== "");
    assert.equal(lines.length, 1, `one line, got ${JSON.stringify(lines)}`);
    assert.ok(lines[0].includes(JSON.stringify("notes.txt")), `names the argument: ${lines[0]}`);
    assert.ok(lines[0].includes(file), `names the resolved path: ${lines[0]}`);
    assert.equal(existsSync(marker), false, "the command never reached the shell");
  });
});

describe("bash: the extension registers the override", () => {
  it("registers one tool, under pi's own name", () => {
    const tools = [];
    bashCwdExtension({ registerTool: (tool) => tools.push(tool) });
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, "bash", "the name is pi's, which is what makes it a replacement");
    assert.equal(typeof tools[0].execute, "function");
  });
});

describe("bash: the parser refuses what the text does not settle", () => {
  const accepts = [
    ["cd /a && npm test", "/a"],
    ["cd sub && pwd", "sub"],
    ["pwd && cd /b", "/b"],
    ["cd /a && cd /b", "/b"],
    ["cd /a;cd /b", "/b"],
    ["cd /a\npwd", "/a"],
    ["cd /a 2>/dev/null && pwd", "/a"],
    ["build && cd /a", "/a"],
    ['cd "/a b" && pwd', "/a b"],
    ["cd ../sibling", "../sibling"],
    // A pipeline, a heredoc or a `||` after the cd does not move the cd itself.
    ["cd /a && npx tsc 2>&1 | head -40", "/a"],
    ["cd /a && grep x || true", "/a"],
    ["cd /a || true", "/a"],
    ["cd /a && cat <<'PY'\ncd /nope\nPY", "/a"],
  ];
  for (const [command, path] of accepts) {
    it(`accepts \`${command.replace(/\n/g, "\\n")}\``, () => {
      assert.equal(parseTrailingCd(command)?.path, path);
    });
  }

  const refuses = [
    "cd",
    "cd -",
    "cd --",
    "cd ~",
    "cd ~/x",
    "cd $HOME && pwd",
    "cd /a/*",
    "cd /a y",
    "cd /a | tee out",
    "cd /a &",
    "x=$(cd /a && pwd)",
    "(cd /a && pwd)",
    "cd /a && (cd /b && pwd)",
    "cd /a && f() { cd /b; }",
    "{ cd /a; }",
    "cat <<EOF\ncd /x\nEOF",
    "echo \"x; cd /y\"",
    'git commit -m "x; cd /y"',
    "if [ -d /a ]; then cd /a; fi",
    "for d in /a; do cd $d; done",
    "# cd /a\npwd",
    "cd 'unterminated",
  ];
  for (const command of refuses) {
    it(`refuses \`${command.replace(/\n/g, "\\n")}\``, () => {
      assert.equal(parseTrailingCd(command), undefined);
    });
  }

  it("resolves a parsed cd against the directory the call ran in", () => {
    assert.equal(resolveCdTarget({ path: "inner" }, "/a/b"), "/a/b/inner");
    assert.equal(resolveCdTarget({ path: "../c" }, "/a/b"), "/a/c");
    assert.equal(resolveCdTarget({ path: "/abs" }, "/a/b"), "/abs");
  });
});

describe("bash: the cwd line states what the caller inherits", () => {
  it("says nothing when the call ran at the session start and the session is still there", () => {
    assert.equal(cwdNote({ base: "/a", ranIn: "/a", next: "/a", stale: false, overridden: false }), undefined);
  });

  it("names the directory the next call inherits", () => {
    assert.equal(
      cwdNote({ base: "/a", ranIn: "/a/b", next: "/a/b", stale: false, overridden: false }),
      "[cwd /a/b]",
    );
  });

  it("states both directories when a call moved the session", () => {
    assert.equal(
      cwdNote({ base: "/a", ranIn: "/a", next: "/a/b", stale: false, overridden: false }),
      "[cwd /a -> /a/b]",
    );
  });

  it("marks an override as one call, not a move", () => {
    assert.equal(
      cwdNote({ base: "/a", ranIn: "/c", next: "/a/b", stale: false, overridden: true }),
      "[cwd /c; the next call inherits /a/b]",
    );
  });

  it("says when the persisted directory was gone", () => {
    assert.equal(
      cwdNote({ base: "/a", ranIn: "/a", next: "/a", stale: true, overridden: false }),
      "[cwd /a (the previous directory no longer exists)]",
    );
  });
});

describe("bash: default timeout and graceful stop", () => {
  it("names the configured default and drops pi's unbounded wording", () => {
    const timed = createBashCwdTool({ defaultTimeoutSeconds: 7, graceMs: 100 });
    assert.ok(!timed.description.includes("no default timeout"));
    assert.ok(!timed.parameters.properties.timeout.description.includes("no default timeout"));
    assert.ok(timed.description.includes("7 seconds"), timed.description);
    assert.ok(timed.parameters.properties.timeout.description.includes("7 seconds"));
    assert.ok(timed.description.includes("SIGINT"));
    assert.ok(timed.description.includes("background jobs survive"));

    const disabled = createBashCwdTool({ defaultTimeoutSeconds: 0, graceMs: 100 });
    assert.ok(!disabled.description.includes("no default timeout"));
    assert.ok(!disabled.parameters.properties.timeout.description.includes("no default timeout"));
    assert.ok(disabled.description.includes("an omitted timeout is unbounded"));
    assert.ok(disabled.parameters.properties.timeout.description.includes("unbounded when omitted"));
  });

  it("honours an explicit smaller timeout over a larger default", async () => {
    const { ctx } = session("explicit-timeout");
    const definition = createBashCwdTool({ defaultTimeoutSeconds: 30, graceMs: 200 });
    const started = Date.now();
    await assert.rejects(
      () => callWith(definition, ctx, { command: "sleep 30", timeout: 0.3 }),
      /Command timed out after 0\.3 seconds/,
    );
    assert.ok(Date.now() - started < 8000, "the explicit timeout fired, not the 30 s default");
  });

  it("still refuses a non-positive explicit timeout", async () => {
    const { ctx } = session("invalid-timeout");
    const definition = createBashCwdTool({ defaultTimeoutSeconds: 5, graceMs: 100 });
    for (const timeout of [0, -2]) {
      await assert.rejects(
        () => callWith(definition, ctx, { command: "echo hi", timeout }),
        /Invalid timeout: must be a finite number of seconds/,
        `timeout ${timeout} is pi's own validation failure`,
      );
    }
  });

  it("an omitted timeout fires at the default and leaves the cwd alone", async () => {
    const { dir, ctx } = session("default-timeout");
    const sub = join(dir, "sub");
    mkdirSync(sub);
    await call(ctx, { command: `cd ${sub} && pwd` });

    const definition = createBashCwdTool({ defaultTimeoutSeconds: 1, graceMs: 200 });
    const started = Date.now();
    await assert.rejects(
      () => callWith(definition, ctx, { command: `cd ${dir} && sleep 30` }),
      /Command timed out after 1 seconds/,
    );
    assert.ok(Date.now() - started < 8000, "the 1 s default fired, not nothing");

    const next = await call(ctx, { command: "pwd" });
    assert.equal(printedDir(next), sub, "a timed-out call moves nothing");
  });

  it("a configured 0 leaves an omitted timeout unbounded", async () => {
    const { ctx } = session("default-zero");
    const definition = createBashCwdTool({ defaultTimeoutSeconds: 0, graceMs: 100 });
    const result = await callWith(definition, ctx, { command: "sleep 0.3; echo done" });
    assert.ok(!result.isError);
    assert.ok(textOf(result).includes("done"));
  });

  it("sends SIGINT first, so a shell trap runs before the timeout reports", async () => {
    const { ctx } = session("sigint-trap");
    const definition = createBashCwdTool({ defaultTimeoutSeconds: 1, graceMs: 300 });
    await assert.rejects(
      () =>
        callWith(definition, ctx, {
          command: "trap 'echo caught-int; exit 7' INT; sleep 30",
        }),
      (err) => {
        assert.match(err.message, /caught-int/, "the trap ran on SIGINT");
        assert.match(err.message, /Command timed out after 1 seconds/);
        return true;
      },
    );
  });

  it("a background job that ignored SIGINT survives the timeout", async () => {
    const { dir, ctx } = session("background-survives");
    const pidfile = join(dir, "bg.pid");
    const shellPidFile = join(dir, "shell.pid");
    const definition = createBashCwdTool({ defaultTimeoutSeconds: 1, graceMs: 300 });
    await assert.rejects(
      () =>
        callWith(definition, ctx, {
          command: `echo $$ > ${JSON.stringify(shellPidFile)}; nohup sleep 30 >/dev/null 2>&1 & echo $! > ${JSON.stringify(pidfile)}; sleep 30`,
        }),
      /Command timed out after 1 seconds/,
    );

    const shellPid = Number(readFileSync(shellPidFile, "utf8").trim());
    const bgPid = Number(readFileSync(pidfile, "utf8").trim());
    trackPid(bgPid);
    assert.ok(Number.isInteger(bgPid) && bgPid > 0, `pid file holds a pid: ${bgPid}`);
    assert.equal(isAlive(shellPid), false, "the timed-out shell is gone");
    assert.equal(isAlive(bgPid), true, "the background job survived the timeout");
  });
});

describe("bash: the post-exit wait", () => {
  class FakeStream extends EventEmitter {
    destroyed = false;
    destroy() {
      this.destroyed = true;
    }
  }

  function fakeChild() {
    const child = new EventEmitter();
    child.stdout = new FakeStream();
    child.stderr = new FakeStream();
    child.signalCode = null;
    return child;
  }

  it("resolves only after both pipes end and keeps data written after exit", async () => {
    const child = fakeChild();
    const seen = [];
    child.stdout.on("data", (chunk) => seen.push(chunk.toString()));
    let exits = 0;
    const promise = waitForChildProcess(child, () => {
      exits++;
    });
    let settled = false;
    promise.then(() => {
      settled = true;
    });

    child.emit("exit", 7, null);
    assert.equal(exits, 1, "the exit callback flips the stop-ladder flag");
    assert.equal(child.stdout.destroyed, false, "the streams survive exit");
    child.stdout.emit("data", Buffer.from("after-exit\n"));
    child.stdout.emit("end");
    await Promise.resolve();
    assert.equal(settled, false, "one ended pipe does not finalize the wait");
    child.stderr.emit("end");

    const code = await promise;
    assert.equal(code, 7);
    assert.deepEqual(seen, ["after-exit\n"], "data written after exit is still delivered");
    assert.equal(child.stdout.destroyed, true);
    assert.equal(child.stderr.destroyed, true);
    assert.equal(child.listenerCount("close"), 0, "the helper cleaned its listeners");
  });

  it("releases a quiet inherited pipe after the idle drain", async () => {
    const child = fakeChild();
    const started = Date.now();
    const promise = waitForChildProcess(child, () => {});
    child.emit("exit", 0, null);
    const code = await promise;
    const elapsed = Date.now() - started;
    assert.equal(code, 0);
    assert.ok(elapsed >= 80, `waited for the idle drain (${elapsed} ms)`);
    assert.ok(elapsed < 1000, `released within a second (${elapsed} ms)`);
    assert.equal(child.stdout.destroyed, true);
    assert.equal(child.stderr.destroyed, true);
  });

  it("delivers a chunked background writer's output past the shell's exit", async () => {
    const { ctx } = session("post-exit-output");
    const result = await call(ctx, {
      command: "(for i in 1 2 3; do sleep 0.05; echo late-$i; done) & echo early",
    });
    const text = textOf(result);
    for (const piece of ["early", "late-1", "late-2", "late-3"]) {
      assert.ok(text.includes(piece), `${piece} is in the output: ${JSON.stringify(text)}`);
    }
  });

  it("returns promptly when a quiet background job holds stdout open", async () => {
    const { dir, ctx } = session("quiet-background-holder");
    const pidfile = join(dir, "quiet-bg.pid");
    let bgPid;
    try {
      const started = Date.now();
      const result = await call(ctx, {
        command: `sleep 30 & echo $! > ${JSON.stringify(pidfile)}; echo started`,
      });
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 2000, `the call returned within two seconds (${elapsed} ms)`);
      assert.ok(!result.isError);
      assert.ok(
        textOf(result).includes("started"),
        `the output names started: ${JSON.stringify(textOf(result))}`,
      );
      bgPid = Number(readFileSync(pidfile, "utf8").trim());
      trackPid(bgPid);
      assert.ok(Number.isInteger(bgPid) && bgPid > 0, `pid file holds a pid: ${bgPid}`);
      assert.equal(isAlive(bgPid), true, "the quiet background job is still alive");
    } finally {
      if (bgPid === undefined) {
        try {
          bgPid = Number(readFileSync(pidfile, "utf8").trim());
        } catch {
          // The pid file was never written; nothing to clean up.
        }
      }
      if (Number.isInteger(bgPid) && bgPid > 0) {
        trackPid(bgPid);
        try {
          process.kill(bgPid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
  });

  it("a timed-out call returns while a surviving background job holds stdout open", async () => {
    const { dir, ctx } = session("background-holds-stdout");
    const pidfile = join(dir, "bg-open.pid");
    const definition = createBashCwdTool({ defaultTimeoutSeconds: 1, graceMs: 200 });
    let bgPid;
    try {
      const started = Date.now();
      await assert.rejects(
        () =>
          callWith(definition, ctx, {
            command: `sleep 30 & echo $! > ${JSON.stringify(pidfile)}; sleep 30`,
          }),
        /Command timed out after 1 seconds/,
      );
      const elapsed = Date.now() - started;
      // Timeout + SIGINT grace + the post-exit idle drain (100 ms), with slack
      // for a loaded box; a wait that insisted on the held pipe would blow this.
      assert.ok(elapsed < 5000, `the call returned promptly (${elapsed} ms)`);
      bgPid = Number(readFileSync(pidfile, "utf8").trim());
      trackPid(bgPid);
      assert.ok(Number.isInteger(bgPid) && bgPid > 0, `pid file holds a pid: ${bgPid}`);
      assert.equal(isAlive(bgPid), true, "the background job holding stdout open survived");
    } finally {
      if (bgPid === undefined) {
        try {
          bgPid = Number(readFileSync(pidfile, "utf8").trim());
        } catch {
          // The pid file was never written; nothing to clean up.
        }
      }
      if (Number.isInteger(bgPid) && bgPid > 0) {
        trackPid(bgPid);
        try {
          process.kill(bgPid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
  });
});

describe("bash: the default-timeout setting resolver", () => {
  it("defaults to 300, accepts 0..86400, and falls back to 300 otherwise", () => {
    assert.equal(BASH_DEFAULT_TIMEOUT_SECONDS, 300);
    assert.equal(resolveBashDefaultTimeoutSeconds(undefined), 300);
    assert.equal(resolveBashDefaultTimeoutSeconds(45), 45);
    assert.equal(resolveBashDefaultTimeoutSeconds(0), 0);
    assert.equal(resolveBashDefaultTimeoutSeconds(86400), 86400);
    for (const bad of [-1, 86401, 1.5, NaN, Infinity, "30", null, {}, []]) {
      assert.equal(
        resolveBashDefaultTimeoutSeconds(bad),
        300,
        `invalid or out-of-range ${String(bad)} resolves to 300`,
      );
    }
  });
});

async function waitForPidFile(path) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    try {
      const text = readFileSync(path, "utf8").trim();
      if (text !== "") return Number(text);
    } catch {
      // The leader has not written the child pid yet.
    }
    await sleep(10);
  }
  throw new Error(`timed out waiting for pid file ${path}`);
}

describe("process-tree: the Linux SigIgn rule and stopForeground", () => {
  it("reads the SIGINT ignore bit from a /proc status text", () => {
    assert.equal(parseSigIgnMask("Name:\tsleep\nSigIgn:\t0000000000000002\n"), 2);
    assert.equal(parseGroupId("Name:\tsleep\nNSpgid:\t77\n"), 77);
    assert.equal(parseGroupId("Name:\tsleep\n"), null);
    assert.equal(isIgnoringSigInt("Name:\tsleep\nSigIgn:\t0000000000000002\n"), true);
    assert.equal(
      isIgnoringSigInt("Name:\tsleep\nSigIgn:\t0000000000000000\n"),
      false,
      "a mask without the SIGINT bit is a foreground process",
    );
    assert.equal(
      isIgnoringSigInt("Name:\tsleep\nSigIgn:\t0000000000000004\n"),
      false,
      "SIGQUIT ignored, not SIGINT",
    );
    assert.equal(
      isIgnoringSigInt("Name:\tsleep\nSigIgn:\t0000000100000002\n"),
      true,
      "only the low word matters and the SIGINT bit survives it",
    );
    assert.equal(parseSigIgnMask("Name:\tsleep\n"), null);
    assert.equal(isIgnoringSigInt("Name:\tsleep\n"), false);
  });

  it("selects the non-ignoring members of a fixture proc tree", () => {
    const procRoot = join(ROOT, "proc-fixture");
    const writeStatus = (pid, text) => {
      mkdirSync(join(procRoot, String(pid)), { recursive: true });
      writeFileSync(join(procRoot, String(pid), "status"), text);
    };
    writeStatus(101, "Name:\tbash\nNSpgid:\t77\nSigIgn:\t0000000000000000\n");
    writeStatus(102, "Name:\tsleep\nNSpgid:\t77\nSigIgn:\t0000000000000002\n");
    writeStatus(103, "Name:\tother\nNSpgid:\t88\nSigIgn:\t0000000000000000\n");
    mkdirSync(join(procRoot, "self"), { recursive: true });

    const members = groupMembers(77, procRoot);
    assert.deepEqual(members.map((member) => member.pid).sort(), [101, 102]);
    assert.deepEqual(
      foregroundSurvivors(members).map((member) => member.pid),
      [101],
      "the background member that ignored SIGINT is left alone",
    );
    assert.deepEqual(foregroundSurvivors(members, 101).map((member) => member.pid), []);

    const killed = [];
    const signalled = killForegroundSurvivors(77, {
      procRoot,
      kill: (pid, signal) => killed.push([pid, signal]),
      excludePid: 101,
    });
    assert.deepEqual(signalled, []);
    assert.deepEqual(killed, []);

    const killedAll = [];
    killForegroundSurvivors(77, {
      procRoot,
      kill: (pid, signal) => killedAll.push([pid, signal]),
    });
    assert.deepEqual(killedAll, [[101, "SIGKILL"]]);
  });

  it("stopForeground leaves an ignored-SIGINT child alive and the leader gone", async () => {
    const pidfile = join(ROOT, "stop-foreground-child.pid");
    const { shell, args } = getShellConfig();
    const leader = spawn(
      shell,
      [...args, 'trap "" INT; sleep 30 & echo $! > "$1"; wait $!', "bash", pidfile],
      { detached: true, stdio: "ignore" },
    );
    const leaderExited = new Promise((resolve) => leader.once("exit", resolve));
    try {
      assert.ok(leader.pid, "the detached group leader has a pid");
      const childPid = await waitForPidFile(pidfile);
      trackPid(childPid);
      await stopForeground(leader.pid, {
        graceMs: 300,
        exited: () => leader.exitCode !== null || leader.signalCode !== null,
      });
      await leaderExited;
      assert.equal(isAlive(leader.pid), false, "the leader shell is gone");
      assert.equal(isAlive(childPid), true, "the child that ignored SIGINT survived");
    } finally {
      try {
        leader.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }
  });
});
