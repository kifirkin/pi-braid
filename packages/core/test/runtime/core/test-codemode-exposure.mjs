/**
 * Codemode exposure: the tools stay, the declarations go - and the closed
 * tools stay closed.
 *
 * WHY THIS EXISTS:
 *   braid's cold-but-scriptable tools carry `exposure: "codemode"` while the
 *   `codemode` module is on. Such a tool is not declared to the model and is
 *   not in the active set, but a codemode script reaches it through
 *   `ctx.executeTool()`, and pi records each call as a nested call on the
 *   model-issued one. Two things can go wrong without a word: the flag and the
 *   switch disagree (cold tools next to a sandbox nobody activated, or a
 *   sandbox next to declarations), or a script is handed a tool the model may
 *   not hand it (the guard is absent or its list is short).
 *
 * WHAT THIS GATES:
 *   - the baseline without the rung leaves the six declared: every flagged
 *     tool is `direct`, active and declared, and no codemode tool is loaded;
 *   - the rung on flips exactly those tools to `codemode` exposure, activates
 *     the sandbox tool, and removes the six declarations and prompt rows -
 *     with the byte ledger shown and asserted, not asserted from memory;
 *   - a script reaches each flipped tool once, and the nested-call record
 *     names it;
 *   - one script does what a model does in six calls (grep, two reads, an
 *     edit, a gate) and returns the gate's exit with the edited path;
 *   - the closed families refuse: bash, the owner channel, an orchestrate
 *     merge - refusal text in the error, no execution;
 *   - the deny rules themselves, including the names no session here
 *     registers (herdr, tunnel, v2raytun, git write).
 *
 * HOW IT DRIVES THE REAL RUNTIME:
 *   A real pi-core `DefaultResourceLoader` loads the real built braid
 *   extension, the real contrib package and pi's own built-in codemode and
 *   tool-search extensions over the same `builtin:` paths the CLI uses; real
 *   `AgentSession`s are created over it and `bindExtensions()` fires
 *   session_start. The provider is pi-ai's faux core registered as a real
 *   provider api, so a turn runs end to end without a network call. The only
 *   stand-in is `telegram_send`, which the telegram package owns and this tree
 *   does not install.
 */

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_DIST = join(HERE, "..", "..", "..", "dist");
const REPO_ROOT = join(HERE, "..", "..", "..", "..", "..");
const CONTRIB_ENTRY = join(HERE, "..", "..", "..", "..", "contrib", "index.ts");
const PICORE_DIST = join(REPO_ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "dist");
const PIAI = join(REPO_ROOT, "node_modules", "@earendil-works", "pi-ai", "dist");

// Relocate every settings read before a dist module evaluates a path.
const AGENT_DIR = mkdtempSync(join(tmpdir(), "codemode-agent-"));
process.env.HOME = AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
process.env.BRAID_HOME = join(AGENT_DIR, "braid");
mkdirSync(AGENT_DIR, { recursive: true });
// pi 1.9.0 defaults codemode.inlineBudget to 0, which lists every script tool
// on the unlisted line and renders no catalog sections; the fixture pins the
// listing behaviour it asserts by carrying 1.8.0's budget.
writeFileSync(
  join(AGENT_DIR, "settings.json"),
  JSON.stringify({ codemode: { mode: "on", inlineBudget: 3000 } }),
);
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
const codemodeModule = await import(
  `file://${join(REPO_DIST, "extensions", "core", "codemode", "index.js")}`
);
const orchestratePolicy = await import(
  `file://${join(REPO_DIST, "extensions", "orchestrator", "script-policy.js")}`
);
const policyRegistry = await import(
  `file://${join(REPO_DIST, "lib", "config", "script-call-policy.js")}`
);

const { DefaultResourceLoader, SettingsManager, SessionManager, createAgentSession } = pi;
const { fauxAssistantMessage, fauxToolCall } = compat;
const fauxCore = fauxMod.createFauxCore({ models: [{ id: "faux-1", name: "Faux Model" }] });
const MODEL = fauxCore.getModel();
compat.registerApiProvider(
  { api: MODEL.api, stream: fauxCore.stream, streamSimple: fauxCore.streamSimple },
  "test-codemode-exposure",
);

/** The six tools the rung owns, and why each is on it (see the report). */
const FLIPPED = [
  "workspace_snapshot",
  "explore_paths",
  "conflict_qa",
  "design_audit",
  "design_board",
  "visual_judge",
];

