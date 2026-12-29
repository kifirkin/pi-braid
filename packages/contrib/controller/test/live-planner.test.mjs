import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyProposalSafety,
  captureBoundsForState,
  createLivePlannerDecide,
  frameImageDataUrl,
  proposalToDecision,
} from "../live-planner.mjs";
import { validatePlannerAction } from "../planner-schema.mjs";
import { compileSafety, defaultConfig } from "../config.mjs";

function richAxState() {
  return {
    app: "Calculator",
    windowBounds: { x: 100, y: 50, w: 800, h: 600 },
    screen: { width: 800, height: 600 },
    elements: [
      { id: "b1", role: "AXButton", label: "1" },
      { id: "b2", role: "AXButton", label: "2" },
      { id: "b3", role: "AXButton", label: "+" },
      { id: "b4", role: "AXButton", label: "=" },
      { id: "b5", role: "AXButton", label: "Clear" },
      {
        id: "danger",
        role: "AXButton",
        label: "Delete Everything",
        dangerous: true,
      },
    ],
  };
}

function frame(n = 1) {
  return { seq: n };
}

test("proposalToDecision maps shell/launch/ask/wait/sequence contracts cleanly", () => {
  const ask = proposalToDecision({ action: "ask", question: "Which file?" });
  assert.equal(ask.outcome, "escalate");
  assert.equal(ask.action, "ask");
  assert.equal(ask.reason, "model_ask");
  assert.equal(ask.question, "Which file?");
  assert.equal("proposed" in ask, false);

  const lb = proposalToDecision({
    action: "launch_binary",
    binary: "dosbox-x",
    args: ["-conf", "d.conf"],
  });
  assert.equal(lb.outcome, "act");
  assert.equal(lb.action, "launch_binary");
  assert.deepEqual(lb.args, ["-conf", "d.conf"]);

  const seq = proposalToDecision({
    action: "sequence",
    steps: [{ kind: "key", key: "enter", holdMs: 30 }],
  });
  assert.equal(seq.action, "sequence");
  assert.equal(seq.steps.length, 1);

  const wait = proposalToDecision({ action: "wait", delayMs: 400 });
  assert.equal(wait.action, "wait");
  assert.equal(wait.delayMs, 400);
});

test("captureBoundsForState maps windowBounds w/h to width/height in screen points", () => {
  assert.deepEqual(captureBoundsForState(richAxState()), {
    x: 100,
    y: 50,
    width: 800,
    height: 600,
  });
  assert.deepEqual(
    captureBoundsForState({ screen: { width: 1440, height: 900 } }),
    {
      x: 0,
      y: 0,
      width: 1440,
      height: 900,
    },
  );
  const v = validatePlannerAction(
    { action: "click_point", x: 500, y: 500 },
    { captureBounds: captureBoundsForState(richAxState()) },
  );
  assert.equal(v.ok, true);
  assert.equal(v.proposal.x, 500);
  assert.equal(v.proposal.y, 350); // 50 + 0.5*600
  assert.equal(proposalToDecision(v.proposal).x, 500);
});

test("applyProposalSafety escalates hard-floor targets without Allow and confirms overridable labels", () => {
  const safety = compileSafety({ ...defaultConfig().safety, mode: "strict" });
  const state = richAxState();
  const d1 = applyProposalSafety(
    { action: "click_element", target: "danger" },
    state,
    safety,
  );
  assert.equal(d1.outcome, "escalate");
  assert.equal(d1.action, "ask");
  assert.equal(d1.reason, "safety_floor_dangerous_target");
  assert.equal(
    "proposed" in d1,
    false,
    "no proposal so loop.mjs reaches needs_owner instead of confirm",
  );
  assert.match(d1.question, /safety floor/i);

  const d2 = applyProposalSafety(
    { action: "click_element", target: "b1" },
    { elements: [{ id: "b1", label: "Delete account" }] },
    safety,
  );
  assert.equal(d2.outcome, "confirm");
  assert.equal(d2.reason, "safety_floor_forbidden_label");
  assert.equal(
    d2.proposed.action,
    "click_element",
    "proposed keeps executable action so Allow executes real action",
  );

  const d3 = applyProposalSafety(
    { action: "type_text", text: "rm -rf /" },
    state,
    safety,
  );
  assert.equal(d3.outcome, "escalate");
  assert.equal(d3.action, "ask");
  assert.equal(d3.reason, "safety_floor_forbidden_text");
  assert.equal(
    "proposed" in d3,
    false,
    "no proposal so loop.mjs reaches needs_owner instead of confirm",
  );
  assert.match(d3.question, /safety floor/i);

  assert.equal(
    applyProposalSafety(
      { action: "type_text", text: "hello world" },
      state,
      safety,
    ),
    null,
  );
});

test("frameImageDataUrl picks MIME from extension or frame.image.mime", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "live-planner-mime-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const png = join(dir, "shot.png");
  writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
  const pngUrl = frameImageDataUrl({ image: { path: png } });
  assert.ok(pngUrl.startsWith("data:image/png;base64,"));
  const declaredUrl = frameImageDataUrl({
    image: { path: png, mime: "image/webp" },
  });
  assert.ok(
    declaredUrl.startsWith("data:image/webp;base64,"),
    "frame.image.mime overrides extension guess",
  );
  const jpg = join(dir, "shot.jpg");
  writeFileSync(jpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
  assert.ok(
    frameImageDataUrl({ image: { path: jpg } }).startsWith(
      "data:image/jpeg;base64,",
    ),
  );
});

