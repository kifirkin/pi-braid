/**
 * Fixture: `run` executes one program with its argv, and refuses every shape
 * that would have required a shell.
 *
 * The contract the fixture pins:
 *   - execution: exit code and both streams come back exactly, stdin closes,
 *     the timeout is mandatory and kills, no TTY is attached, and a glob is not
 *     expanded;
 *   - refusals happen before a process starts, and the message names the
 *     element and the rule (metacharacter, shell command string, glob, missing
 *     timeout, destructive verb leaving the workspace, missing cwd);
 *   - no shell: `$(...)` in an argument is refused, and the same text on stdin
 *     reaches the program literally, so the sentinel is never created;
 *   - bounded output: a stream past the cap keeps its head and tail at a 1/3
 *     to 2/3 byte split, collapses carriage-return rewrites to their last
 *     state while byte counts stay the file's, reports the dropped bytes, and
 *     names the full text on disk with a grep/sed hint;
 *   - slow calls: a call that ran at least 30 seconds carries a `[took ...]`
 *     note on its status line;
 *
 * The workspace guard is exercised directly too: a symlink inside the
 * workspace that points outside is an escape, while a destructive verb with a
 * path inside the workspace runs.
 *
 * Run: node test/runtime/core/test-run-tool.mjs
 * (built first: npm run build; this fixture reads dist, not src)
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The canonical spelling: pwd and realpath report /private/var on macOS where
// mkdtemp hands back /var, and the guard compares canonical paths.
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "run-tool-fixture-")));
process.env.BRAID_HOME = join(ROOT, "braid-home");

const { createRunTool, formatTookNote, statusLine } = await import(
  "../../../dist/extensions/core/run-tool/index.js"
);
const {
  findRefusal,
  executeArgv,
  isGlobExpression,
  DESTRUCTIVE_VERBS,
  boundStream,
} = await import("../../../dist/extensions/core/run-tool/run.js");
const { findWorkspaceEscape, pathCandidates, isBelow } = await import(
  "../../../dist/lib/tools/workspace-guard.js"
);

const tool = createRunTool();

let seq = 0;

/** A fresh workspace, plus the context the handler reads. */
function workspace(name) {
  const dir = join(ROOT, `${name}-${seq++}`);
  mkdirSync(dir, { recursive: true });
  const ctx = {
    cwd: dir,
    sessionManager: {
      getSessionId: () => "run-tool-fixture",
      getSessionFile: () => undefined,
    },
  };
  return { dir, ctx };
}

/** Drive the tool the way pi does, with the handler's own argument shape. */
async function call(params, ctx) {
  return tool.execute("call-run-fixture", params, undefined, undefined, ctx);
}

