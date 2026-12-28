/**
 * An empty completion is named, not printed as nothing.
 *
 * A provider can answer with an empty body and no error: content is [], there
 * is no tool call, and the usage record accounts for no tokens. The turn ends
 * on "stop", the process exits 0, and nothing used to react — the overflow
 * branch needs an error and text to read.
 *
 * The fixture drives the REAL turn_end loop (dispatchTurnEndLoop) on a mock
 * pi+ctx, with the braid tree and the home directory pinned into a tmpdir
 * before any dist module loads, and reads the module's own log buffer for the
 * diagnostic. It carries the brief's five shape bars, a clause control (the
 * delivered shapes a rule written on emptiness alone would flag), and the
 * mandatory planted control: the same cases through a copy of the built
 * module whose recognition is disabled, where the empty case and the
 * absent-usage case must go silent.
 *
 * Run: node --test test/runtime/enforcement/test-empty-completion-named.mjs
 * (built first: npm run build)
 */

import { after, test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");
const D = join(ROOT, "dist");
const HANDLER_FILE = join(D, "extensions", "enforcement", "handlers", "turn-end-handler.js");

// braid folds os.homedir() into its path constants at import, and enforcement
// state is keyed on the session file. Pin both before any dist module loads so
// the run touches nothing of the owner's tree.
const SANDBOX = mkdtempSync(join(tmpdir(), "empty-completion-"));
process.env.HOME = SANDBOX;
process.env.BRAID_HOME = join(SANDBOX, "braid");
mkdirSync(process.env.BRAID_HOME, { recursive: true });

const TURN = 7;
const PROVIDER = "fixture-provider";
const MODEL = "fixture-model";
const DIAGNOSTIC = /empty completion/i;

const { describeEmptyCompletion, dispatchTurnEndLoop } = await import(
  pathToFileURL(HANDLER_FILE).href
);
const { clearLogBuffer, getLogBuffer } = await import(
  pathToFileURL(join(D, "lib", "core", "logger.js")).href
);
const { getState } = await import(pathToFileURL(join(D, "extensions", "enforcement", "state.js")).href);
const { _resetForTests } = await import(
  pathToFileURL(join(D, "lib", "enforcement", "turn-dedup.js")).href
);

after(() => rmSync(SANDBOX, { recursive: true, force: true }));

/**
 * The five bars, as the messages a provider actually hands the loop. Each
 * carries a provider and a model so the diagnostic's own fields are checkable;
 * nothing in the rule reads them.
 */
function shapes() {
  return {
    // 1. the defect: an empty body, zeroed usage, no error.
    empty: {
      role: "assistant",
      provider: PROVIDER,
      model: MODEL,
      content: [],
      usage: { input: 0, output: 0, totalTokens: 0 },
      stopReason: "stop",
    },
    // 2. a delivered reply.
    text: {
      role: "assistant",
      provider: PROVIDER,
      model: MODEL,
      content: [{ type: "text", text: "lane ok" }],
      usage: { input: 120, output: 4, totalTokens: 124 },
      stopReason: "stop",
    },
    // 3. the majority shape: every normal tool-using turn.
    toolCall: {
      role: "assistant",
      provider: PROVIDER,
      model: MODEL,
      content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
      usage: { input: 900, output: 30, totalTokens: 930 },
      stopReason: "toolUse",
    },
    // 4. an empty text block over non-zero usage.
    blankText: {
      role: "assistant",
      provider: PROVIDER,
      model: MODEL,
      content: [{ type: "text", text: "  " }],
      usage: { input: 500, output: 0, totalTokens: 500 },
      stopReason: "stop",
    },
    // 5. no usage record at all: absence is not evidence of delivery.
    absentUsage: {
      role: "assistant",
      provider: PROVIDER,
      model: MODEL,
      content: [],
      stopReason: "stop",
    },
  };
}

let caseSeq = 0;

/**
 * A mock pi+ctx whose session file is unique per case (enforcement state is
 * keyed on it), with the turn boundary the handler expects: enforcement
 * active, a current turn, and the previous turn in history.
 */
function sandboxTurn() {
  const sessionFile = join(SANDBOX, `session-${caseSeq++}.jsonl`);
  const sent = [];
  const pi = {
    on() {},
    sendMessage(params) {
      sent.push(params);
    },
    sendUserMessage() {},
    registerTool() {},
    registerCommand() {},
  };
  const ctx = {
    cwd: SANDBOX,
    ui: { notify() {}, setStatus() {} },
    sessionManager: {
      getSessionFile: () => sessionFile,
      getSessionId: () => sessionFile,
      getBranch: () => [],
    },
  };
  const state = getState(ctx);
  state.enforcementActive = true;
  state.currentTurn = TURN;
  state.turnHistory.set(TURN - 1, {
    turnIndex: TURN - 1,
    plannedTools: [],
    actualTools: [],
    toolOutputs: [],
    scratchpadUpdated: false,
    memoryUpdated: false,
    sequenceRepetitionCount: 0,
    thinkCalledBeforeEdit: false,
    planCalledForBugFix: false,
  });
  _resetForTests();
  clearLogBuffer();
  return { pi, ctx };
}

/** Lines this module's logger recorded for an empty completion. */
function diagnosticsIn(entries) {
  return entries.filter(
    (entry) => entry.source === "enforcement:turn-end" && DIAGNOSTIC.test(entry.message),
  );
}

/** Drive the real loop for one turn and return its diagnostic lines. */
async function throughTurnEnd(message) {
  const { pi, ctx } = sandboxTurn();
  await dispatchTurnEndLoop(pi, { turnIndex: TURN, message, toolResults: [] }, ctx);
  return diagnosticsIn(getLogBuffer());
}

let mutantSeq = 0;

/**
 * Stage a mutated copy of the BUILT module into the sandbox: relative imports
 * are rewritten to absolute file URLs so the copy shares the real
 * dependencies and differs from dist only by `mutate`. A mutation whose
 * anchor no longer matches fails the fixture instead of silently passing.
 */
async function stageMutant(mutate) {
  const source = readFileSync(HANDLER_FILE, "utf-8");
  const mutated = mutate(source);
  assert.notEqual(mutated, source, "planted control: the mutation must apply to the built module");
  const rewritten = mutated.replace(
    /from "(\.[^"]+)"/g,
    (_match, spec) => `from "${pathToFileURL(resolve(dirname(HANDLER_FILE), spec)).href}"`,
  );
  const staged = join(SANDBOX, `turn-end-handler-mutant-${mutantSeq++}.mjs`);
  writeFileSync(staged, rewritten, "utf-8");
  return import(pathToFileURL(staged).href);
}

