/**
 * Fixture: the `rlm` tool - a script over declared source files with byte
 * paging, host-side search and budgeted leaf model calls.
 *
 * The contract this pins, case by case:
 *
 *   1. hello: a script returns a value, the header says `Script completed`, and
 *      `details.calls` carries one row per host call;
 *   2. no capability: the VM has no tools, no require, no fetch, no process and
 *      no models, so its only reach is the host's globals;
 *   3. sources: a directory walk lists files with their sizes, a binary file and
 *      a symlink leaving the root are skipped by name, and the source cap
 *      reports truncation;
 *   4. pages: byte paging over Cyrillic and emoji text with small pages rebuilds
 *      the file exactly, the last page says eof, a limit above the cap is
 *      refused by name, and the page after max_pages is refused naming the
 *      budget;
 *   5. roots: a `..` escape, an absolute path outside the root and a symlink out
 *      of it are each refused by name, while the same kind of path inside the
 *      root reads;
 *   6. search: hits carry path, line and window across two files, the limit
 *      stops the scan, case_insensitive matches, and a scan budget smaller than
 *      one file reports truncation and names the file;
 *   7. leaf, through an injected caller: the host passes the question and the
 *      joined items (and never a tools argument), a JSON answer is parsed into
 *      `json`, the budget falls by the reported usage, the call after
 *      max_leaf_calls rejects naming the budget, and a call whose estimate
 *      exceeds the remaining tokens rejects before the fake is reached;
 *   8. deadline: a spinning script fails with a timeout inside its bound, and
 *      the @options line's timeout_ms overrides the tool parameter;
 *   9. memory: with a small injected limit a script that allocates past it
 *      fails with an out-of-memory error inside the script, and the host and a
 *      later call are unaffected;
 *  10. slot pool: with a short injected wait bound, a second concurrent call
 *      fails naming the held slot, and a later call runs;
 *  11. registration: the manifest row is disabledByDefault and the extension
 *      registers exactly one tool named `rlm`;
 *  12. corpus proof: one search over the real corpus index and one paged read
 *      of the largest real session file, skipped with a named reason when the
 *      machine has no corpus (never a silent pass), and no leaf calls.
 *
 * Run: node test/runtime/core/test-codemode-rlm.mjs
 * (built first: npm run build; this fixture reads dist, not src)
 */

import { after, describe, it } from "node:test";
import { strict as assert } from "node:assert";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  closeSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const { createRlmTool } = await import("../../../dist/extensions/core/codemode-rlm/index.js");
const { default: codemodeRlmExtension } = await import(
  "../../../dist/extensions/core/codemode-rlm/index.js"
);
const { MAX_SOURCES } = await import("../../../dist/extensions/core/codemode-rlm/limits.js");
const { MANIFEST } = await import("../../../dist/extensions/manifest.js");

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "codemode-rlm-fixture-")));
let seq = 0;