/** The text blocks of a result, joined. */
function textOf(result) {
  return result.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

/** A node one-liner with no shell metacharacter: newlines separate statements. */
function nodeCode(code) {
  return ["node", "-e", code];
}

describe("run: execution", () => {
  it("returns stdout and stderr separately, with the exit code", async () => {
    const { ctx } = workspace("streams");
    const result = await call(
      {
        argv: nodeCode(
          'process.stdout.write("out")\nprocess.stderr.write("err")',
        ),
        timeout_ms: 10_000,
      },
      ctx,
    );
    assert.equal(result.isError, false);
    assert.equal(result.details.exit_code, 0);
    assert.equal(result.details.stdout.bytes, 3);
    assert.equal(result.details.stderr.bytes, 3);
    const text = textOf(result);
    assert.match(text, /^exit 0 · \d+ms/);
    assert.match(text, /stdout:\nout/);
    assert.match(text, /stderr:\nerr/);
    assert.ok(!text.includes("[took "), "a short call has no took note");
  });

  it("passes a non-zero exit code through as a result, with no error flag", async () => {
    const { ctx } = workspace("exit");
    for (const [argv, code] of [
      [["false"], 1],
      [nodeCode("process.exit(3)"), 3],
    ]) {
      const result = await call({ argv, timeout_ms: 10_000 }, ctx);
      const flags = JSON.stringify({
        argv,
        isError: result.isError,
        exit_code: result.details.exit_code,
      });
      assert.equal(result.isError, false, flags);
      assert.equal(result.details.exit_code, code, flags);
      assert.match(textOf(result), new RegExp(`^exit ${code} · \\d+ms`), flags);
    }
  });

  it("keeps both streams of a failing program, capped, with the exit line first", async () => {
    const { ctx } = workspace("exit-streams");
    const result = await call(
      {
        argv: nodeCode(
          'process.stdout.write("out-head\\n" + "x".repeat(5000) + "\\nout-tail\\n")\n' +
            'process.stderr.write("err-head\\n" + "y".repeat(5000) + "\\nerr-tail\\n")\n' +
            "process.exit(1)",
        ),
        max_output_bytes: 1024,
        timeout_ms: 10_000,
      },
      ctx,
    );
    assert.equal(result.isError, false);
    assert.equal(result.details.exit_code, 1);
    const text = textOf(result);
    assert.match(text, /^exit 1 · \d+ms/);
    assert.match(text, /stdout:\nout-head\n/);
    assert.ok(text.includes("out-tail\n"), text);
    assert.match(text, /stderr:\nerr-head\n/);
    assert.ok(text.includes("err-tail\n"), text);
    for (const stream of ["stdout", "stderr"]) {
      const details = result.details[stream];
      assert.equal(details.truncated, true, stream);
      assert.ok(details.full_text_path, `${stream}: the full text path is named`);
      const full = readFileSync(details.full_text_path, "utf8");
      const edge = stream === "stdout" ? "out" : "err";
      assert.ok(full.startsWith(`${edge}-head\n`), `${stream}: the file keeps the head`);
      assert.ok(full.endsWith(`${edge}-tail\n`), `${stream}: the file keeps the tail`);
    }
  });

  it("keeps the error flag for a program killed by a signal it did not choose", async () => {
    const { ctx } = workspace("signalled");
    const result = await call(
      { argv: nodeCode('process.kill(process.pid, "SIGKILL")'), timeout_ms: 10_000 },
      ctx,
    );
    assert.equal(result.isError, true);
    assert.equal(result.details.exit_code, null);
    assert.equal(result.details.signal, "SIGKILL");
    assert.match(textOf(result), /killed by SIGKILL after \d+ms/);
  });

  it("writes the caller's stdin and closes it", async () => {
    const { ctx } = workspace("stdin");
    const result = await call(
      { argv: ["cat"], stdin: "hello\n", timeout_ms: 10_000 },
      ctx,
    );
    assert.equal(result.isError, false);
    assert.equal(result.details.stdout.bytes, 6);
    assert.match(textOf(result), /stdout:\nhello\n/);
  });

  it("has no TTY: isTTY is undefined inside the program", async () => {
    const { ctx } = workspace("tty");
    const result = await call(
      {
        argv: nodeCode("process.stdout.write(String(process.stdout.isTTY))"),
        timeout_ms: 10_000,
      },
      ctx,
    );
    assert.equal(result.details.stdout.bytes, 9);
    assert.match(textOf(result), /stdout:\nundefined/);
  });

  it("does not expand a glob", async () => {
    const { dir, ctx } = workspace("glob-pass");
    writeFileSync(join(dir, "aXb"), "content\n");
    const result = await call(
      { argv: ["printf", "%s\\n", "a*b"], timeout_ms: 10_000 },
      ctx,
    );
    assert.equal(result.isError, false);
    assert.match(textOf(result), /stdout:\na\*b\n/);
  });

  it("keeps argument boundaries: spaces and quotes arrive inside one element", async () => {
    const { ctx } = workspace("argv-boundaries");
    const result = await call(
      {
        argv: ["printf", "%s,", "a b", 'c"d', "e"],
        timeout_ms: 10_000,
      },
      ctx,
    );
    assert.equal(result.isError, false);
    assert.match(textOf(result), /stdout:\na b,c"d,e,/);
  });

  it("runs in the session cwd by default and in an explicit cwd when given", async () => {
    const { dir, ctx } = workspace("cwd");
    mkdirSync(join(dir, "sub"));
    const plain = await call({ argv: ["pwd"], timeout_ms: 10_000 }, ctx);
    assert.equal(plain.details.cwd, dir);
    assert.match(textOf(plain), new RegExp(`stdout:\\n${dir}\\n`));
    const explicit = await call(
      { argv: ["pwd"], cwd: "sub", timeout_ms: 10_000 },
      ctx,
    );
    assert.match(textOf(explicit), new RegExp(`stdout:\\n${join(dir, "sub")}\\n`));
  });

  it("merges env over the session environment", async () => {
    const { ctx } = workspace("env");
    const result = await call(
      {
        argv: nodeCode(
          'process.stdout.write(process.env.RUN_FIXTURE ?? "unset")',
        ),
        env: { RUN_FIXTURE: "yes" },
        timeout_ms: 10_000,
      },
      ctx,
    );
    assert.match(textOf(result), /stdout:\nyes/);
  });

  it("kills a program that outlives timeout_ms and says so", async () => {
    const { ctx } = workspace("timeout");
    const startedAt = Date.now();
    const result = await call(
      {
        argv: nodeCode("setTimeout(() => undefined, 60000)"),
        timeout_ms: 300,
      },
      ctx,
    );
    assert.equal(result.isError, true);
    assert.equal(result.details.timed_out, true);
    assert.match(textOf(result), /timed out after 300ms: killed/);
    assert.ok(Date.now() - startedAt < 10_000, "the call returned promptly");
  });

  it("states a missing cwd instead of throwing", async () => {
    const { ctx } = workspace("missing-cwd");
    const result = await call(
      { argv: ["pwd"], cwd: "not-there", timeout_ms: 10_000 },
      ctx,
    );
    assert.equal(result.isError, true);
    assert.equal(result.details.refused, "cwd");
    assert.match(textOf(result), /does not exist/);
  });

  it("reports a program that cannot be spawned, with no invented exit code", async () => {
    const { ctx } = workspace("missing-program");
    const result = await call(
      { argv: ["definitely-not-a-program-xyz"], timeout_ms: 10_000 },
      ctx,
    );
    assert.equal(result.isError, true);
    assert.equal(result.details.exit_code, null);
    assert.match(String(result.details.spawn_error), /ENOENT/);
    assert.match(textOf(result), /could not start definitely-not-a-program-xyz/);
  });

  it("bounds a stream, keeps head and tail, and writes the full text to disk", async () => {
    const { ctx } = workspace("truncate");
    const result = await call(
      {
        argv: nodeCode('process.stdout.write("x".repeat(200000))'),
        max_output_bytes: 1024,
        timeout_ms: 10_000,
      },
      ctx,
    );
    assert.equal(result.isError, false);
    assert.equal(result.details.stdout.bytes, 200_000);
    assert.equal(result.details.stdout.truncated, true);
    assert.ok(result.details.stdout.dropped_bytes > 190_000);
    assert.match(textOf(result), /bytes omitted/);
    const path = result.details.stdout.full_text_path;
    assert.ok(path, "the full text path is named");
    assert.equal(readFileSync(path, "utf8").length, 200_000);
    assert.equal(result.details.stderr.truncated, false);
    assert.equal(result.details.stderr.full_text_path, undefined);
    const body = textOf(result);
    assert.ok(body.includes(`full text: ${path}.`), "the marker names the full text file");
    assert.ok(body.includes(`grep -n PATTERN ${path}`), "the marker gives the grep hint");
    assert.ok(body.includes(`sed -n 'START,ENDp' ${path}`), "the marker gives the sed hint");
  });
});

describe("run: bounded output shaping", () => {
  it("keeps one third of the cap as head and two thirds as tail on a line-boundary file", () => {
    const dir = join(ROOT, `split-${seq++}`);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "lines.txt");
    const lines = Array.from(
      { length: 1000 },
      (_, index) => `line-${String(index).padStart(4, "0")}\n`,
    ).join("");
    writeFileSync(file, lines);
    const fullPath = join(dir, "full.txt");
    writeFileSync(fullPath, lines);
    const cap = 3000;
    const stream = boundStream(file, cap, fullPath);
    assert.equal(stream.truncated, true);
    assert.equal(stream.bytes, statSync(file).size);
    const markerAt = stream.text.indexOf("\n[... ");
    const markerEnd = stream.text.indexOf("]\n", markerAt);
    assert.ok(markerAt > 0 && markerEnd > markerAt, "the marker separates head and tail");
    const head = stream.text.slice(0, markerAt);
    const tail = stream.text.slice(markerEnd + 2);
    assert.equal(Buffer.byteLength(head), Math.floor(cap / 3));
    assert.equal(Buffer.byteLength(tail), cap - Math.floor(cap / 3));
    assert.ok(head.startsWith("line-0000\n") && head.endsWith("line-0099\n"));
    assert.ok(tail.startsWith("line-0800\n") && tail.endsWith("line-0999\n"));
    assert.equal(stream.shownBytes, Buffer.byteLength(head) + Buffer.byteLength(tail));
    assert.equal(stream.shownBytes + stream.droppedBytes, stream.bytes);
  });

  it("collapses carriage-return progress rewrites to their last state and keeps real byte counts", () => {
    const dir = join(ROOT, `cr-small-${seq++}`);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "progress.txt");
    const raw = "load 10%\rload 55%\rload 100%\nready\n";
    writeFileSync(file, raw);
    const stream = boundStream(file, 1024);
    assert.equal(stream.truncated, false);
    assert.equal(stream.text, "load 100%\nready\n");
    assert.equal(stream.bytes, statSync(file).size);
    assert.equal(stream.shownBytes, Buffer.byteLength(raw));
    assert.equal(stream.droppedBytes, 0);
  });

  it("collapses progress lines inside a truncated stream while byte counts stay the file's", () => {
    const dir = join(ROOT, `cr-cut-${seq++}`);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "progress.log");
    const raw =
      "build 10%\rbuild 45%\rbuild 100%\n" +
      "x".repeat(400) +
      "\n" +
      "m".repeat(4000) +
      "\n" +
      "y".repeat(400) +
      "\ndeploy 20%\rdeploy 80%\rdeploy done\n";
    writeFileSync(file, raw);
    const fullPath = join(dir, "full.log");
    writeFileSync(fullPath, raw);
    const stream = boundStream(file, 600, fullPath);
    assert.equal(stream.truncated, true);
    assert.equal(stream.bytes, statSync(file).size);
    assert.equal(stream.shownBytes + stream.droppedBytes, stream.bytes);
    assert.ok(!stream.text.includes("\r"), "no carriage return remains in the shown text");
    assert.ok(stream.text.includes("build 100%"));
    assert.ok(!stream.text.includes("build 45%"));
    assert.ok(stream.text.includes("deploy done"));
    assert.ok(!stream.text.includes("deploy 80%"));
  });

  it("names the full text path and the grep and sed hint in the omission marker", () => {
    const dir = join(ROOT, `marker-${seq++}`);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "stream.log");
    const fullPath = join(dir, "full.log");
    const raw = "a".repeat(3000);
    writeFileSync(file, raw);
    writeFileSync(fullPath, raw);
    const stream = boundStream(file, 1024, fullPath);
    assert.match(stream.text, /\[\.\.\. \d+ bytes omitted; full text: /);
    assert.ok(stream.text.includes(`full text: ${fullPath}.`));
    assert.ok(stream.text.includes(`grep -n PATTERN ${fullPath}`));
    assert.ok(stream.text.includes(`sed -n 'START,ENDp' ${fullPath}`));
    assert.equal(readFileSync(fullPath, "utf8"), raw);
    const bare = boundStream(file, 1024);
    assert.match(bare.text, /\[\.\.\. \d+ bytes omitted \.\.\.\]/);
    assert.ok(!bare.text.includes("grep -n"));
    assert.equal(bare.fullTextPath, undefined);
  });
});