test("the five bars: only a nothing-delivered message is named", () => {
  const s = shapes();

  for (const name of ["empty", "absentUsage"]) {
    const line = describeEmptyCompletion(s[name], TURN);
    assert.ok(line, `${name} must be named`);
    assert.match(line, DIAGNOSTIC);
    assert.ok(line.includes(`provider=${PROVIDER}`), `${name}: names the provider (${line})`);
    assert.ok(line.includes(`model=${MODEL}`), `${name}: names the model (${line})`);
    assert.ok(line.includes(`turn=${TURN}`), `${name}: names the turn (${line})`);
  }

  for (const name of ["text", "toolCall", "blankText"]) {
    assert.equal(
      describeEmptyCompletion(s[name], TURN),
      null,
      `${name} is a delivered turn and must stay silent`,
    );
  }
});

test("the real turn_end loop emits exactly one line per empty completion", async () => {
  const s = shapes();

  for (const name of ["empty", "absentUsage"]) {
    const lines = await throughTurnEnd(s[name]);
    assert.equal(lines.length, 1, `${name}: exactly one diagnostic, got ${lines.length}`);
    assert.equal(lines[0].level, "warn", `${name}: at the module's diagnostic level`);
    assert.match(lines[0].message, DIAGNOSTIC);
    assert.ok(lines[0].message.includes(`provider=${PROVIDER}`), lines[0].message);
    assert.ok(lines[0].message.includes(`model=${MODEL}`), lines[0].message);
    assert.ok(lines[0].message.includes(`turn=${TURN}`), lines[0].message);
  }

  for (const name of ["text", "toolCall", "blankText"]) {
    assert.equal(
      (await throughTurnEnd(s[name])).length,
      0,
      `${name} is a delivered turn: the loop must stay silent`,
    );
  }
});

test("control: the text and tool-call exemptions keep a delivered turn silent", () => {
  const s = shapes();
  const zeroed = (message) => ({ ...message, usage: { input: 0, output: 0, totalTokens: 0 } });

  // A rule written on emptiness alone would flag both of these: content has
  // no text, and usage accounts for nothing. The exemptions, not luck, are
  // what keep them silent — and case 3 is the shape most real turns carry, so
  // a rule that flagged it would fire on the majority of turns.
  assert.equal(
    describeEmptyCompletion(zeroed(s.text), TURN),
    null,
    "text with zeroed usage is still a delivered turn",
  );
  assert.equal(
    describeEmptyCompletion(zeroed(s.toolCall), TURN),
    null,
    "a tool call with zeroed usage is still a delivered turn",
  );
});

test("planted control: with recognition disabled, cases 1 and 5 go silent", async () => {
  const disabled = await stageMutant((source) => {
    const anchor = "export function describeEmptyCompletion(message, turn) {";
    const occurrences = source.split(anchor).length - 1;
    assert.equal(occurrences, 1, `planted control: expected one recognition entry point, found ${occurrences}`);
    return source.replace(anchor, `${anchor}\n    return null; // planted control: recognition disabled`);
  });

  const s = shapes();
  for (const name of ["empty", "absentUsage"]) {
    assert.ok(describeEmptyCompletion(s[name], TURN), `${name}: the real rule names it`);
    assert.equal(
      disabled.describeEmptyCompletion(s[name], TURN),
      null,
      `${name} must redden when recognition is disabled, so the case is load-bearing`,
    );
  }
});

test("error and aborted turns with empty content are error turns, not empty completions", () => {
  const base = { role: "assistant", provider: PROVIDER, model: MODEL, content: [], usage: { input: 0, output: 0, totalTokens: 0 } };
  assert.equal(
    describeEmptyCompletion({ ...base, stopReason: "error", errorMessage: "Provider returned error; model-fallback moved this session" }, TURN),
    null,
    "model-fallback rewritten error turn must not emit a bogus empty-completion warning",
  );
  assert.equal(describeEmptyCompletion({ ...base, stopReason: "aborted" }, TURN), null, "aborted turn is not an empty completion");
});

