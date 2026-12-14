/**
 * Codemode section compaction: braid.prompt.codemodeCompact in only mode.
 *
 * WHY THIS EXISTS:
 *   With `codemode.mode: "only"` pi declares no direct tool and lists every
 *   one of them again inside the `<codemode>` section as a full script-call
 *   declaration, so the declarations leave the tools channel and return in the
 *   prompt. In this fixture the section costs 25,578 characters for 18 tools
 *   against 30,062 characters of direct declarations: only mode saves almost
 *   nothing. braid's rewrite keeps each heading and a one-line purpose and
 *   leaves the signature to `api()` / `describeTool()`, which the sandbox
 *   already answers on demand. The setting is OFF by default because the
 *   section is pi's text.
 *
 * WHAT THIS GATES:
 *   - the rewrite touches only recognized tool blocks: a namespace line, an
 *     unknown heading and its declaration stay verbatim, and the lookup line
 *     is inserted once;
 *   - the decision matrix: off by default, only mode only, the latest system
 *     message that wrote the section wins, a removed section stays removed,
 *     and the input event is not mutated;
 *   - end to end through the real runtime: only mode with the setting on sends
 *     a section with no declaration fence, every tool still named and the
 *     lookup line present, and the first request costs fewer tokens than the
 *     same fixture with the setting off;
 *   - a scripted turn discovers the `filter` signature with `api("filter")`
 *     and then calls the tool, so the compact section is a saving, not a loss.
 *
 * HOW IT DRIVES THE REAL RUNTIME:
 *   A real pi-core `DefaultResourceLoader` loads the real built braid
 *   extension and pi's own built-in codemode and tool-search extensions over
 *   the same `builtin:` paths the CLI uses; real `AgentSession`s are created
 *   over it and `bindExtensions()` fires session_start. The provider is
 *   pi-ai's faux core registered as a real provider api, so a turn runs end to
 *   end without a network call and its usage numbers are computed from the
 *   prompt that was actually sent.
 */

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_DIST = join(HERE, "..", "..", "..", "dist");
const REPO_ROOT = join(HERE, "..", "..", "..", "..", "..");
const PICORE_DIST = join(REPO_ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "dist");
const PIAI = join(REPO_ROOT, "node_modules", "@earendil-works", "pi-ai", "dist");

// Relocate every settings read before a dist module evaluates a path.
const AGENT_DIR = mkdtempSync(join(tmpdir(), "codemode-compact-agent-"));
process.env.HOME = AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
process.env.BRAID_HOME = join(AGENT_DIR, "braid");
mkdirSync(AGENT_DIR, { recursive: true });
writeFileSync(
  join(AGENT_DIR, "models.json"),
  JSON.stringify({
    providers: {
      faux: {
        baseUrl: "http://127.0.0.1:9/v1",
        api: "faux",
        apiKey: "test-key",
        models: [{ id: "faux-1", name: "Faux Model" }],
      },
    },
  }),
);

const pi = await import(`file://${join(PICORE_DIST, "index.js")}`);
const compat = await import(`file://${join(PIAI, "compat.js")}`);
const fauxMod = await import(`file://${join(PIAI, "providers", "faux.js")}`);
const { builtInExtensions } = await import(`file://${join(PICORE_DIST, "extensions", "index.js")}`);
const manifest = await import(`file://${join(REPO_DIST, "extensions", "manifest.js")}`);
const compactModule = await import(
  `file://${join(REPO_DIST, "extensions", "core", "prompt-builder", "codemode-compact.js")}`
);

const { DefaultResourceLoader, SettingsManager, SessionManager, createAgentSession } = pi;
const { fauxAssistantMessage, fauxToolCall } = compat;
const fauxCore = fauxMod.createFauxCore({ models: [{ id: "faux-1", name: "Faux Model" }] });
const MODEL = fauxCore.getModel();
compat.registerApiProvider(
  { api: MODEL.api, stream: fauxCore.stream, streamSimple: fauxCore.streamSimple },
  "test-codemode-compact",
);

const { compactCodemodeSection, compactCodemodeRequest } = compactModule;

/** The rewrite's inputs for a section: tools by their registry name. */
const TOOLS = [
  { name: "alpha", description: "Alpha does things. A second sentence is dropped." },
  { name: "real.gamma", description: "Gamma with an identifier. More text." },
];