describe("run: slow-call note", () => {
  it("formats the took note from 30 seconds up without sleeping", () => {
    assert.equal(formatTookNote(0), undefined);
    assert.equal(formatTookNote(29_999), undefined);
    assert.equal(formatTookNote(30_000), "[took 30.0s]");
    assert.equal(formatTookNote(45_500), "[took 45.5s]");
    assert.equal(formatTookNote(59_999), "[took 59.9s]");
    assert.equal(formatTookNote(60_000), "[took 1m00s]");
    assert.equal(formatTookNote(90_000), "[took 1m30s]");
    assert.equal(formatTookNote(125_000), "[took 2m05s]");
  });

  it("appends the took note to the status line only past the threshold", () => {
    const params = { argv: ["node", "-v"], cwd: "work", timeout_ms: 120_000 };
    const capture = {
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
      durationMs: 31_250,
      cwd: "/tmp/work",
      argv: ["node", "-v"],
      stdoutPath: "/tmp/stdout",
      stderrPath: "/tmp/stderr",
      stdoutBytes: 0,
      stderrBytes: 0,
    };
    assert.equal(
      statusLine(params, { ...capture, durationMs: 29_999 }),
      "exit 0 · 29999ms · cwd /tmp/work",
    );
    assert.equal(
      statusLine(params, capture),
      "exit 0 · 31250ms · cwd /tmp/work · [took 31.2s]",
    );
  });
});

