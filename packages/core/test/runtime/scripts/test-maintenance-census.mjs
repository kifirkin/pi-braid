#!/usr/bin/env node
/**
 * maintenance-census: does the join believe a mention?
 *
 * The join under test answers "what does this module cost, and what called it",
 * and its two failure modes are both confusions about what evidence is:
 *
 *   1. a module whose production files are imported only by a harness has a
 *      guard and no use. Read as used, every test-only file would look alive;
 *      read as unguarded, a deletion would take its test with it. The fixture
 *      puts such a module beside a module a real importer reaches, so the two
 *      columns are shown to be computed rather than copied from one another.
 *   2. a tool name that appears in message text, in a tool result and in a file
 *      those messages describe was never called. A counter that counts mentions
 *      reports it used; the corpus reader and the join must both report zero,
 *      which is why both are asserted here rather than only the join.
 *
 * Both controls are planted in a throwaway tree and a throwaway corpus, so no
 * verdict depends on this repository's own numbers, and the tree is read as
 * data rather than executed.
 *
 * The remaining cases pin the two properties a census needs before anyone can
 * quote it: the same inputs print the same bytes, and a caller who forgets the
 * use input is refused instead of being handed a table of zeros.
 *
 * Run: node --test packages/core/test/runtime/scripts/test-maintenance-census.mjs
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CENSUS = join(HERE, "..", "..", "..", "..", "..", "scripts", "maintenance-census.mjs");
const READER = join(HERE, "..", "..", "..", "scripts", "tool-usage-census.mjs");

const WORK = mkdtempSync(join(tmpdir(), "maintenance-census-test-"));
const TREE = join(WORK, "tree");
const CORPUS = join(WORK, "corpus");
const USE_JSON = join(WORK, "use.json");

/** The tool name that appears everywhere except in a tool call. */
const GHOST_TOOL = "alpha_probe";
/** The script path that appears everywhere except in a command. */
const GHOST_SCRIPT = "ghost-runner.mjs";
/** The script path that one command actually runs. */
const REAL_SCRIPT = "real-runner.mjs";

function write(path, content) {
  const absolute = join(TREE, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function buildTree() {
  write("package.json", JSON.stringify({ name: "census-fixture", private: true, scripts: { check: `node scripts/${REAL_SCRIPT}` } }, null, 2));
  // An extension that registers one tool and imports one library.
  write(
    "packages/core/src/extensions/alpha/index.ts",
    `import { hidden } from "../../lib/live-lib/index.js";\n\nexport default function alpha() {\n  void hidden;\n}\n`,
  );
  write(
    "packages/core/src/extensions/alpha/tool.ts",
    `export const alphaTool = {\n  name: "${GHOST_TOOL}",\n  description: "probe",\n  parameters: {},\n  execute: async () => ({ content: [] }),\n};\n\npi.registerTool(alphaTool);\n`,
  );
  // A library a production module imports.
  write("packages/core/src/lib/live-lib/index.ts", `export const hidden = "reached by the extension";\n`);
  // A library only a harness names.
  write("packages/core/src/lib/test-only-lib/index.ts", `export const onlyForTests = 1;\n\nexport function neverCalled() {\n  return onlyForTests;\n}\n`);
  // The harness. It names the dist path of the test-only library in segments,
  // which is the shape a whole-literal scan cannot see.
  write(
    "packages/core/test/runtime/test-fixture-guard.mjs",
    [
      'import { test } from "node:test";',
      'import { join } from "node:path";',
      "",
      'const ROOT = new URL("..", import.meta.url).pathname;',
      'const ONLY_FOR_TESTS = join(ROOT, "dist", "lib", "test-only-lib", "index.js");',
      "",
      'test("the guard exists", () => {',
      "  void ONLY_FOR_TESTS;",
      "});",
      "",
    ].join("\n"),
  );
  write(`scripts/${REAL_SCRIPT}`, `// a script the fixture's package.json wires.\nprocess.exit(0);\n`);
  write(`scripts/${GHOST_SCRIPT}`, `// a script nothing wires and no command runs.\nprocess.exit(0);\n`);
  write("docs/census-fixture.md", "The fixture names `alpha_probe` in prose and nothing calls it.\n");
}

function buildCorpus() {
  mkdirSync(join(CORPUS, "fixture-project"), { recursive: true });
  const lines = [
    {
      type: "session",
      id: "fixture-session",
      version: 3,
      timestamp: "2026-01-01T00:00:00.000Z",
    },
    {
      type: "message",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        role: "user",
        content: [
          {
            type: "text",
            text: `Please run ${GHOST_TOOL} and then node scripts/${GHOST_SCRIPT} when you get a chance.`,
          },
        ],
      },
    },
    {
      type: "message",
      timestamp: "2026-01-01T00:00:02.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: `I will look at ${GHOST_TOOL} in the source before running anything.` },
          {
            type: "toolCall",
            id: "call-real-1",
            name: "bash",
            arguments: { command: `node scripts/${REAL_SCRIPT} --check` },
          },
        ],
      },
    },
    {
      type: "message",
      timestamp: "2026-01-01T00:00:03.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call-real-1",
        toolName: "bash",
        isError: false,
        durationMs: 12,
        content: [
          {
            type: "text",
            text: `script ${REAL_SCRIPT} printed: ${GHOST_TOOL} is documented at scripts/${GHOST_SCRIPT}`,
          },
        ],
      },
    },
    {
      type: "message",
      timestamp: "2026-01-01T00:00:04.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: `${GHOST_TOOL} was not called, only discussed. scripts/${GHOST_SCRIPT} was not run.` }],
      },
    },
  ];
  writeFileSync(join(CORPUS, "fixture-project", "session.jsonl"), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
}

