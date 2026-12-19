/**
 * Fixture: pi's read, edit and write tools, shaped for the model.
 *
 * Contract pinned here:
 *
 *   1. Parity control - the same read, edit and write calls through pi's own
 *      definitions and through the wrappers produce identical text (text
 *      file read) and identical file content. This is the arm that fails if a
 *      wrapper changes something it should not.
 *   2. A read of an image names the path the caller wrote (`Image <path> [`)
 *      and keeps the image content part.
 *   3. An edit result reports the replacement count and the changed lines;
 *      a long diff is cut at 3000 characters with the remainder named.
 *   4. A write result reports the line and byte counts, including a trailing
 *      newline and an empty file.
 *   5. Aliases reach the canonical key on read, edit, write, bash and run.
 *   6. Conflicting alias and canonical values are refused, naming both.
 *   7. A missing or unknown argument names every parameter of the tool,
 *      through `prepareArguments` then pi's validator.
 *   8. A failed edit keeps pi's error text and `isError`.
 *
 * Run: node test/runtime/core/test-file-tool-shape.mjs
 * (built first: npm run build; this fixture reads dist, not src)
 */

import { after, describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Pin the persistent tree before the dist imports: braid-settings resolves its
// paths from HOME at module-eval time.
const FAKE_HOME = mkdtempSync(join(tmpdir(), "fts-home-"));
const FAKE_BRAID = mkdtempSync(join(tmpdir(), "fts-braid-"));
process.env.HOME = FAKE_HOME;
process.env.BRAID_HOME = FAKE_BRAID;
mkdirSync(join(FAKE_HOME, ".pi", "agent"), { recursive: true });

const ROOT = mkdtempSync(join(tmpdir(), "file-tool-shape-fixture-"));

const {
  createReadToolDefinition,
  createEditToolDefinition,
  createWriteToolDefinition,
} = await import("@earendil-works/pi-coding-agent");
const { validateToolArguments } = await import("@earendil-works/pi-ai");
const {
  createShapedReadTool,
  createShapedEditTool,
  createShapedWriteTool,
  default: fileToolShapeExtension,
} = await import("../../../dist/extensions/core/file-tool-shape/index.js");
const { createBashCwdTool } = await import("../../../dist/extensions/core/bash-cwd/index.js");
const { createRunTool } = await import("../../../dist/extensions/core/run-tool/index.js");
const argumentAliases = await import("../../../dist/lib/utils/argument-aliases.js");

const shapedRead = createShapedReadTool();
const shapedEdit = createShapedEditTool();
const shapedWrite = createShapedWriteTool();
const piRead = createReadToolDefinition(ROOT);
const piEdit = createEditToolDefinition(ROOT);
const piWrite = createWriteToolDefinition(ROOT);
const bashTool = createBashCwdTool({ defaultTimeoutSeconds: 300, graceMs: 200 });
const runDefinition = createRunTool();

// A valid 1x1 PNG, small enough to read without a resize.
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

let seq = 0;

/** A fresh workspace directory and the context a tool handler reads. */
function workspace(name) {
  const dir = join(ROOT, `${name}-${seq++}`);
  mkdirSync(dir, { recursive: true });
  const sessionId = `fts-fixture-${name}-${seq}`;
  const ctx = {
    cwd: dir,
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => undefined,
    },
  };
  return { dir, ctx };
}