describe("run: the error flag, read once for every argv tool", () => {
  it("names the failure when the tool could not return a status", async () => {
    const { ctx } = workspace("tool-failure");
    const cases = [
      {
        label: "a refused argv",
        params: { argv: ["sh", "-c", "echo hi"], timeout_ms: 10_000 },
        message: /refused: .*command string/,
        detail: (details) => assert.equal(details.refused, "shell-string"),
      },
      {
        label: "a binary that is not installed",
        params: { argv: ["definitely-not-a-program-xyz"], timeout_ms: 10_000 },
        message: /could not start definitely-not-a-program-xyz: ENOENT/,
        detail: (details) => assert.match(String(details.spawn_error), /ENOENT/),
      },
      {
        label: "a timeout",
        params: { argv: nodeCode("setTimeout(() => undefined, 60000)"), timeout_ms: 300 },
        message: /timed out after 300ms: killed/,
        detail: (details) => assert.equal(details.timed_out, true),
      },
    ];
    for (const one of cases) {
      const result = await call(one.params, ctx);
      assert.equal(result.isError, true, one.label);
      assert.match(textOf(result), one.message, one.label);
      one.detail(result.details);
    }
  });
});

describe("run: refusals (each fixture reddens when its rule is removed)", () => {
  it("refuses each shell operator, naming it and the element", async () => {
    const { ctx } = workspace("metachar");
    for (const operator of ["|", "&&", ";", "`", "$("]) {
      const result = await call(
        { argv: ["echo", `a${operator}b`], timeout_ms: 10_000 },
        ctx,
      );
      assert.equal(result.isError, true, operator);
      assert.equal(result.details.refused, "metacharacter", operator);
      assert.ok(
        textOf(result).includes(`"${operator}"`),
        `the message names ${operator}`,
      );
      assert.ok(textOf(result).includes("never through a shell"));
    }
  });

  it("refuses a shell asked to run a command string", async () => {
    const { ctx } = workspace("shell-string");
    const result = await call(
      { argv: ["sh", "-c", "echo hi"], timeout_ms: 10_000 },
      ctx,
    );
    assert.equal(result.isError, true);
    assert.equal(result.details.refused, "shell-string");
    assert.match(textOf(result), /command string/);
  });

  it("refuses a glob-shaped path argument and points at find and codemode", async () => {
    const { ctx } = workspace("glob-refusal");
    const result = await call(
      { argv: ["ls", "*.md"], timeout_ms: 10_000 },
      ctx,
    );
    assert.equal(result.isError, true);
    assert.equal(result.details.refused, "glob");
    assert.match(textOf(result), /does not expand globs/);
    // Both ways forward must be named: a refusal that only says "no" costs the
    // caller the next turn too.
    assert.match(textOf(result), /find/);
    assert.match(textOf(result), /codemode/);
  });

  it("refuses a missing timeout, because no call may hang a session", async () => {
    const { ctx } = workspace("no-timeout");
    const result = await call({ argv: ["pwd"] }, ctx);
    assert.equal(result.isError, true);
    assert.equal(result.details.refused, "timeout");
    assert.match(textOf(result), /timeout_ms is required/);
  });

  it("refuses an empty argv and a blank element", async () => {
    const { ctx } = workspace("argv-shape");
    const empty = await call({ argv: [], timeout_ms: 1_000 }, ctx);
    assert.equal(empty.details.refused, "argv");
    const blank = await call({ argv: ["echo", ""], timeout_ms: 1_000 }, ctx);
    assert.equal(blank.details.refused, "argv");
  });

  it("refuses a destructive verb naming a path above the workspace", async () => {
    const { dir, ctx } = workspace("escape");
    const outside = join(ROOT, `outside-${seq++}.txt`);
    writeFileSync(outside, "keep\n");
    for (const argv of [
      ["rm", "../" + outside.split("/").pop()],
      ["rm", outside],
      ["mv", outside, "here.txt"],
      ["dd", `of=${outside}`],
      ["chmod", "644", outside],
      ["shred", outside],
      ["truncate", "-s", "0", outside],
    ]) {
      const result = await call({ argv, timeout_ms: 10_000 }, ctx);
      assert.equal(result.isError, true, argv.join(" "));
      assert.equal(result.details.refused, "destructive-escape", argv.join(" "));
      assert.ok(existsSync(outside), "the target was never touched");
    }
    assert.ok(dir);
  });

  it("runs a destructive verb whose path stays inside the workspace", async () => {
    const { dir, ctx } = workspace("inside");
    writeFileSync(join(dir, "gone.txt"), "x\n");
    const result = await call(
      { argv: ["rm", "gone.txt"], timeout_ms: 10_000 },
      ctx,
    );
    assert.equal(result.isError, false);
    assert.equal(existsSync(join(dir, "gone.txt")), false);
  });
});