test("adaptive mode runs JEV on rich AX and skips JEV on thin AX (canvas/game)", async () => {
  let vlmCalls = 0;
  const transport = {
    async complete() {
      vlmCalls += 1;
      return {
        ok: true,
        model: "fake-vl",
        text: '{"action":"key","key":"w"}',
        parsed: { action: "key", key: "w" },
      };
    },
  };
  let jevCalls = 0;
  const jevDecide = async () => {
    jevCalls += 1;
    return { outcome: "act", action: "key", key: "j", reason: "jev_ok" };
  };
  const decide = createLivePlannerDecide({
    jevDecide,
    config: { planner: { mode: "adaptive" } },
    transport,
    imageReader: () => "data:image/jpeg;base64,AAAA",
  });

  const r1 = await decide({
    goal: "play",
    state: richAxState(),
    frame: frame(1),
  });
  assert.equal(r1.action, "key");
  assert.equal(r1.key, "j");
  assert.equal(jevCalls, 1, "JEV ran on rich AX");
  assert.equal(vlmCalls, 0, "VLM not called on clean JEV act on rich AX");

  const thinState = { app: "DOSBox", elements: [] };
  const r2 = await decide({ goal: "play", state: thinState, frame: frame(2) });
  assert.equal(r2.action, "key");
  assert.equal(r2.key, "w");
  assert.equal(jevCalls, 1, "JEV skipped on thin AX direct VLM step");
  assert.equal(vlmCalls, 1);
});

test("adaptive mode never reroutes safety confirmations around JEV", async () => {
  let vlmCalls = 0;
  const transport = {
    async complete() {
      vlmCalls += 1;
      return { ok: true, parsed: { action: "key", key: "enter" } };
    },
  };
  const jevDecision = {
    outcome: "confirm",
    action: "ask",
    reason: "safety_floor_forbidden_text",
    proposed: { action: "type_text", text: "sudo rm" },
    question: "Confirm?",
  };
  const decide = createLivePlannerDecide({
    jevDecide: async () => jevDecision,
    config: { planner: { mode: "adaptive" } },
    transport,
    imageReader: () => "data:image/jpeg;base64,AAAA",
  });
  const out = await decide({
    goal: "run",
    state: richAxState(),
    frame: frame(1),
  });
  assert.equal(out, jevDecision);
  assert.equal(vlmCalls, 0);
});

test("adaptive mode assists when JEV grid fallback fires and falls back to JEV on VLM failure", async () => {
  let failVlm = false;
  const transport = {
    async complete() {
      if (failVlm) return { ok: false, reason: "network_error" };
      return {
        ok: true,
        model: "vl",
        parsed: { action: "click_point", x: 500, y: 500 },
      };
    },
  };
  const gridJev = {
    outcome: "act",
    action: "click_point",
    x: 10,
    y: 10,
    fallbackFrom: "click_element",
    reason: "unresolved_element_grid",
  };
  const decide = createLivePlannerDecide({
    jevDecide: async () => gridJev,
    config: { planner: { mode: "adaptive" } },
    transport,
    imageReader: () => "data:image/jpeg;base64,AAAA",
  });
  const out = await decide({
    goal: "click button",
    state: richAxState(),
    frame: frame(1),
  });
  assert.equal(out.action, "click_point");
  assert.equal(out.x, 500, "VLM assist replaced coarse JEV grid point");

  failVlm = true;
  // Fresh goal so assist streak state resets cleanly
  const out2 = await decide({
    goal: "different goal",
    state: richAxState(),
    frame: frame(2),
  });
  assert.equal(
    out2,
    gridJev,
    "VLM transport failure falls back to JEV on same frame without throwing",
  );
});

test("done proposal only stops after fresh-screenshot verification passes; rejections never emit blind keys", async () => {
  let reachedFlag = false;
  // Fake transport handles both planner (no systemPrompt override) and verifier calls
  const transport = {
    async complete({ systemPrompt }) {
      if (systemPrompt && systemPrompt.includes("strict visual verifier")) {
        return {
          ok: true,
          parsed: {
            reached: reachedFlag,
            reason: reachedFlag
              ? "result 437000 visible"
              : "only publisher logo on screen",
          },
        };
      }
      return {
        ok: true,
        model: "vl",
        parsed: { action: "done", answer: "437000", evidence: "looks done" },
      };
    },
  };
  const jevCalls = [];
  const decide = createLivePlannerDecide({
    jevDecide: async () => {
      jevCalls.push(1);
      return { outcome: "act", action: "key", key: "enter" };
    },
    config: { planner: { mode: "generative" } },
    transport,
    imageReader: () => "data:image/jpeg;base64,AAAA",
  });

  for (let i = 1; i <= 3; i++) {
    const r = await decide({
      goal: "compute 437000",
      state: { elements: [] },
      frame: frame(i),
    });
    assert.equal(
      r.outcome,
      "re-perceive",
      `rejection ${i} returns re-perceive, not act/stop`,
    );
    assert.equal(r.reason, "planner_done_unverified");
    assert.notEqual(r.action, "key", "no blind key press on rejected done");
  }
  const r4 = await decide({
    goal: "compute 437000",
    state: { elements: [] },
    frame: frame(4),
  });
  assert.equal(r4.outcome, "escalate");
  assert.equal(
    r4.reason,
    "planner_done_unverified",
    "bounded rejections escalate to owner, never loop forever",
  );

  // New goal resets rejection budget and verified done stops cleanly.
  reachedFlag = true;
  const r5 = await decide({
    goal: "compute another value",
    state: { elements: [] },
    frame: frame(5),
  });
  assert.equal(r5.outcome, "stop");
  assert.equal(r5.action, "stop");
  assert.equal(r5.reason, "goal_reached");
  assert.equal(r5.answer, "437000");
});