function textOf(result) {
  return result.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

/** The path a model's arguments take in pi: prepareArguments, then validation. */
function preparedCall(tool, args) {
  const prepared = tool.prepareArguments ? tool.prepareArguments(args) : args;
  const validated = validateToolArguments(tool, { name: tool.name, arguments: prepared });
  return validated;
}

async function call(tool, ctx, args) {
  const validated = preparedCall(tool, args);
  return tool.execute("call-file-tool-shape-fixture", validated, undefined, undefined, ctx);
}

/** The refusal message a model would read through pi's real argument path. */
function refusal(tool, args) {
  try {
    preparedCall(tool, args);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Run a call through pi's pipeline, turning a throw into the error result pi builds. */
async function invoke(tool, ctx, args) {
  try {
    return await call(tool, ctx, args);
  } catch (error) {
    return {
      content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
      details: {},
      isError: true,
    };
  }
}

after(() => {
  rmSync(ROOT, { recursive: true, force: true });
  rmSync(FAKE_HOME, { recursive: true, force: true });
  rmSync(FAKE_BRAID, { recursive: true, force: true });
});

describe("file-tool-shape", () => {
  it("registers read, edit and write", () => {
    const registered = [];
    fileToolShapeExtension({
      registerTool: (tool) => registered.push(tool),
      on: () => () => {},
    });
    assert.deepEqual(
      registered.map((tool) => tool.name).sort(),
      ["edit", "read", "write"],
    );
  });

  it("parity control: a text-file read matches pi's text and metadata", async () => {
    const { dir, ctx } = workspace("parity-read");
    const file = join(dir, "note.txt");
    writeFileSync(file, "line one\nline two\nline three\n");
    const expected = await piRead.execute("call", { path: file }, undefined, undefined, ctx);
    const actual = await call(shapedRead, ctx, { path: file });
    assert.equal(textOf(actual), textOf(expected), "text is pi's");
    assert.deepEqual(actual.content, expected.content);
    assert.deepEqual(actual.details, expected.details);
    assert.deepEqual(actual.structuredContent, expected.structuredContent);
    assert.equal(actual.isError, expected.isError);
  });

  it("parity control: edit and write leave pi's file content", async () => {
    const { dir, ctx } = workspace("parity-content");
    const base = "one\ntwo\nthree\n";
    const piEdited = join(dir, "pi-edited.txt");
    const shapedEdited = join(dir, "shaped-edited.txt");
    writeFileSync(piEdited, base);
    writeFileSync(shapedEdited, base);
    await piEdit.execute(
      "call",
      { path: piEdited, edits: [{ oldText: "two", newText: "TWO" }] },
      undefined,
      undefined,
      ctx,
    );
    await call(shapedEdit, ctx, { path: shapedEdited, edits: [{ oldText: "two", newText: "TWO" }] });
    assert.equal(
      readFileSync(shapedEdited, "utf-8"),
      readFileSync(piEdited, "utf-8"),
      "the edit wrote pi's bytes",
    );

    const content = "alpha\nbeta\n";
    const piWritten = join(dir, "pi-write.txt");
    const shapedWritten = join(dir, "shaped-write.txt");
    await piWrite.execute("call", { path: piWritten, content }, undefined, undefined, ctx);
    await call(shapedWrite, ctx, { path: shapedWritten, content });
    assert.equal(
      readFileSync(shapedWritten, "utf-8"),
      readFileSync(piWritten, "utf-8"),
      "the write wrote pi's bytes",
    );
  });

  it("read image: names the path the caller wrote and keeps the image part", async () => {
    const { dir, ctx } = workspace("image");
    writeFileSync(join(dir, "dot.png"), PNG_1X1);
    const result = await call(shapedRead, ctx, { path: "dot.png" });
    const text = result.content.find((block) => block.type === "text");
    assert.ok(text, "a text part is present");
    assert.ok(text.text.startsWith("Image dot.png ["), `text names the path: ${text.text}`);
    assert.match(text.text, /\[image\/png\]/, "the mime type stays in the text");
    assert.ok(
      result.content.some((block) => block.type === "image"),
      "the image content part is still present",
    );
  });

  it("edit: reports the replacement count and the changed lines", async () => {
    const { dir, ctx } = workspace("edit-text");
    const file = join(dir, "edit.txt");
    writeFileSync(file, "alpha\nbeta\ngamma\ndelta\n");
    const result = await call(shapedEdit, ctx, {
      path: file,
      edits: [
        { oldText: "alpha", newText: "ALPHA" },
        { oldText: "delta", newText: "DELTA" },
      ],
    });
    const text = textOf(result);
    assert.ok(
      text.startsWith(`Edited ${file} (2 replacements). Changed lines (- old, + new):`),
      `header names path and count: ${text}`,
    );
    const lines = text.split("\n").slice(1);
    assert.ok(
      lines.some((line) => line.startsWith("-") && line.includes("alpha")),
      "old line carries -",
    );
    assert.ok(
      lines.some((line) => line.startsWith("+") && line.includes("ALPHA")),
      "new line carries +",
    );
    assert.ok(
      lines.some((line) => line.startsWith("-") && line.includes("delta")),
      "second old line carries -",
    );
    assert.ok(
      lines.some((line) => line.startsWith("+") && line.includes("DELTA")),
      "second new line carries +",
    );
  });

  it("edit: cuts a long diff at 3000 characters and names the remainder", async () => {
    const piWs = workspace("edit-long-pi");
    const shapedWs = workspace("edit-long-shaped");
    const oldText = Array.from({ length: 60 }, (_, i) => `old line ${i} ${"x".repeat(40)}`).join("\n");
    const newText = Array.from({ length: 60 }, (_, i) => `new line ${i} ${"y".repeat(40)}`).join("\n");
    writeFileSync(join(piWs.dir, "long.txt"), `${oldText}\n`);
    writeFileSync(join(shapedWs.dir, "long.txt"), `${oldText}\n`);
    const piResult = await piEdit.execute(
      "call",
      { path: "long.txt", edits: [{ oldText, newText }] },
      undefined,
      undefined,
      piWs.ctx,
    );
    const rawDiff = piResult.details.diff;
    assert.ok(rawDiff.length > 3000, `the raw diff is long enough (${rawDiff.length})`);
    const result = await call(shapedEdit, shapedWs.ctx, {
      path: "long.txt",
      edits: [{ oldText, newText }],
    });
    const text = textOf(result);
    const prefix = `Edited long.txt (1 replacements). Changed lines (- old, + new):\n${rawDiff.slice(0, 3000)}`;
    assert.ok(text.startsWith(prefix), "the diff is shown up to 3000 characters");
    assert.ok(
      text.endsWith(`\n[diff cut after 3000 characters; ${rawDiff.length - 3000} more]`),
      `the marker names the remainder: ${text.slice(-120)}`,
    );
  });

  it("write: reports line and byte counts, trailing newline and empty included", async () => {
    const { dir, ctx } = workspace("write-counts");
    const trailing = join(dir, "trailing.txt");
    const withNewline = await call(shapedWrite, ctx, { path: trailing, content: "hello\nworld\n" });
    assert.equal(textOf(withNewline), `Wrote ${trailing} (2 lines, 12 bytes)`);
    assert.equal(readFileSync(trailing, "utf-8"), "hello\nworld\n");

    const oneLine = join(dir, "one.txt");
    const withoutNewline = await call(shapedWrite, ctx, { path: oneLine, content: "one line" });
    assert.equal(textOf(withoutNewline), `Wrote ${oneLine} (1 lines, 8 bytes)`);

    const empty = join(dir, "empty.txt");
    const zero = await call(shapedWrite, ctx, { path: empty, content: "" });
    assert.equal(textOf(zero), `Wrote ${empty} (0 lines, 0 bytes)`);
    assert.equal(readFileSync(empty, "utf-8"), "");
  });

  it("aliases: every wrapped tool reaches its canonical key", async () => {
    const { dir, ctx } = workspace("aliases");

    const textFile = join(dir, "alias.txt");
    writeFileSync(textFile, "alpha\nbeta\ngamma\n");
    const readResult = await call(shapedRead, ctx, { file_path: textFile });
    assert.equal(textOf(readResult), "alpha\nbeta\ngamma\n");

    const sliceResult = await call(shapedRead, ctx, {
      file_path: textFile,
      start_line: "2",
      lines: "1",
    });
    const slice = textOf(sliceResult);
    assert.ok(slice.includes("beta"), `start_line/lines select the second line: ${slice}`);
    assert.ok(!slice.includes("alpha") && !slice.includes("gamma"), "sibling lines are excluded");

    const editedTop = join(dir, "edit-top.txt");
    writeFileSync(editedTop, "alpha\n");
    await call(shapedEdit, ctx, {
      file_path: editedTop,
      old_string: "alpha",
      new_string: "ALPHA",
    });
    assert.equal(readFileSync(editedTop, "utf-8"), "ALPHA\n");

    const editedNested = join(dir, "edit-nested.txt");
    writeFileSync(editedNested, "alpha\nbeta\n");
    await call(shapedEdit, ctx, {
      file_path: editedNested,
      edits: [{ old_string: "beta", new_string: "BETA" }],
    });
    assert.equal(readFileSync(editedNested, "utf-8"), "alpha\nBETA\n");

    const written = join(dir, "write-alias.txt");
    const writeResult = await call(shapedWrite, ctx, {
      file_path: written,
      contents: "aliased\n",
    });
    assert.equal(textOf(writeResult), `Wrote ${written} (1 lines, 8 bytes)`);
    assert.equal(readFileSync(written, "utf-8"), "aliased\n");

    const bashPrepared = bashTool.prepareArguments({
      cmd: "echo alias-ok",
      timeout_seconds: "5",
    });
    assert.equal(bashPrepared.command, "echo alias-ok");
    assert.equal(bashPrepared.timeout, 5);
    assert.equal(
      bashTool.prepareArguments({ cmd: "pwd", working_directory: dir }).cwd,
      dir,
      "working_directory reaches cwd",
    );
    const bashResult = await call(bashTool, ctx, { cmd: "echo alias-ok", timeout_seconds: "5" });
    assert.notEqual(bashResult.isError, true, textOf(bashResult));
    assert.match(textOf(bashResult), /alias-ok/);

    const runPrepared = runDefinition.prepareArguments({
      argv: ["node", "--version"],
      timeoutMs: "30000",
    });
    assert.equal(runPrepared.timeout_ms, 30000);
    const runResult = await call(runDefinition, ctx, {
      argv: ["node", "--version"],
      timeoutMs: "30000",
    });
    assert.notEqual(runResult.isError, true, textOf(runResult));
    assert.match(textOf(runResult), /exit 0/);
  });

  it("aliases: conflicting alias and canonical values are refused, naming both", async () => {
    const { dir, ctx } = workspace("conflict");
    const a = join(dir, "a.txt");
    const b = join(dir, "b.txt");
    writeFileSync(a, "a\n");
    writeFileSync(b, "b\n");

    const message = refusal(shapedRead, { path: a, file_path: b });
    assert.equal(
      message,
      "read: both file_path and path were given with different values; pass only path",
    );

    const writeMessage = refusal(shapedWrite, { path: a, contents: "x", content: "y" });
    assert.equal(
      writeMessage,
      "write: both contents and content were given with different values; pass only content",
    );

    const input = { file_path: a };
    const prepared = shapedRead.prepareArguments(input);
    assert.deepEqual(input, { file_path: a }, "the caller's object is untouched");
    assert.equal(prepared.path, a);
    assert.ok(!("file_path" in prepared), "the alias is dropped from the prepared object");

    const equal = await call(shapedRead, ctx, { path: a, file_path: a });
    assert.equal(textOf(equal), "a\n", "equal values are accepted");
  });

  it("aliases: the table keeps units and keeps numeric coercion narrow", () => {
    const { toNumber, applyAliases, RUN_ALIASES, BASH_ALIASES, READ_ALIASES } = argumentAliases;
    assert.equal(toNumber("5"), 5);
    assert.equal(toNumber("1.5"), 1.5);
    assert.equal(toNumber("-1"), "-1");
    assert.equal(toNumber(" 5"), " 5");
    assert.equal(applyAliases("x", "not-an-object", RUN_ALIASES), "not-an-object");
    assert.ok(
      !Object.keys(RUN_ALIASES).some((key) => /sec|second/i.test(key)),
      "run takes milliseconds and has no seconds spelling",
    );
    assert.equal(RUN_ALIASES.timeoutMs, "timeout_ms");
    assert.equal(BASH_ALIASES.timeout_seconds, "timeout");
    assert.equal(READ_ALIASES.start_line, "offset");
  });

  it("loud errors: missing and unknown arguments name every parameter", () => {
    const cases = [
      { tool: shapedRead, args: {}, key: "path", kind: "required" },
      { tool: shapedRead, args: { path: "x", bogus: true }, key: "bogus", kind: "unknown" },
      { tool: shapedWrite, args: { path: "x" }, key: "content", kind: "required" },
      {
        tool: shapedEdit,
        args: { path: "x", edits: [], bogus: true },
        key: "bogus",
        kind: "unknown",
      },
      { tool: bashTool, args: { command: "echo hi", bogus: 1 }, key: "bogus", kind: "unknown" },
      { tool: runDefinition, args: { argv: ["node", "-v"] }, key: "timeout_ms", kind: "required" },
    ];
    for (const item of cases) {
      const message = refusal(item.tool, item.args);
      assert.ok(message, `${item.tool.name} refused a ${item.kind} argument`);
      assert.match(message, /Parameters: /, `${item.tool.name} message carries the parameter list`);
      for (const name of Object.keys(item.tool.parameters.properties)) {
        assert.ok(
          message.includes(`${name}:`),
          `${item.tool.name} refusal names parameter "${name}": ${message}`,
        );
      }
      assert.ok(message.includes(item.key), `${item.tool.name} refusal names "${item.key}"`);
      if (item.kind === "required") assert.match(message, /required/i);
    }
  });

  it("error results: a failed edit keeps pi's error text and isError", async () => {
    const piWs = workspace("edit-error-pi");
    const shapedWs = workspace("edit-error-shaped");
    writeFileSync(join(piWs.dir, "error.txt"), "alpha\n");
    writeFileSync(join(shapedWs.dir, "error.txt"), "alpha\n");
    const piResult = await invoke(piEdit, piWs.ctx, {
      path: "error.txt",
      edits: [{ oldText: "missing", newText: "x" }],
    });
    const shapedResult = await invoke(shapedEdit, shapedWs.ctx, {
      path: "error.txt",
      edits: [{ oldText: "missing", newText: "x" }],
    });
    assert.equal(piResult.isError, true);
    assert.equal(shapedResult.isError, true);
    assert.equal(textOf(shapedResult), textOf(piResult), "a failed edit keeps pi's error text");
    assert.ok(!textOf(shapedResult).includes("Edited"), "an error result is not reshaped");
    assert.equal(readFileSync(join(shapedWs.dir, "error.txt"), "utf-8"), "alpha\n");
  });
});
