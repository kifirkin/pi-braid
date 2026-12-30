import test from "node:test";
import assert from "node:assert/strict";
import { runCodemode } from "../src/codemode.mjs";

test("codemode awaits async tools and returns script output", async () => {
  const result = await runCodemode({
    code: `const r = await tools.add({ a: 2, b: 3 }); console.log("called add"); return "sum=" + r.sum;`,
    tools: {
      add: async ({ a, b }) => ({ sum: a + b }),
    },
    timeoutMs: 2000,
  });
  assert.equal(result.ok, true);
  assert.equal(result.output, "sum=5");
  assert.equal(result.logs[0].line, "called add");
});

test("codemode aborts an infinite loop within the budget and stays usable", async () => {
  const started = Date.now();
  const hung = await runCodemode({
    code: "while (true) {}",
    tools: {},
    timeoutMs: 250,
  });
  const elapsed = Date.now() - started;
  assert.equal(hung.ok, false);
  assert.match(hung.error, /timed out/);
  assert.ok(
    elapsed < 2500,
    `expected timeout well under 2.5s, got ${elapsed}ms`,
  );

  const next = await runCodemode({
    code: 'return "alive"',
    tools: {},
    timeoutMs: 1000,
  });
  assert.equal(next.ok, true);
  assert.equal(next.output, "alive");
});

test("codemode returns structured errors for syntax errors and thrown exceptions", async () => {
  const syntax = await runCodemode({
    code: "function (",
    tools: {},
    timeoutMs: 1000,
  });
  assert.equal(syntax.ok, false);
  assert.match(String(syntax.error), /SyntaxError|Unexpected/);

  const thrown = await runCodemode({
    code: 'try { await tools.missing({}); } catch (e) { return "caught:" + e.message; }',
    tools: {},
    timeoutMs: 1000,
  });
  assert.equal(thrown.ok, true);
  assert.match(thrown.output, /caught:tools\.missing is not a function/);

  const unhandled = await runCodemode({
    code: 'throw new Error("boom")',
    tools: {},
    timeoutMs: 1000,
  });
  assert.equal(unhandled.ok, false);
  assert.match(unhandled.error, /boom/);

  const empty = await runCodemode({ code: "   ", tools: {}, timeoutMs: 1000 });
  assert.equal(empty.ok, false);
});