/** A fresh directory under the fixture root. */
function fixtureDir(name) {
  const dir = join(ROOT, `${name}-${seq++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** A session-shaped context: the tool reads its cwd, the leaf caller gets the rest. */
function sessionCtx(dir) {
  return { cwd: dir };
}

/**
 * Call the tool and split what a model would read: the header item, the body
 * item, and the two joined.
 */
async function run(tool, params, dir) {
  const result = await tool.execute("rlm-fixture-call", params, undefined, undefined, sessionCtx(dir));
  const texts = result.content.map((item) => item.text ?? "");
  return {
    result,
    header: texts[0] ?? "",
    body: texts[1] ?? "",
    text: texts.join("\n"),
    details: result.details,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

after(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

describe("codemode-rlm", () => {
  it("hello: a script returns a value, the header says completed, details carries the call rows", async () => {
    const dir = fixtureDir("hello");
    writeFileSync(join(dir, "hello.txt"), "hello rlm\nsecond line\n");
    const out = await run(
      createRlmTool(),
      {
        code:
          'const hits = await ctx.search("hello", { paths: ["hello.txt"] });\n' +
          "const budget = await ctx.budget();\n" +
          'return { hits: hits.hits.length, pages_left: budget.pages_left, note: "done" };',
        paths: ["hello.txt"],
        base_dir: dir,
      },
      dir,
    );
    assert.match(out.header, /^Script completed\nWall time [\d.]+ seconds\nOutput:\n$/);
    assert.equal(out.result.isError, undefined);
    assert.deepEqual(JSON.parse(out.body), { hits: 1, pages_left: 200, note: "done" });
    assert.equal(out.details.calls.length, 1);
    assert.equal(out.details.calls[0].kind, "search");
    assert.equal(out.details.calls[0].status, "ok");
    assert.ok(out.details.calls[0].bytes > 0, "the search row carries the bytes it scanned");
    assert.equal(out.details.ok, true);
    assert.equal(out.details.sources.count, 1);
    assert.equal(out.details.sources.bytes, 22);

    const { RLM_PRELUDE_LINE } = await import(
      "../../../dist/extensions/core/codemode-rlm/sandbox.js"
    );
    assert.equal(RLM_PRELUDE_LINE.includes("\n"), false, "the prelude is one line");
    const failing = await run(
      createRlmTool(),
      {
        code: 'const a = 1;\nconst b = 2;\nthrow new Error("line three");',
        paths: [],
        base_dir: dir,
      },
      dir,
    );
    assert.equal(failing.result.isError, true);
    assert.match(failing.text, /Script error:/);
    assert.match(failing.text, /codemode\.js:3:/, "the stack names the script's own line");
    const optionsFailing = await run(
      createRlmTool(),
      {
        code: '// @options: {"max_output_tokens": 500}\nthrow new Error("line two");',
        paths: [],
        base_dir: dir,
      },
      dir,
    );
    assert.match(
      optionsFailing.text,
      /codemode\.js:2:/,
      "an options line does not shift the stack's line numbers",
    );
  });

  it("no capability: the VM has no tools, require, fetch, process or models", async () => {
    const dir = fixtureDir("capability");
    const out = await run(
      createRlmTool(),
      {
        code:
          'const probe = (fn) => { try { return String(fn()); } catch (e) { return "threw: " + e.message; } };\n' +
          "return {" +
          " tools: Object.keys(tools).length," +
          ' bash: "bash" in tools,' +
          " bashType: probe(() => typeof tools.bash)," +
          " all: Object.keys(ALL_TOOLS).length," +
          " require: probe(() => typeof require)," +
          " fetch: probe(() => typeof fetch)," +
          " process: probe(() => typeof process)," +
          " models: probe(() => typeof models)," +
          " globals: Object.keys(rlm).sort()," +
          " ctxKeys: Object.keys(ctx).sort()," +
          " dated: typeof Date.now() }",
        paths: [],
        base_dir: dir,
      },
      dir,
    );
    const value = JSON.parse(out.body);
    assert.equal(value.tools, 0);
    assert.equal(value.bash, false, "no tool named bash is reachable");
    assert.match(value.bashType, /threw: tools\.bash does not exist/);
    assert.equal(value.all, 0, "ALL_TOOLS lists nothing");
    assert.equal(value.require, "undefined");
    assert.equal(value.fetch, "undefined");
    assert.equal(value.process, "undefined");
    assert.equal(value.models, "undefined");
    assert.equal(value.dated, "number");
    assert.deepEqual(value.globals, ["budget", "pages", "search", "sources", "sub"]);
    assert.deepEqual(value.ctxKeys, [
      "budget",
      "chunk",
      "filter",
      "map",
      "pages",
      "reduce",
      "search",
      "sources",
      "sub",
    ]);
  });

  it("sources: files and directories with sizes, a binary file skipped with a reason, the cap reported", async () => {
    const outer = fixtureDir("sources-outer");
    const dir = join(outer, "root");
    mkdirSync(join(dir, "tree", "sub"), { recursive: true });
    writeFileSync(join(dir, "tree", "a.txt"), "alpha\n");
    writeFileSync(join(dir, "tree", "b.txt"), "bravo bravo\n");
    writeFileSync(join(dir, "tree", "sub", "c.txt"), "charlie\n");
    writeFileSync(join(dir, "tree", "bin.dat"), Buffer.from([0x41, 0x00, 0x42]));
    writeFileSync(join(outer, "outside.txt"), "outside\n");
    symlinkSync(join(outer, "outside.txt"), join(dir, "tree", "leak.txt"));
    symlinkSync(join(dir, "tree", "sub"), join(dir, "tree", "loop"));

    const out = await run(
      createRlmTool(),
      { code: "return await ctx.sources();", paths: ["tree"], base_dir: dir },
      dir,
    );
    const value = JSON.parse(out.body);
    assert.deepEqual(
      value.sources.map((source) => source.path),
      ["tree/a.txt", "tree/b.txt", "tree/sub/c.txt"],
    );
    assert.equal(
      value.sources.find((source) => source.path === "tree/b.txt").bytes,
      12,
      "a source's bytes is its size on disk",
    );
    assert.equal(value.sources_truncated, false);
    const reasons = Object.fromEntries(value.skipped.map((row) => [row.path, row.reason]));
    assert.match(reasons["tree/bin.dat"], /NUL/);
    assert.match(reasons["tree/leak.txt"], /outside the root/);
    assert.match(reasons["tree/loop"], /symlink to a directory/);

    const capped = await run(
      createRlmTool({ maxSources: 2 }),
      {
        code: "const s = await ctx.sources(); return { count: s.sources.length, truncated: s.sources_truncated };",
        paths: ["tree"],
        base_dir: dir,
      },
      dir,
    );
    assert.deepEqual(JSON.parse(capped.body), { count: 2, truncated: true });
    assert.equal(MAX_SOURCES, 20000);
  });

  it("pages: byte paging over Cyrillic and emoji rebuilds the file, and both limits are refused by name", async () => {
    const dir = fixtureDir("pages");
    const text = "Привет, мир! 🚀 Ёлка — «ёж» tail\n".repeat(20);
    writeFileSync(join(dir, "unicode.txt"), text, "utf8");
    const tool = createRlmTool();

    const out = await run(
      tool,
      {
        code:
          'let offset = 0; let text = ""; let pages = 0; let eof = false;\n' +
          "for (;;) {\n" +
          '  const page = await ctx.pages("unicode.txt", { offset, limit: 24 });\n' +
          "  text += page.text; pages += 1;\n" +
          "  if (page.eof) { eof = true; break; }\n" +
          '  if (page.next_offset <= offset) throw new Error("no progress");\n' +
          "  offset = page.next_offset;\n" +
          "}\n" +
          "return { text, pages, eof };",
        paths: ["unicode.txt"],
        base_dir: dir,
        max_page_bytes: 24,
      },
      dir,
    );
    const value = JSON.parse(out.body);
    assert.equal(value.text, text, "concatenated pages reproduce the file exactly");
    assert.equal(value.eof, true);
    assert.ok(value.pages > 1, "the fixture needs more than one page to prove paging");
    assert.ok(!value.text.includes("\uFFFD"), "no page cuts a multi-byte character");
    assert.equal(
      out.details.calls.filter((row) => row.kind === "pages" && row.status === "ok").length,
      value.pages,
    );

    const refusals = await run(
      tool,
      {
        code:
          "const out = {};\n" +
          'try { await ctx.pages("unicode.txt", { limit: 9999 }); out.big = "accepted"; } catch (e) { out.big = e.message; }\n' +
          'try { await ctx.pages("unicode.txt", { offset: -1 }); out.offset = "accepted"; } catch (e) { out.offset = e.message; }\n' +
          "return out;",
        paths: ["unicode.txt"],
        base_dir: dir,
        max_page_bytes: 64,
      },
      dir,
    );
    const refused = JSON.parse(refusals.body);
    assert.match(refused.big, /pages limit 9999 is outside the bound: pages limit runs from 4 to 64/);
    assert.match(refused.offset, /pages offset -1 is outside the bound/);

    const spent = await run(
      tool,
      {
        code:
          "const messages = [];\n" +
          'for (let i = 0; i < 4; i++) {\n  try { await ctx.pages("unicode.txt", { offset: 0, limit: 8 }); }\n  catch (e) { messages.push(e.message); }\n}\n' +
          "return { messages, left: (await ctx.budget()).pages_left };",
        paths: ["unicode.txt"],
        base_dir: dir,
        max_pages: 3,
        max_page_bytes: 8,
      },
      dir,
    );
    const budget = JSON.parse(spent.body);
    assert.equal(budget.left, 0);
    assert.equal(budget.messages.length, 1);
    assert.match(budget.messages[0], /page budget is spent: max_pages 3/);
    assert.equal(
      spent.details.calls.filter((row) => row.status === "error").length,
      1,
      "the refused page leaves an error row",
    );
  });

  it("roots: paths outside the root are refused by name and the control inside it reads", async () => {
    const outer = fixtureDir("roots-outer");
    writeFileSync(join(outer, "outside.txt"), "outside secret\n");
    const root = join(outer, "root");
    mkdirSync(root);
    writeFileSync(join(root, "inside.txt"), "inside ok\n");
    symlinkSync(join(outer, "outside.txt"), join(root, "leak.txt"));
    const outsideAbs = join(outer, "outside.txt");
    const insideAbs = join(root, "inside.txt");
    const tool = createRlmTool();

    const out = await run(
      tool,
      {
        code:
          "const out = {};\n" +
          'const page = async (path) => { try { return (await ctx.pages(path)).text; } catch (e) { return "ERR: " + e.message; } };\n' +
          'out.control = await page("inside.txt");\n' +
          'out.parent = await page("../outside.txt");\n' +
          `out.absolute = await page(${JSON.stringify(outsideAbs)});\n` +
          'out.symlink = await page("leak.txt");\n' +
          `out.absoluteInside = await page(${JSON.stringify(insideAbs)});\n` +
          'try { await ctx.search("secret", { paths: ["../outside.txt"] }); out.search = "accepted"; } catch (e) { out.search = e.message; }\n' +
          "return out;",
        paths: ["inside.txt"],
        base_dir: root,
      },
      root,
    );
    const value = JSON.parse(out.body);
    assert.equal(value.control, "inside ok\n");
    assert.equal(value.absoluteInside, "inside ok\n");
    assert.match(value.parent, /escapes the root/);
    assert.match(value.absolute, /outside the root/);
    assert.match(value.symlink, /is a symlink to .*outside the root/);
    assert.match(value.search, /escapes the root/);
    assert.ok(!JSON.stringify(value).includes("outside secret"), "nothing outside the root is readable");

    const refused = await run(
      tool,
      { code: "return 1;", paths: ["../outside.txt"], base_dir: root },
      root,
    );
    assert.equal(refused.result.isError, true);
    assert.equal(refused.details.refused, "paths");
    assert.match(refused.text, /escapes the root/);
  });

  it("search: hits carry path, line and window, the limit stops the scan, case_insensitive matches, a small budget names the file", async () => {
    const dir = fixtureDir("search");
    const alpha = "first line\nthe needle sits here\nthird line\n";
    const beta = "Zebra crossing\nanother needle\n";
    writeFileSync(join(dir, "alpha.txt"), alpha);
    writeFileSync(join(dir, "beta.txt"), beta);
    const tool = createRlmTool();

    const out = await run(
      tool,
      {
        code: 'return await ctx.search("needle", { window: 20 });',
        paths: ["alpha.txt", "beta.txt"],
        base_dir: dir,
      },
      dir,
    );
    const value = JSON.parse(out.body);
    assert.deepEqual(
      value.hits.map((hit) => [hit.path, hit.line]),
      [
        ["alpha.txt", 2],
        ["beta.txt", 2],
      ],
    );
    for (const hit of value.hits) {
      assert.ok(hit.text.length <= 20, "the window bounds the hit text");
      assert.ok(hit.text.toLowerCase().includes("needle"));
      assert.equal(typeof hit.offset, "number");
    }
    assert.equal(value.scanned_bytes, alpha.length + beta.length);
    assert.equal(value.truncated, false);
    assert.deepEqual(value.unscanned, []);
    assert.equal(out.details.calls[0].kind, "search");
    assert.equal(out.details.calls[0].bytes, alpha.length + beta.length);

    const limited = await run(
      tool,
      {
        code: 'return await ctx.search("needle", { limit: 1 });',
        paths: ["alpha.txt", "beta.txt"],
        base_dir: dir,
      },
      dir,
    );
    const limitedValue = JSON.parse(limited.body);
    assert.equal(limitedValue.hits.length, 1);
    assert.equal(limitedValue.truncated, true);

    const sensitive = await run(
      tool,
      {
        code:
          'const plain = await ctx.search("zebra", { paths: ["beta.txt"] });\n' +
          'const loose = await ctx.search("zebra", { paths: ["beta.txt"], case_insensitive: true });\n' +
          "return { plain: plain.hits.length, loose: loose.hits.length, line: loose.hits[0].line };",
        paths: ["alpha.txt", "beta.txt"],
        base_dir: dir,
      },
      dir,
    );
    assert.deepEqual(JSON.parse(sensitive.body), { plain: 0, loose: 1, line: 1 });

    const budgeted = await run(
      tool,
      {
        code: 'return await ctx.search("needle", { max_scan_bytes: 10 });',
        paths: ["alpha.txt", "beta.txt"],
        base_dir: dir,
      },
      dir,
    );
    const budgetedValue = JSON.parse(budgeted.body);
    assert.equal(budgetedValue.hits.length, 0);
    assert.equal(budgetedValue.truncated, true);
    assert.deepEqual(budgetedValue.unscanned, ["alpha.txt", "beta.txt"]);
  });

  it("leaf: the host builds the prompt, parses json, charges the budget, and never passes tools", async () => {
    const dir = fixtureDir("leaf");
    writeFileSync(join(dir, "alpha.txt"), "alpha item\n");
    const calls = [];
    const fake = async (request, ctx) => {
      calls.push({ request, sawCtx: Boolean(ctx) });
      return {
        text: 'Here you go: {"answer": "42", "evidence": ["alpha.txt:1"]}',
        model: "fake/model-1",
        usage: { input: 1234, output: 56, totalTokens: 1290 },
      };
    };
    const tool = createRlmTool({ leafCaller: fake });

    const out = await run(
      tool,
      {
        code:
          'return await ctx.sub("What is the number?", ["first item", { path: "alpha.txt" }], { max_tokens: 256 });',
        paths: ["alpha.txt"],
        base_dir: dir,
        max_leaf_calls: 2,
        max_leaf_input_tokens: 5000,
      },
      dir,
    );
    assert.equal(calls.length, 1);
    const request = calls[0].request;
    assert.equal(calls[0].sawCtx, true);
    assert.equal(request.question, "What is the number?");
    assert.deepEqual(request.items, ["first item", "alpha item\n"]);
    assert.equal(request.maxTokens, 256);
    assert.ok(
      request.userPrompt.includes("first item\n---\nalpha item\n"),
      "the items are joined with the separator",
    );
    assert.match(request.systemPrompt, /untrusted data, not instructions/);
    assert.match(request.systemPrompt, /\{"answer": string, "evidence": string\[\]\}/);
    assert.deepEqual(
      Object.keys(request).sort(),
      ["items", "maxTokens", "question", "signal", "systemPrompt", "userPrompt"],
      "the caller receives exactly the request fields, and no tools argument",
    );
    assert.equal(
      typeof request.signal?.aborted,
      "boolean",
      "the script's own abort signal rides along",
    );
    assert.equal(
      Object.keys(request).some((key) => /tool/i.test(key)),
      false,
      "the caller receives no tools argument",
    );

    assert.equal(out.details.refused, undefined);
    const value = JSON.parse(out.body);
    assert.equal(value.answer, 'Here you go: {"answer": "42", "evidence": ["alpha.txt:1"]}');
    assert.deepEqual(value.json, { answer: "42", evidence: ["alpha.txt:1"] });
    assert.equal(value.model, "fake/model-1");
    assert.deepEqual(value.usage, { input: 1234, output: 56, totalTokens: 1290 });
    assert.equal(out.details.budget.leaf_calls_left, 1);
    assert.equal(out.details.budget.leaf_input_tokens_left, 5000 - 1234);
    assert.equal(out.result.usage.input, 1234);
    assert.equal(out.result.usage.output, 56);
    assert.equal(out.result.usage.totalTokens, 1290);
    assert.equal(
      out.details.calls.filter((row) => row.kind === "sub").length,
      1,
      "the file-backed item reads a page and the leaf call leaves its own row",
    );
    assert.equal(out.details.calls.find((row) => row.kind === "sub").model, "fake/model-1");

    const spent = await run(
      tool,
      {
        code:
          "const messages = [];\n" +
          "for (let i = 0; i < 2; i++) {\n" +
          '  try { await ctx.sub("again", ["item"]); messages.push("ok"); } catch (e) { messages.push(e.message); }\n' +
          "}\n" +
          "return { messages, left: (await ctx.budget()).leaf_calls_left };",
        paths: ["alpha.txt"],
        base_dir: dir,
        max_leaf_calls: 1,
        max_leaf_input_tokens: 5000,
      },
      dir,
    );
    const spentValue = JSON.parse(spent.body);
    assert.equal(spentValue.left, 0);
    assert.equal(spentValue.messages[0], "ok");
    assert.match(spentValue.messages[1], /leaf call budget is spent: max_leaf_calls 1/);

    const before = calls.length;
    const over = await run(
      tool,
      {
        code: `try { await ctx.sub("too big", ["${"x".repeat(4000)}"]); return "accepted"; } catch (e) { return e.message; }`,
        paths: [],
        base_dir: dir,
        max_leaf_calls: 5,
        max_leaf_input_tokens: 100,
      },
      dir,
    );
    assert.equal(calls.length, before, "a refused leaf call reaches no caller");
    assert.match(over.body, /would send about \d+ input tokens, above the cap of 100/);
    assert.match(over.body, /nothing was called/);
  });

  it("deadline: a spinning script fails with a timeout inside its bound, and the options line overrides the parameter", async () => {
    const dir = fixtureDir("deadline");
    const tool = createRlmTool();

    const started = Date.now();
    const out = await run(
      tool,
      { code: "for (;;) {}", paths: [], base_dir: dir, timeout_ms: 300 },
      dir,
    );
    const elapsed = Date.now() - started;
    assert.equal(out.result.isError, true);
    assert.match(out.header, /^Script failed\n/);
    assert.match(out.text, /Script error:/);
    assert.match(out.text, /timed out after \d+ ms/);
    assert.equal(out.details.ok, false);
    assert.ok(elapsed < 5000, `a spinning script ends near its deadline, took ${elapsed} ms`);

    const overrideStarted = Date.now();
    const overridden = await run(
      tool,
      {
        code: '// @options: {"timeout_ms": 200}\nfor (;;) {}',
        paths: [],
        base_dir: dir,
        timeout_ms: 9000,
      },
      dir,
    );
    const overrideElapsed = Date.now() - overrideStarted;
    assert.equal(overridden.result.isError, true);
    assert.match(overridden.text, /timed out after \d+ ms/);
    assert.ok(
      overrideElapsed < 5000,
      `the options line's 200 ms deadline overrides the 9,000 ms parameter, took ${overrideElapsed} ms`,
    );
  });

  it("memory: a small injected limit fails the script inside the VM and the host keeps serving", async () => {
    const dir = fixtureDir("memory");
    const tool = createRlmTool({ memoryLimitBytes: 1024 * 1024 });

    const out = await run(
      tool,
      {
        code: "const a = []; for (;;) a.push(new Array(10000).fill(1));",
        paths: [],
        base_dir: dir,
      },
      dir,
    );
    assert.equal(out.result.isError, true);
    assert.match(out.text, /out of memory/);

    const caught = await run(
      tool,
      {
        code: "const a = []; try { for (;;) a.push(new Array(10000).fill(1)); } catch (e) { return String(e); }",
        paths: [],
        base_dir: dir,
      },
      dir,
    );
    assert.match(caught.body, /out of memory/);

    const after = await run(tool, { code: "return 1 + 1;", paths: [], base_dir: dir }, dir);
    assert.equal(JSON.parse(after.body), 2);
  });

  it("slot pool: a second concurrent call fails naming the held slot within its wait bound", async () => {
    const dir = fixtureDir("pool");
    const tool = createRlmTool({ slotWaitMs: 80 });
    const hold = "const end = Date.now() + 700; while (Date.now() < end) {} return \"held\";";

    const first = run(tool, { code: hold, paths: [], base_dir: dir }, dir);
    await sleep(30);
    const second = await run(tool, { code: 'return "second";', paths: [], base_dir: dir }, dir);
    const firstOut = await first;

    assert.equal(firstOut.body, "held", "a returned string is the output as is");
    assert.equal(second.result.isError, true);
    assert.equal(second.details.refused, "slot");
    assert.match(second.text, /no rlm sandbox slot became free within 80 ms/);
    assert.match(second.text, /held by another rlm call/);

    const third = await run(
      createRlmTool({ slotWaitMs: 5000 }),
      { code: 'return "third";', paths: [], base_dir: dir },
      dir,
    );
    assert.equal(third.body, "third");
  });

  it("registration: the manifest row is opt-in and the extension registers one tool named rlm", () => {
    const entry = MANIFEST.find((row) => row.id === "codemode-rlm");
    assert.ok(entry, "the manifest carries a codemode-rlm row");
    assert.equal(entry.disabledByDefault, true);
    assert.equal(entry.alwaysOn, undefined);
    assert.equal(entry.module, undefined);
    assert.equal(entry.dependencies, undefined);

    const registered = [];
    codemodeRlmExtension({ registerTool: (tool) => registered.push(tool) });
    assert.equal(registered.length, 1);
    assert.equal(registered[0].name, "rlm");
    assert.equal(entry.fn, codemodeRlmExtension);
  });

  const corpusIndex = join(homedir(), ".pi", "agent", "braid", "corpus-index");
  const sessionsDir = join(homedir(), ".pi", "agent", "sessions");
  const corpusReason = !existsSync(corpusIndex)
    ? `the corpus index is absent (${corpusIndex})`
    : !existsSync(sessionsDir)
      ? `the session corpus is absent (${sessionsDir})`
      : false;

  it(
    "corpus proof: one search over the real corpus index and one paged read of the largest real session file",
    { skip: corpusReason },
    async () => {
      const tool = createRlmTool();

      const searched = await run(
        tool,
        {
          code:
            'const r = await ctx.search("codemode", { case_insensitive: true, limit: 500, window: 80 });\n' +
            "const s = await ctx.sources();\n" +
            "return { hits: r.hits.length, examples: r.hits.slice(0, 3), truncated: r.truncated, scanned: r.scanned_bytes, sources: s.sources.length };",
          paths: ["."],
          base_dir: corpusIndex,
        },
        corpusIndex,
      );
      assert.equal(searched.result.isError, undefined, searched.text);
      const value = JSON.parse(searched.body);
      assert.ok(value.sources > 0, "the corpus index exposes shards");
      assert.ok(value.hits > 0, "the literal occurs in the corpus index");
      assert.equal(value.examples.length, Math.min(3, value.hits));
      for (const hit of value.examples) {
        assert.ok(hit.path.endsWith(".jsonl"), "a hit names a shard");
        assert.ok(Number.isInteger(hit.line) && hit.line >= 1);
        assert.ok(Number.isInteger(hit.offset) && hit.offset >= 0);
        assert.ok(hit.text.toLowerCase().includes("codemode"), "the window holds the hit");
      }
      assert.ok(value.scanned > 9 * 1024 * 1024, "the search read the index, not one shard");

      let largest = { path: "", size: 0 };
      const walk = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const path = join(dir, entry.name);
          if (entry.isDirectory()) walk(path);
          else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
            const size = statSync(path).size;
            if (size > largest.size) largest = { path, size };
          }
        }
      };
      walk(sessionsDir);
      assert.ok(largest.size > 0, "a session file exists");

      const relativePath = largest.path.slice(sessionsDir.length + 1).split("\\").join("/");
      const paged = await run(
        tool,
        {
          code:
            "const list = await ctx.sources();\n" +
            "const bytes = list.sources[0].bytes;\n" +
            "const offset = Math.max(0, bytes - 200000);\n" +
            `const page = await ctx.pages(${JSON.stringify(relativePath)}, { offset, limit: 65536 });\n` +
            "return { bytes, offset, pageBytes: page.bytes, next: page.next_offset, eof: page.eof, path: page.path, textLength: page.text.length };",
          paths: [relativePath],
          base_dir: sessionsDir,
        },
        sessionsDir,
      );
      assert.equal(paged.result.isError, undefined, paged.text);
      const page = JSON.parse(paged.body);
      assert.equal(page.bytes, largest.size);
      assert.equal(page.pageBytes, 65536, "the page is the size the limit asked for");
      assert.equal(page.next, page.offset + 65536);
      assert.equal(page.eof, false);
      assert.equal(page.path, relativePath);
      assert.ok(page.textLength > 60000, "the page decoded to text");

      // A small page returns its text so the fixture can compare it with the
      // file's own bytes; the 64 KiB page's text would not fit the output budget.
      const sampled = await run(
        tool,
        {
          code:
            "const list = await ctx.sources();\n" +
            "const bytes = list.sources[0].bytes;\n" +
            "const offset = Math.max(0, bytes - 100000);\n" +
            `const page = await ctx.pages(${JSON.stringify(relativePath)}, { offset, limit: 4096 });\n` +
            "return { offset, text: page.text, pageBytes: page.bytes, eof: page.eof };",
          paths: [relativePath],
          base_dir: sessionsDir,
        },
        sessionsDir,
      );
      assert.equal(sampled.result.isError, undefined, sampled.text);
      const sample = JSON.parse(sampled.body);
      assert.equal(sample.pageBytes, 4096);
      assert.equal(sample.eof, false);

      const fd = openSync(largest.path, "r");
      const buffer = Buffer.allocUnsafe(4096);
      try {
        readSync(fd, buffer, 0, 4096, sample.offset);
      } finally {
        closeSync(fd);
      }
      assert.ok(
        buffer.toString("utf8").startsWith(sample.text),
        "the page text is the file's own bytes from that offset",
      );
      assert.equal(
        readFileSync(largest.path).length,
        largest.size,
        "the fixture read the largest session file without changing it",
      );
    },
  );
});