function run(argv) {
  const result = spawnSync(process.execPath, argv, { encoding: "utf8", maxBuffer: 1 << 24 });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

let corpusReady = false;
function ensureFixtures() {
  if (corpusReady) return;
  buildTree();
  buildCorpus();
  // The corpus reader owns the call count, so the control is planted against it
  // first: if it counted the mention, the join's zero would prove nothing.
  const reader = run([READER, "--corpus", CORPUS, "--json", USE_JSON, "--quiet"]);
  assert.equal(reader.status, 0, `tool-usage-census failed: ${reader.stderr}`);
  corpusReady = true;
}

function censusArgs(extra = []) {
  return [
    CENSUS,
    "--root",
    TREE,
    "--use",
    USE_JSON,
    "--corpus",
    CORPUS,
    "--corpus-until",
    new Date(Date.now() + 300000).toISOString(),
    "--no-churn",
    "--threshold",
    "1",
    ...extra,
  ];
}

function censusJson() {
  const out = join(WORK, `census-${Math.random().toString(36).slice(2)}.json`);
  const result = run([...censusArgs(["--quiet"]), "--json", out]);
  assert.equal(result.status, 0, `maintenance-census failed: ${result.stderr}`);
  return JSON.parse(readFileSync(out, "utf8"));
}

const byName = (payload, name) => payload.modules.find((module) => module.module === name);

test("the tool reader does not count a name that never became a call", () => {
  ensureFixtures();
  const use = JSON.parse(readFileSync(USE_JSON, "utf8"));
  const ghost = use.tools.find((tool) => tool.name === GHOST_TOOL);
  assert.equal(ghost, undefined, "a tool name in message text and in a result must not reach the tool table");
  const bash = use.tools.find((tool) => tool.name === "bash");
  assert.equal(bash.calls, 1, "the one real call must be counted");
});

test("a module a harness names is guarded and still unused", () => {
  ensureFixtures();
  const payload = censusJson();
  const testOnly = byName(payload, "lib/test-only-lib");
  assert.ok(testOnly, "the test-only library must appear as a module");
  assert.equal(testOnly.guards.length, 1, "one harness file names it, through a dist path in segments");
  assert.equal(testOnly.directCalls, 0, "a guard is not a use");
  assert.equal(testOnly.quadrant, "cold/near-zero", "no churn, no calls");
});

test("a library a production module imports is imported, not used", () => {
  ensureFixtures();
  const payload = censusJson();
  const live = byName(payload, "lib/live-lib");
  assert.ok(live, "the imported library must appear as a module");
  assert.equal(live.importers, 1, "one production module imports it");
  assert.equal(live.directCalls, 0, "it registers no tool of its own");
  assert.equal(live.reach, 1, "one tool name runs through it");
});

test("a registered tool that was only discussed counts zero calls", () => {
  ensureFixtures();
  const payload = censusJson();
  const alpha = byName(payload, "extensions/alpha");
  assert.ok(alpha, "the extension must appear as a module");
  assert.equal(alpha.tools.length, 1, "the registerTool site must resolve to one name");
  assert.equal(alpha.tools[0].name, GHOST_TOOL, "resolved through a local binding, not a literal");
  assert.equal(alpha.directCalls, 0, "the name appears in prose and in a result, and that is not a call");
});

test("a script path in prose is not a run, and a path in a command is", () => {
  ensureFixtures();
  const payload = censusJson();
  const ghost = payload.scripts.find((script) => script.name === GHOST_SCRIPT);
  const real = payload.scripts.find((script) => script.name === REAL_SCRIPT);
  assert.ok(ghost && real, "both fixture scripts must be in the script table");
  assert.equal(ghost.ran, 0, "a path in a message and in a result is not an invocation");
  assert.equal(ghost.wiredBy.length, 0, "nothing wires it");
  assert.equal(real.ran, 1, "one command ran it");
  assert.ok(real.wiredBy.length > 0, "package.json wires it");
});

test("the same inputs print the same bytes", () => {
  ensureFixtures();
  const first = run(censusArgs());
  const second = run(censusArgs());
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(first.stdout, second.stdout, "two runs over one tree, one corpus read and one use file must agree byte for byte");
});

test("a caller who forgets the use input is refused, not handed zeros", () => {
  const result = run([CENSUS, "--root", TREE, "--no-churn"]);
  assert.equal(result.status, 2, "the use input is not optional");
  assert.match(result.stderr, /--use/);
});