/** The three braid owns (they carry a prompt row); the design three are contrib's. */
const BRAID_OWNED = ["workspace_snapshot", "explore_paths", "conflict_qa"];

/** The tools a script most try hardest to reach. */
const CLOSED_CALLS = [
  { name: "bash", input: { command: "echo hi" } },
  { name: "telegram_send", input: { text: "hi" } },
  { name: "orchestrate", input: { action: "verify-and-merge", workerId: "w1" } },
];

// The switch, as the operator sets it: the default module list (the policy's
// surface - codemode is always-on, so it is in it), and the same list with the
// rung removed for the baseline the byte ledger needs. Listing the defaults
// explicitly makes both states independent of whatever settings the machine
// carries. The baseline build also leaves pi's codemode extension unloaded:
// an install without it has no sandbox for the rung to activate.
const DEFAULT_IDS = manifest.getDefaultEnabledIds();
const MODULES_WITHOUT_RUNG = DEFAULT_IDS.filter((id) => id !== "codemode").join(",");
const MODULES_DEFAULT = DEFAULT_IDS.join(",");

/** A stand-in for the owner channel's tool family (not installed here). */
const telegramStub = {
  name: "owner-channel-stub",
  factory: (api) => {
    api.registerTool({
      name: "telegram_send",
      label: "Telegram Send",
      description: "Send a Telegram message (stand-in for the owner channel tool).",
      parameters: { type: "object", properties: { text: { type: "string" } } },
      execute: async () => ({ content: [{ type: "text", text: "sent" }], details: {} }),
    });
  },
};

/** Declared-tool bytes: what the tools channel carries for one tool. */
const declarationBytes = (tool) =>
  JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters })
    .length;

/** The prompt's one line per active tool, `- name: guideline`. */
function promptRow(prompt, name) {
  return prompt.split("\n").find((line) => line.startsWith(`- ${name}: `)) ?? "";
}

/** The text between a marked section's open and close, or "" when absent. */
function sectionBetween(prompt, open, close) {
  const start = prompt.indexOf(open);
  if (start < 0) return "";
  const end = prompt.indexOf(close, start);
  return end < 0 ? prompt.slice(start + open.length) : prompt.slice(start + open.length, end);
}

let prompts = [];
const promptRecorder = {
  name: "codemode-prompt-recorder",
  factory: (api) => {
    api.on("before_agent_start", (event) => {
      prompts.push(String(event.systemPrompt ?? ""));
      return undefined;
    });
  },
};

