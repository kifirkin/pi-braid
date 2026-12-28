import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "post-compact-hygiene-home-"));
process.env.HOME = HOME;
process.env.BRAID_HOME = join(HOME, "braid");

const { collectLiveDensityEntries, evaluateContextDensity } = await import(
  "../../../dist/lib/detection/context-density.js"
);
const { countLiveBranchEntries } = await import(
  "../../../dist/extensions/memory/context-manager/handlers/rotation.js"
);
const { registerAgentEndApiErrorHandler: registerEnforcementApiError, isSyntheticModelFallbackError } = await import(
  "../../../dist/extensions/enforcement/handlers/register-agent-end-api-error.js"
);
const { registerAgentEndApiErrorHandler: registerCmApiError } = await import(
  "../../../dist/extensions/memory/context-manager/handlers/events.js"
);
const { registerAgentEndRetryHandler } = await import(
  "../../../dist/extensions/memory/context-manager/handlers/events.js"
);
const { getState } = await import("../../../dist/extensions/enforcement/state.js");

function entry(id, text) {
  return { id, type: "message", message: { role: "user", content: text } };
}

test("density and live depth ignore pre-compaction branch history", () => {
  const branch = [];
  for (let i = 0; i < 400; i++) branch.push(entry(`old${i}`, "identical repeated old tool output block")); // compacted away
  branch.push({ type: "compaction", id: "c1", firstKeptEntryId: "keep0", summary: "Summary of earlier 400 entries: owner goal and fixes." });
  branch.push(entry("keep0", "fresh live message zero that is distinct"));
  branch.push(entry("keep1", "another distinct live message after compaction with different text"));

  assert.equal(countLiveBranchEntries(branch), 2);
  assert.equal(countLiveBranchEntries(branch.slice(0, 30)), 30, "no compaction -> full branch count");

  const live = collectLiveDensityEntries({ getBranch: () => branch });
  assert.equal(live.length, 3, "summary + 2 kept entries, not 402 old entries");
  const ctx = { model: { contextWindow: 1_000_000 }, sessionManager: { getBranch: () => branch } };
  const density = evaluateContextDensity(ctx);
  assert.equal(density.duplicates, 0, "400 compacted-away identical messages never counted as live duplicates");
});

test("model-fallback synthetic retry text emits zero API-error whispers and does not bump validationFailures", async () => {
  const handlers = [];
  const pi = { on: (_evt, h) => handlers.push(h), sendMessage() { throw new Error("must not send"); } };
  registerEnforcementApiError(pi);
  registerCmApiError(pi);
  registerAgentEndRetryHandler(pi);

  const sid = `/tmp/synth-${Date.now()}.jsonl`;
  const ctx = {
    cwd: HOME,
    ui: { notify() {}, setStatus() {} },
    sessionManager: { getSessionId: () => sid, getSessionFile: () => sid },
  };
  const st = getState(ctx);
  st.enforcementActive = true;
  st.lastNudgeTime = 0;
  st.nudgeCooldownMs = 1;
  const beforeFailures = st.validationFailures || 0;

  for (const h of handlers) {
    await h(
      {
        messages: [
          { role: "user", content: "do work" },
          {
            role: "assistant",
            stopReason: "error",
            provider: "kimi-coding",
            model: "k3.2-flash",
            content: [],
            errorMessage:
              "Provider returned error; model-fallback moved this session from kimi-coding/k3.2-flash to commandcode/deepseek/deepseek-v4.1-flash and is retrying the turn there.",
          },
        ],
      },
      ctx,
    );
  }
  assert.equal(isSyntheticModelFallbackError("model-fallback moved this session"), true);
  assert.equal(st.validationFailures || 0, beforeFailures, "synthetic retry notice does not count as validation failure");
});

test("ordinary real API error produces at most ONE whisper across both context-manager and enforcement handlers", async () => {
  const sent = [];
  const enfHandlers = [];
  const cmHandlers = [];
  const piEnf = { on: (_e, h) => enfHandlers.push(h), sendMessage: (p, o) => sent.push({ p, o }), sendUserMessage: (t, o) => sent.push({ t, o }) };
  const piCm = { on: (_e, h) => cmHandlers.push(h), sendMessage: (p, o) => sent.push({ p, o }) };
  registerEnforcementApiError(piEnf);
  registerCmApiError(piCm);

  const sid = `/tmp/real-${Date.now()}.jsonl`;
  const ctx = {
    cwd: HOME,
    ui: { notify() {}, setStatus() {} },
    sessionManager: { getSessionId: () => sid, getSessionFile: () => sid },
  };
  const st = getState(ctx);
  st.enforcementActive = true;
  st.lastNudgeTime = 0;
  st.nudgeCooldownMs = 1;

  const event = {
    messages: [
      { role: "user", content: "work" },
      { role: "assistant", stopReason: "error", provider: "test", model: "m", content: [], errorMessage: "billing insufficient_quota invalid_api_key 401 nonretryable-xyz-999" },
    ],
  };
  for (const h of [...enfHandlers, ...cmHandlers]) {
    await h(event, ctx);
  }
  const apiErrorWhispers = sent.filter((s) => {
    const txt = String(s.p?.content?.[0]?.text ?? s.t ?? "");
    return /API error ended the run|run ended with an API error/.test(txt);
  });
  assert.ok(apiErrorWhispers.length <= 1, `expected at most 1 API error whisper, got ${apiErrorWhispers.length}: ${JSON.stringify(sent).slice(0, 400)}`);
  for (const s of apiErrorWhispers) {
    assert.ok(!String(s.p?.content?.[0]?.text ?? "").includes("memory_store(content="), "never tells agent to store API errors in memory");
  }
});

test.after(() => {
  rmSync(HOME, { recursive: true, force: true });
});