describe("run: no shell", () => {
  it("never executes $(...) in an argument, and the sentinel is absent", async () => {
    const { ctx } = workspace("substitution");
    const sentinel = join(ROOT, `sentinel-${seq++}.txt`);
    const result = await call(
      {
        argv: ["echo", `$(touch ${sentinel})`],
        timeout_ms: 10_000,
      },
      ctx,
    );
    assert.equal(result.isError, true);
    assert.equal(result.details.refused, "metacharacter");
    assert.equal(existsSync(sentinel), false);
  });

  it("passes $(...) on stdin literally, so no shell interprets it", async () => {
    const { ctx } = workspace("stdin-substitution");
    const sentinel = join(ROOT, `sentinel-${seq++}.txt`);
    const result = await call(
      { argv: ["cat"], stdin: `$(touch ${sentinel})\n`, timeout_ms: 10_000 },
      ctx,
    );
    assert.equal(result.isError, false);
    assert.match(textOf(result), /stdout:\n\$\(touch /);
    assert.equal(existsSync(sentinel), false);
  });

  it("spawns with shell: false written out", () => {
    const compiled = readFileSync(
      new URL(
        "../../../dist/extensions/core/run-tool/run.js",
        import.meta.url,
      ),
      "utf8",
    );
    assert.match(compiled, /shell: false/);
    assert.equal(/shell: true/.test(compiled), false);
  });
});

describe("workspace guard", () => {
  it("catches a symlink inside the workspace that points outside it", () => {
    const root = join(ROOT, "guard-root");
    const outside = join(ROOT, "guard-outside");
    mkdirSync(root, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(root, "link"));
    const escape = findWorkspaceEscape({
      verbs: DESTRUCTIVE_VERBS,
      argv: ["rm", "link"],
      cwd: root,
      workspaceRoot: root,
    });
    assert.ok(escape);
    assert.equal(escape.resolved, outside);
  });

  it("treats the workspace root itself as an escape", () => {
    const root = join(ROOT, "guard-self");
    mkdirSync(root, { recursive: true });
    const escape = findWorkspaceEscape({
      verbs: DESTRUCTIVE_VERBS,
      argv: ["rm", "."],
      cwd: root,
      workspaceRoot: root,
    });
    assert.ok(escape);
    assert.equal(isBelow(root, root), false);
  });

  it("reads path candidates positionally and from key=value", () => {
    assert.deepEqual(pathCandidates(["dd", "if=/a", "of=/b", "bs=1M", "-f"]), [
      { argument: "if=/a", path: "/a" },
      { argument: "of=/b", path: "/b" },
      { argument: "bs=1M", path: "1M" },
    ]);
  });

  it("leaves a non-destructive program alone", () => {
    const root = join(ROOT, "guard-pass");
    mkdirSync(root, { recursive: true });
    assert.equal(
      findWorkspaceEscape({
        verbs: DESTRUCTIVE_VERBS,
        argv: ["cat", "/etc/hosts"],
        cwd: root,
        workspaceRoot: root,
      }),
      null,
    );
  });
});

describe("run: request surface", () => {
  it("declares the tool name and requires timeout_ms in the schema", () => {
    assert.equal(tool.name, "run");
    assert.ok(tool.parameters.required.includes("argv"));
    assert.ok(tool.parameters.required.includes("timeout_ms"));
  });

  it("treats only a star at a path-segment boundary as a glob", () => {
    for (const glob of ["*", "*.md", "src/*", "a/*/b", "build-*"]) {
      assert.equal(isGlobExpression(glob), true, glob);
    }
    for (const pattern of ["--include=*.ts", "s/a.*/x/", "a*b"]) {
      assert.equal(isGlobExpression(pattern), false, pattern);
    }
  });

  it("executes the same request through the core that the handler calls", async () => {
    const { ctx } = workspace("core");
    const refusal = findRefusal(
      { argv: ["pwd"], timeout_ms: 10_000 },
      { cwd: ctx.cwd, workspaceRoot: ctx.cwd },
    );
    assert.equal(refusal, null);
    const capture = await executeArgv(
      { argv: ["printf", "%s", "ok"], timeout_ms: 10_000 },
      { cwd: ctx.cwd, workspaceRoot: ctx.cwd },
    );
    assert.equal(capture.exitCode, 0);
    assert.equal(readFileSync(capture.stdoutPath, "utf8"), "ok");
  });
});