const SYNTHETIC = [
  "<codemode>",
  "",
  "### `alpha`",
  "Alpha does things. A second sentence is dropped.",
  "",
  "- a guideline line",
  "",
  "codemode tool declaration:",
  "```ts",
  "declare const tools: { alpha(args: { x: string }): Promise<string>; };",
  "```",
  "",
  "",
  "### `beta`",
  "Beta is not in the registry, so its block is not understood and stays.",
  "",
  "codemode tool declaration:",
  "```ts",
  "declare const tools: { beta(args: {}): Promise<void>; };",
  "```",
  "",
  "### `gamma` (`real.gamma`)",
  "Gamma with an identifier. More text.",
  "",
  "codemode tool declaration:",
  "```ts",
  "declare const tools: { 'real.gamma'(args: { y: number }): Promise<number>; };",
  "```",
  "",
].join("\n");

// ── the pure rewrite ────────────────────────────────────────────────────────

test("the rewrite keeps headings and purposes, and drops the declarations it knows", () => {
  const out = compactCodemodeSection(SYNTHETIC, TOOLS);

  assert.ok(out.startsWith("<codemode>\n\nFull signature of any tool on demand"), "the lookup line opens the section");
  assert.equal(out.split("Full signature of any tool on demand").length - 1, 1, "the lookup line appears once");
  assert.match(out, /### `alpha`\nAlpha does things\.\n/, "a known block keeps its heading and first sentence");
  assert.doesNotMatch(out, /alpha\(args/, "its declaration is gone");
  assert.doesNotMatch(out, /a guideline line/, "its guidelines are gone");
  assert.match(out, /### `beta`\nBeta is not in the registry/, "an unknown heading keeps its block");
  assert.match(out, /beta\(args/, "including its declaration");
  assert.match(out, /### `gamma` \(`real\.gamma`\)\nGamma with an identifier\./, "the heading is matched by the registry name behind the identifier");
  assert.doesNotMatch(out, /'real\.gamma'\(args/, "its declaration is gone");

  // Idempotent in the sense that matters at the seam: no recognized block, no change.
  const untouched = compactCodemodeSection("<codemode>\n\n### `nope`\ntext\n", TOOLS);
  assert.equal(untouched, "<codemode>\n\n### `nope`\ntext\n", "no recognized block means the exact input back");
});

test("the request rewrite obeys the setting, the mode and the latest writer", () => {
  const system = (sections) => ({ role: "system", content: "prompt", sections });
  const event = (messages) => ({ type: "context_with_system", messages });
  const input = (over) => ({ enabled: true, mode: "only", tools: TOOLS, ...over });

  assert.equal(
    compactCodemodeRequest(event([system({ codemode: SYNTHETIC })]), input({ enabled: false })),
    undefined,
    "OFF by default means no rewrite",
  );
  assert.equal(
    compactCodemodeRequest(event([system({ codemode: SYNTHETIC })]), input({ mode: "on" })),
    undefined,
    "a non-only mode leaves pi's section alone",
  );
  assert.equal(
    compactCodemodeRequest(event([system({ preamble: "x" })]), input({})),
    undefined,
    "a message with no section is not a place to invent one",
  );
  assert.equal(
    compactCodemodeRequest(event([system({ codemode: null })]), input({})),
    undefined,
    "the latest writer removed the section; it stays removed",
  );
  assert.equal(
    compactCodemodeRequest(event([system({ codemode: SYNTHETIC }), system({ codemode: null })]), input({})),
    undefined,
    "a later system message's removal wins over an earlier section",
  );

  const original = system({ preamble: "keep me", codemode: SYNTHETIC });
  const other = { role: "user", content: "hi" };
  const messages = [original, other];
  const result = compactCodemodeRequest(event(messages), input({}));
  assert.ok(result, "enabled + only + a section rewrites");
  assert.notEqual(result.messages[0], original, "the carrying message is replaced");
  assert.equal(result.messages[1], other, "the other messages are the same objects");
  assert.equal(result.messages[0].sections.preamble, "keep me", "the other sections are untouched");
  assert.doesNotMatch(result.messages[0].sections.codemode, /alpha\(args/, "the section is compacted");
  assert.equal(original.sections.codemode, SYNTHETIC, "the input event is not mutated");
});

// ── the real runtime ───────────────────────────────────────────────────────

let prompts = [];
let finals = [];
const recorder = {
  name: "codemode-compact-recorder",
  factory: (api) => {
    api.on("before_agent_start", (event) => {
      prompts.push(String(event.systemPrompt ?? ""));
      return undefined;
    });
    api.on("context_with_system", (event) => {
      const system = event.messages.find((message) => message.role === "system");
      finals.push(system?.sections?.codemode ?? null);
      return undefined;
    });
  },
};

const DEFAULT_IDS = manifest.getDefaultEnabledIds().join(",");

/** A real session over the real built extension, with the fixture's settings. */
async function buildSession(settings) {
  writeFileSync(join(AGENT_DIR, "settings.json"), JSON.stringify(settings));
  process.env.BRAID_MODULES = DEFAULT_IDS;
  const cwd = mkdtempSync(join(tmpdir(), "codemode-compact-cwd-"));
  const settingsManager = SettingsManager.create(cwd, AGENT_DIR);
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: AGENT_DIR,
    settingsManager,
    extensionFactories: [...builtInExtensions, recorder],
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: [
      join(REPO_DIST, "index.js"),
      "builtin:tool-search",
      "builtin:codemode",
    ],
  });
  await loader.reload();
  const errors = loader.getExtensions().errors;
  assert.equal(errors.length, 0, `extensions loaded cleanly (${JSON.stringify(errors)})`);

  const { session } = await createAgentSession({
    cwd,
    agentDir: AGENT_DIR,
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager,
    model: MODEL,
  });
  await session.bindExtensions({
    mode: "print",
    commandContextActions: { waitForIdle: () => session.waitForIdle() },
    onError: () => {},
  });
  prompts = [];
  finals = [];
  return session;
}

/** The first request's prompt tokens, as the provider counted them. */
function firstRequestTokens(session) {
  const assistant = session.agent.state.messages.find((message) => message.role === "assistant");
  const usage = assistant?.usage;
  assert.ok(usage, "the first request was answered");
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

async function settle(session) {
  fauxCore.setResponses(Array.from({ length: 8 }, () => fauxAssistantMessage("ok")));
  await session.prompt("probe");
}

const only = { codemode: { mode: "only" } };
const onlyCompact = { codemode: { mode: "only" }, braid: { prompt: { codemodeCompact: true } } };

const offSession = await buildSession(only);
await settle(offSession);
const offSection = finals[finals.length - 1];
const offTokens = firstRequestTokens(offSession);

const onSession = await buildSession(onlyCompact);
await settle(onSession);
const onSection = finals[finals.length - 1];
const onTokens = firstRequestTokens(onSession);

test("only mode without the setting sends pi's full declaration section", () => {
  assert.ok(offSection, "the request carried a codemode section");
  assert.match(offSection, /codemode tool declaration:/, "the declarations are there");
  assert.doesNotMatch(offSection, /Full signature of any tool on demand/, "and braid added nothing");
});

test("only mode with the setting sends the compact section, and the request costs less", () => {
  console.log(
    `\n  first request: ${offTokens} -> ${onTokens} tokens; codemode section ${offSection.length} -> ${onSection.length} chars`,
  );
  assert.ok(onSection, "the request carried a codemode section");
  assert.doesNotMatch(onSection, /codemode tool declaration:/, "no declaration fence survives");
  assert.match(onSection, /Full signature of any tool on demand/, "the lookup line is present");
  for (const name of ["read", "bash", "filter", "list_skills"]) {
    assert.match(onSection, new RegExp("### `" + name + "`"), `${name} is still named`);
  }
  assert.ok(
    onSection.length * 4 < offSection.length,
    `the section shrinks at least 4x (${offSection.length} -> ${onSection.length})`,
  );
  assert.ok(
    onTokens < offTokens * 0.75,
    `the first request costs less (${offTokens} -> ${onTokens} tokens)`,
  );
});

test("a script discovers a signature with api() and then calls the tool", async () => {
  const session = await buildSession(onlyCompact);
  const script = `
const signature = String(await api("filter"));
const out = await tools.filter({
  argv: ["printf", "a\\nb\\na\\n"],
  through: "grep",
  pattern: "a",
  timeout_ms: 5000,
});
return JSON.stringify({ signature, out: String(out) });
`;
  fauxCore.setResponses([
    fauxAssistantMessage([fauxToolCall("codemode", { code: script }, { id: "call_api" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("ok"),
    fauxAssistantMessage("ok"),
    fauxAssistantMessage("ok"),
  ]);
  await session.prompt("run this script");

  const results = session.agent.state.messages.filter((message) => message.role === "toolResult");
  const result = results[results.length - 1];
  assert.ok(result, "the codemode call produced a tool result");
  const text = (result.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
  assert.match(text, /^Script completed/, `the script completed (${text.slice(0, 400)})`);
  const out = JSON.parse(text.slice(text.indexOf("{")));
  assert.match(out.signature, /filter/, "api() returned the filter declaration");
  assert.match(out.signature, /timeout_ms/, "including the argument the call needed");
  assert.match(out.out, /kept 2 of 3 lines/, "the filter reported what it kept");
  assert.match(out.out, /stdout:\na\na/, "the filtered output came back to the script");
  assert.equal(
    finals[finals.length - 1],
    onSection,
    "the same turn ran on the compact section",
  );
});

// Let node:test's asynchronous summary drain before the process leaves.
process.exitCode = 0;