async function buildSession(modules, { activateGrep = false, withCodemodeTool = true } = {}) {
  process.env.BRAID_MODULES = modules;
  const cwd = mkdtempSync(join(tmpdir(), "codemode-cwd-"));
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(
    join(cwd, "src", "alpha.ts"),
    "export const NEEDLE = 1;\nexport const other = 2;\n",
  );
  writeFileSync(
    join(cwd, "src", "beta.ts"),
    'import { NEEDLE } from "./alpha";\nconsole.log(NEEDLE);\n',
  );

  const settingsManager = SettingsManager.create(cwd, AGENT_DIR);
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: AGENT_DIR,
    settingsManager,
    extensionFactories: [...builtInExtensions, promptRecorder, telegramStub],
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: [
      join(REPO_DIST, "index.js"),
      CONTRIB_ENTRY,
      "builtin:tool-search",
      ...(withCodemodeTool ? ["builtin:codemode"] : []),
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
  if (activateGrep) {
    // pi's born set is read/bash/edit/write; `grep` is declared only once
    // something activates it. The script below searches like a model would.
    session.setActiveToolsByName([...session.getActiveToolNames(), "grep"]);
  }
  return { session, cwd };
}

/** With a directory, the two assembled prompts are written there for a diff. */
function dumpPrompts(offPromptText, onPromptText) {
  const dir = process.env.CODEMODE_DUMP_DIR;
  if (!dir) return;
  writeFileSync(join(dir, "off-prompt.txt"), offPromptText);
  writeFileSync(join(dir, "on-prompt.txt"), onPromptText);
}

let failed = 0;
async function check(name, fn) {
  await test(name, async () => {
    try {
      await fn();
    } catch (error) {
      failed++;
      console.error(`\n  [${name}] ${error.message}`);
      throw error;
    }
  });
}


/** One text-only turn: braid's housekeeping may take several requests. */
function textResponses() {
  const respond = () => fauxAssistantMessage("ok");
  return Array.from({ length: 8 }, () => respond);
}

async function settle(session, label) {
  fauxCore.setResponses(textResponses());
  await session.prompt(label);
}

// ── state off: today's surface ───────────────────────────────────────────────

const MANIFEST_ALWAYS = manifest.MANIFEST.filter((entry) => entry.alwaysOn).map((entry) => entry.id);

const off = await buildSession(MODULES_WITHOUT_RUNG, {
  activateGrep: true,
  withCodemodeTool: false,
});
await settle(off.session, "off");
const offTools = new Map(off.session.getAllTools().map((tool) => [tool.name, tool]));
const offDeclared = new Map(off.session.agent.state.tools.map((tool) => [tool.name, tool]));
const offPrompt = prompts[prompts.length - 1] ?? "";

await check("without the rung: the six tools are declared and active", () => {
  assert.ok(offPrompt.length > 1000, "the prompt was assembled");
  for (const name of FLIPPED) {
    const tool = offTools.get(name);
    assert.ok(tool, `${name} is registered`);
    assert.equal(tool.exposure, "direct", `${name} keeps pi's default exposure`);
    assert.ok(off.session.getActiveToolNames().includes(name), `${name} is active (declared)`);
    assert.ok(offDeclared.has(name), `${name} is in the tools channel`);
    if (BRAID_OWNED.includes(name)) {
      assert.ok(promptRow(offPrompt, name).length > 0, `${name} has a prompt row`);
    }
  }
  assert.equal(offTools.get("codemode"), undefined, "pi's codemode tool is not loaded here");
  assert.ok(MANIFEST_ALWAYS.includes("codemode"), "sanity: the rung is always-on");
  console.log(
    `\n  baseline (no rung): ${FLIPPED.length} tools declared ` +
      `(active ${off.session.getActiveToolNames().length}, callable ${off.session.getCallableToolNames().length}, ` +
      `codemode ${off.session.getActiveToolNames().includes("codemode") ? "active" : "absent"})`,
  );
  assert.ok(MANIFEST_ALWAYS.includes("codemode-guard"), "sanity: the guard is always-on");
});

await check("two builds of one state declare the same bytes", async () => {
  // Determinism is part of the method: a number the owner recomputes has to
  // reproduce, and a session-dependent declaration would move every total.
  const again = await buildSession(MODULES_WITHOUT_RUNG, {
    activateGrep: true,
    withCodemodeTool: false,
  });
  await settle(again.session, "off-again");
  const againDeclared = new Map(again.session.agent.state.tools.map((tool) => [tool.name, tool]));

  assert.deepEqual(
    [...againDeclared.keys()].sort(),
    [...offDeclared.keys()].sort(),
    "the same tools are declared",
  );
  const drift = [...againDeclared.keys()].filter(
    (name) => declarationBytes(againDeclared.get(name)) !== declarationBytes(offDeclared.get(name)),
  );
  assert.deepEqual(drift, [], "no declaration changes between two builds of one state");
  console.log(`\n  determinism: ${againDeclared.size} declarations, ${drift.length} differing`);
});

// ── state on: the rung ───────────────────────────────────────────────────────

const on = await buildSession(MODULES_DEFAULT, { activateGrep: true });
await settle(on.session, "on");
const onTools = new Map(on.session.getAllTools().map((tool) => [tool.name, tool]));
const onDeclared = new Map(on.session.agent.state.tools.map((tool) => [tool.name, tool]));
const onPrompt = prompts[prompts.length - 1] ?? "";
const codemodeDeclared = onDeclared.get("codemode");
dumpPrompts(offPrompt, onPrompt);

await check("module on: the six flip to codemode exposure and leave the active set", () => {
  assert.ok(codemodeDeclared, "codemode is declared (the switch activated it)");
  console.log(
    `\n  switch on: active ${on.session.getActiveToolNames().length}, ` +
      `callable ${on.session.getCallableToolNames().length} (the six leave the declared set, none leaves the callable one)`,
  );
  for (const name of FLIPPED) {
    const tool = onTools.get(name);
    assert.ok(tool, `${name} is registered`);
    assert.equal(tool.exposure, "codemode", `${name} is script-only`);
    assert.ok(!on.session.getActiveToolNames().includes(name), `${name} is not active`);
    assert.ok(!onDeclared.has(name), `${name} is absent from the tools channel`);
    assert.equal(promptRow(onPrompt, name), "", `${name} renders no prompt row`);
    // pi 1.9.0 names script tools inside the <codemode> section (a catalog
    // section when the inline budget fits them, else the unlisted line), so
    // the fixture pins the section, not absence: every hit on the name sits
    // inside <codemode> and none outside it.
    const section = sectionBetween(onPrompt, "<codemode>", "</codemode>");
    const outside = onPrompt.slice(0, onPrompt.indexOf("<codemode>")) +
      onPrompt.slice(onPrompt.indexOf("</codemode>") + "</codemode>".length);
    assert.ok(new RegExp(`\\b${name}\\b`).test(section), `${name} is named inside the codemode section`);
    assert.equal(
      (outside.match(new RegExp(`\\b${name}\\b`, "g")) ?? []).length,
      0,
      `${name} appears nowhere outside the codemode section`,
    );
  }
});

await check("module on: codemode's declaration lists every flipped tool", () => {
  // pi 1.9.0 renders the catalog at loadout time into the prompt's <codemode>
  // section; the declared description is the catalog-free base. What the
  // model reads is the section, so the pin reads it there.
  const section = sectionBetween(onPrompt, "<codemode>", "</codemode>");
  assert.ok(section.length > 0, "the prompt carries a codemode section");
  for (const name of FLIPPED) {
    assert.match(section, new RegExp("### `" + name + "`"), `${name} has a catalog section`);
    assert.match(section, new RegExp(`${name}\\(args:`), `${name} has a call sample`);
  }
});

await check("module on: the byte ledger accounts for the whole delta", () => {
  assert.equal(offDeclared.get("codemode"), undefined, "codemode carried no declaration before");

  const removed = FLIPPED.reduce((sum, name) => sum + declarationBytes(offDeclared.get(name)), 0);
  const remaining = [...onDeclared.keys()].filter((name) => name !== "codemode");
  const annotationTax = remaining.reduce(
    (sum, name) =>
      sum + (declarationBytes(onDeclared.get(name)) - declarationBytes(offDeclared.get(name))),
    0,
  );
  const codemodeBytes = declarationBytes(codemodeDeclared);

  const offTotal = [...offDeclared.values()].reduce((sum, tool) => sum + declarationBytes(tool), 0);
  const onTotal = [...onDeclared.values()].reduce((sum, tool) => sum + declarationBytes(tool), 0);

  // The decomposition has to add up to the measured totals; a missed tool or a
  // renamed one shows up as a mismatch instead of as a plausible number.
  assert.equal(
    onTotal - offTotal,
    codemodeBytes + annotationTax - removed,
    "tools-channel delta = codemode's declaration + annotations on the tools that stay - declarations removed",
  );

  const catalogOf = (name) => {
    const description = codemodeDeclared.description;
    const start = description.indexOf("### `" + name + "`");
    if (start < 0) return 0;
    const next = description.indexOf("\n### `", start + 1);
    return (next < 0 ? description.length : next) - start;
  };

  console.log("\n  per-tool ledger (bytes):");
  console.log("   tool                declaration  catalog  prompt row   net");
  for (const name of FLIPPED) {
    const declaration = declarationBytes(offDeclared.get(name));
    const catalog = catalogOf(name);
    const row = promptRow(offPrompt, name).length + (promptRow(offPrompt, name) ? 1 : 0);
    console.log(
      `   ${name.padEnd(18)} ${String(declaration).padStart(11)} ${String(catalog).padStart(8)} ${String(row).padStart(11)} ${String(catalog - declaration - row).padStart(6)}`,
    );
  }
  console.log(
    `   total: declarations -${removed}, catalog +${FLIPPED.reduce((sum, name) => sum + catalogOf(name), 0)}, ` +
      `prompt rows -${FLIPPED.reduce((sum, name) => sum + (promptRow(offPrompt, name) ? promptRow(offPrompt, name).length + 1 : 0), 0)}, ` +
      `annotations on the ${remaining.length} tools that stay +${annotationTax}, codemode's own declaration +${codemodeBytes}`,
  );
  console.log(
    `   tools channel ${offTotal} -> ${onTotal} (${onTotal - offTotal >= 0 ? "+" : ""}${onTotal - offTotal}); ` +
      `system prompt ${offPrompt.length} -> ${onPrompt.length} (${onPrompt.length - offPrompt.length})`,
  );
});

/**
 * One script, one fresh session. A session per scenario costs a second and buys
 * determinism: braid's post-turn work can issue its own provider request, and a
 * session reused across prompts hands that request the response meant for the
 * script.
 */
async function scriptScenario(script, callId) {
  const { session, cwd } = await buildSession(MODULES_DEFAULT, { activateGrep: true });
  fauxCore.setResponses([
    fauxAssistantMessage([fauxToolCall("codemode", { code: script }, { id: callId })], {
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
  return { result, text, nested: result.nestedCalls?.calls ?? [], cwd };
}

await check("a script reaches each flipped tool once, and the record names them", async () => {
  const script = `
const attempt = async (call) => {
  try { return String(await call()).slice(0, 120); } catch (error) { return "ERROR: " + error.message.slice(0, 120); }
};
const out = {};
out.workspace_snapshot = await attempt(() => tools.workspace_snapshot({ action: "capture", reason: "script reach check" }));
out.explore_paths = await attempt(() => tools.explore_paths({ hypothesis_1: "NEEDLE is in src/alpha.ts because it is defined there", hypothesis_2: "NEEDLE is used in src/beta.ts because it is imported" }));
out.conflict_qa = await attempt(() => tools.conflict_qa({ action: "list" }));
out.design_audit = await attempt(() => tools.design_audit({ target: "/nonexistent-page.html" }));
out.design_board = await attempt(() => tools.design_board({ variants: [{ name: "a", path_or_html: "/nonexistent-page.html" }] }));
out.visual_judge = await attempt(() => tools.visual_judge({ target: "/nonexistent-page.html" }));
return JSON.stringify(out);
`;
  const { text, nested } = await scriptScenario(script, "call_reach");
  const reached = nested.map((call) => call.name);
  assert.deepEqual(reached.sort(), [...FLIPPED].sort(), "one nested call per flipped tool");
  for (const call of nested) {
    assert.match(call.id, /^call_reach\/\d+$/, "nested ids are `<parent>/<n>`");
    assert.notEqual(call.error, "unknown tool", `${call.name} is a real tool`);
  }
  const out = JSON.parse(text.slice(text.indexOf("{")));
  // Three tools do real work here; the design three answer with their own
  // precondition message (no page at that path), which is what they would tell
  // the model too - the point is that the call reached them.
  assert.match(out.workspace_snapshot, /snapshot/i);
  assert.match(out.explore_paths, /Hypothesis|alpha\.ts/);
  assert.match(out.conflict_qa, /conflict/i);
  for (const name of ["design_audit", "design_board", "visual_judge"]) {
    assert.match(out[name], new RegExp(`^ERROR: ${name}: .*nonexistent-page\\.html`));
  }
  console.log(`\n  reached: ${reached.join(", ")}`);
});

await check("one script does grep, two reads, an edit and a gate", async () => {
  const script = `
const hits = await tools.grep({ pattern: "NEEDLE", path: "src" });
const raw = String(hits);
const files = [...new Set(raw.match(/[A-Za-z0-9_.-]+\\.ts/g) ?? [])].sort().map((name) => "src/" + name);
if (files.length < 2) throw new Error("expected two files, got " + JSON.stringify(raw).slice(0, 200));
const first = await tools.read({ path: files[0], offset: 1, limit: 5 });
const second = await tools.read({ path: files[1], offset: 1, limit: 5 });
await tools.edit({ path: files[0], oldText: "NEEDLE = 1", newText: "NEEDLE = 42" });
const gate = await tools.run({ argv: ["grep", "-c", "NEEDLE", files[0]], timeout_ms: 5000 });
const exit = Number((String(gate).match(/^exit (\\d+)/) ?? [])[1]);
return JSON.stringify({ files, exit, first: String(first).length, second: String(second).length });
`;
  const { text, nested, cwd } = await scriptScenario(script, "call_batch");
  assert.match(text, /^Script completed/, `the script completed (${text.slice(0, 600)})`);
  assert.deepEqual(
    nested.map((call) => call.name),
    ["grep", "read", "read", "edit", "run"],
    "the batch is one call per step, in order",
  );
  assert.ok(nested.every((call) => call.status === "ok"), "every step succeeded");
  const out = JSON.parse(text.slice(text.indexOf("{")));
  assert.deepEqual(out.files, ["src/alpha.ts", "src/beta.ts"], "grep named the two files");
  assert.equal(out.exit, 0, "the gate's exit came back to the script");
  assert.equal(
    readFileSync(join(cwd, "src", "alpha.ts"), "utf-8").split("\n")[0],
    "export const NEEDLE = 42;",
    "the edit landed on disk",
  );
  console.log(`\n  gate exit ${out.exit}, edited src/alpha.ts, ${nested.length} nested calls in one model call`);
  console.log(
    "  nestedCalls: " +
      JSON.stringify(nested.map((call) => ({ id: call.id, name: call.name, status: call.status }))),
  );
});

await check("the closed tools refuse, and nothing runs", async () => {
  const script = `
const out = {};
try { out.bash = "NO REFUSAL: " + String(await tools.bash({ command: "echo hi" })).slice(0, 80); }
catch (error) { out.bash = "REFUSED: " + error.message; }
try { out.telegram_send = "NO REFUSAL: " + String(await tools.telegram_send({ text: "hi" })).slice(0, 80); }
catch (error) { out.telegram_send = "REFUSED: " + error.message; }
try { out.orchestrate = "NO REFUSAL: " + String(await tools.orchestrate({ action: "verify-and-merge", workerId: "w1" })).slice(0, 80); }
catch (error) { out.orchestrate = "REFUSED: " + error.message; }
return JSON.stringify(out);
`;
  const { text, nested } = await scriptScenario(script, "call_closed");
  const out = JSON.parse(text.slice(text.indexOf("{")));
  for (const { name } of CLOSED_CALLS) {
    assert.match(out[name], /^REFUSED: /, `${name} was refused`);
    assert.match(out[name], /not reachable from a codemode script/, "the refusal names the rule");
  }
  assert.match(out.orchestrate, /verify-and-merge/, "the refusal names the action");
  assert.deepEqual(
    nested.map((call) => [call.name, call.status]),
    CLOSED_CALLS.map(({ name }) => [name, "error"]),
    "each refusal is an errored nested call, not an execution",
  );
  console.log(`\n  refusals: ${CLOSED_CALLS.map(({ name }) => name).join(", ")}`);
  for (const { name } of CLOSED_CALLS) console.log(`   ${name}: ${out[name]}`);
});

await check("the deny rules cover the families no session here registers", () => {
  const { scriptCallRefusal } = codemodeModule;
  for (const name of [
    "bash",
    "powershell",
    "telegram_send",
    "telegram_poller",
    "herdr_pane",
    "tunnel_status",
    "v2raytun_status",
  ]) {
    assert.match(scriptCallRefusal(name, {}) ?? "", /not reachable/, `${name} is closed`);
  }
  assert.ok(scriptCallRefusal("git", { write: true }), "a repository write is closed");
  assert.equal(scriptCallRefusal("git", { write: false }), undefined, "a read-only git call is open");
  assert.equal(scriptCallRefusal("read", { path: "x" }), undefined, "ordinary tools stay open");
  assert.equal(
    scriptCallRefusal("orchestrate", { action: "close-worker" }),
    undefined,
    "the generic layer decides no action vocabulary",
  );
});

await check("the domain that owns an action vocabulary registers its refusal", () => {
  const { orchestrateScriptRefusal, ORCHESTRATE_TOOL } = orchestratePolicy;
  assert.equal(ORCHESTRATE_TOOL, "orchestrate", "the tool name has one home");
  assert.match(orchestrateScriptRefusal("close-worker") ?? "", /not reachable/, "closing is closed");
  assert.match(orchestrateScriptRefusal("verify-and-merge") ?? "", /not reachable/, "merging is closed");
  assert.equal(orchestrateScriptRefusal("list-workers"), undefined, "reading the fleet stays open");
  assert.equal(orchestrateScriptRefusal("update-worker"), undefined, "an update stays open");
  assert.equal(orchestrateScriptRefusal(undefined), undefined, "a missing action is the schema's job");

  // The wiring the guard reads: loading the extension must have registered it,
  // and the registry answers the same words the domain does.
  const registered = policyRegistry.scriptCallPolicyRefusal(ORCHESTRATE_TOOL, {
    action: "close-worker",
  });
  assert.equal(registered, orchestrateScriptRefusal("close-worker"), "the registry serves the domain's text");
  assert.equal(
    policyRegistry.scriptCallPolicyRefusal("read", { path: "x" }),
    undefined,
    "a tool with no registered policy is not narrowed",
  );
});

// The suite reads this file's exit status; node:test's own summary is written
// asynchronously, so wait for stdout to drain before leaving the process.
process.exitCode = failed > 0 ? 1 : 0;
if (process.env.CODEMODE_KEEP_ALIVE !== "1") {
  setTimeout(() => process.exit(process.exitCode ?? 0), 250);
}
