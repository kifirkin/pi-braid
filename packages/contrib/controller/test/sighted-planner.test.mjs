import test from "node:test";
import assert from "node:assert/strict";

import { compileSafety, defaultConfig } from "../config.mjs";
import {
  buildSightedUserContent,
  createSightedPlannerDecide,
  projectSightedElements,
} from "../sighted-planner.mjs";
import { createLivePlannerDecide } from "../live-planner.mjs";
import { applyProposalSafety } from "../live-planner.mjs";
import { createControllerLoop } from "../loop.mjs";
import { createExecutor } from "../executor.mjs";

function makeState(extra = {}) {
  return {
    app: "Calculator",
    window_title: "Calculator",
    focused: null,
    elements: [
      {
        id: "e1",
        role: "window",
        label: "Calculator",
        bbox: [0, 25, 400, 500],
        pressable: false,
      },
      {
        id: "e2",
        role: "button",
        label: "8",
        bbox: [100, 200, 40, 40],
        pressable: true,
      },
      {
        id: "e3",
        role: "button",
        label: "Clear",
        bbox: [50, 200, 40, 40],
        pressable: true,
      },
      {
        id: "e4",
        role: "image",
        label: "",
        bbox: [10, 60, 16, 16],
        pressable: false,
      },
      {
        id: "e5",
        role: "image",
        label: "clock",
        bbox: [10, 80, 16, 16],
        pressable: false,
      },
      {
        id: "e6",
        role: "scrollbar",
        label: "",
        bbox: [390, 30, 8, 400],
        pressable: false,
      },
      {
        id: "e7",
        role: "text",
        label: "0",
        bbox: [60, 100, 300, 40],
        pressable: false,
      },
    ],
    screen: { width: 1440, height: 900 },
    target_pid: 4242,
    ...extra,
  };
}

function makeFrame(imagePath = null) {
  return {
    seq: 1,
    image: imagePath ? { path: imagePath } : null,
    luma: Buffer.alloc(640, 100).toString("base64"),
    screenBounds: { x: 0, y: 0, width: 1440, height: 900 },
    state: makeState(),
  };
}

function fakeTransport(responses) {
  const calls = [];
  const queue = [...responses];
  return {
    calls,
    async complete(args) {
      calls.push(args);
      const next = queue.length > 1 ? queue.shift() : queue[0];
      return typeof next === "function" ? next(args, calls.length) : next;
    },
  };
}

test("projectSightedElements keeps real ids, ranks pressable controls first, drops chrome images and scrollbars", () => {
  const proj = projectSightedElements(makeState().elements, 10);
  const ids = proj.items.map((i) => i.id);
  assert.ok(ids.includes("e2") && ids.includes("e3"));
  assert.ok(!ids.includes("e4"), "unlabeled decoration image dropped");
  assert.ok(!ids.includes("e5"), "non-pressable icon image dropped");
  assert.ok(!ids.includes("e6"), "scrollbar dropped");
  assert.ok(!ids.includes("e1"), "unpressable window chrome dropped");
  const btn8 = proj.items.find((i) => i.id === "e2");
  assert.equal(btn8.pressable, true);
  assert.deepEqual(
    btn8.bbox,
    [100, 200, 40, 40],
    "direct projectSightedElements without bounds keeps point bboxes",
  );
  assert.ok(
    ids.indexOf("e2") < ids.indexOf("e7") &&
      ids.indexOf("e3") < ids.indexOf("e7"),
    "buttons selected ahead of text within prompt budget",
  );
});

test("sighted planner maps 0..1000 normalized click_point to screen points and passes real host_tools and pressable flags", async () => {
  const transport = fakeTransport([
    {
      ok: true,
      parsed: { action: "click_point", x: 90, y: 250 },
      model: "fake-vlm",
    },
  ]);
  const decide = createSightedPlannerDecide({
    config: { planner: { model: "fake-vlm" } },
    transport,
    imageReader: () => "data:image/jpeg;base64,AAAA",
    hostToolsProvider: () => [
      { token: "dosbox-x", path: "/usr/local/bin/dosbox-x" },
    ],
    safety: compileSafety(defaultConfig().safety),
  });
  const d = await decide({
    goal: "click point 130 225",
    state: makeState(),
    frame: makeFrame(),
  });
  assert.equal(d.outcome, "act");
  assert.equal(d.action, "click_point");
  assert.equal(d.x, 130);
  assert.equal(d.y, 225);
  assert.equal(transport.calls.length, 1);
  const payload = JSON.parse(transport.calls[0].userContent[0].text);
  assert.match(payload.coordinate_space, /0\.\.1000 normalized/);
  assert.deepEqual(payload.host_tools, [
    { token: "dosbox-x", path: "/usr/local/bin/dosbox-x" },
  ]);
  const el8 = payload.elements.find((e) => e.id === "e2");
  assert.equal(el8.pressable, true);
  assert.equal(transport.calls[0].userContent[1].type, "image_url");
});

test("sighted planner supports click_element keypad sequences and one schema-repair retry without blind grid fallback", async () => {
  const seqProposal = {
    action: "sequence",
    steps: [
      { kind: "click_element", element_id: "e2" },
      { action: "click_element", element_id: "e3" },
      { kind: "key", key: "enter" },
    ],
  };
  const transport = fakeTransport([
    { ok: true, text: '{"action":"bogus_action"}', model: "fake-vlm" },
    { ok: true, parsed: seqProposal, model: "fake-vlm" },
  ]);
  const decide = createSightedPlannerDecide({
    transport,
    imageReader: () => null,
    safety: compileSafety(defaultConfig().safety),
  });
  const d = await decide({
    goal: "press buttons",
    state: makeState(),
    frame: makeFrame(),
  });
  assert.equal(d.outcome, "act");
  assert.equal(d.action, "sequence");
  assert.equal(d.steps.length, 3);
  assert.equal(d.steps[0].kind, "click_element");
  assert.equal(d.steps[0].target, "e2");
  assert.equal(d.steps[1].target, "e3");
  assert.equal(transport.calls.length, 2);
  const repairPayload = JSON.parse(transport.calls[1].userContent[0].text);
  assert.match(repairPayload.instruction_for_this_step, /schema validation/);

  // Both invalid -> re-perceive, never click_point grid fallback.
  const bad = fakeTransport([
    { ok: true, text: '{"action":"nope"}', model: "fake-vlm" },
    { ok: true, text: '{"action":"also_nope"}', model: "fake-vlm" },
  ]);
  const decideBad = createSightedPlannerDecide({
    transport: bad,
    imageReader: () => null,
  });
  const dBad = await decideBad({
    goal: "play",
    state: makeState(),
    frame: makeFrame(),
  });
  assert.equal(dBad.outcome, "re-perceive");
  assert.equal(dBad.reason, "planner_invalid_action");
  assert.notEqual(dBad.action, "click_point");
});

test("sighted planner never calls JEV on transport failure and wired createLivePlannerDecide routes mode sighted to it", async () => {
  const transport = fakeTransport([{ ok: false, reason: "http_503" }]);
  let jevCalls = 0;
  const viaWrapper = createLivePlannerDecide({
    jevDecide: () => {
      jevCalls += 1;
      return { outcome: "act", action: "click_point", x: 50, y: 50 };
    },
    config: { planner: { mode: "sighted" } },
    transport,
    imageReader: () => null,
  });
  const d = await viaWrapper({
    goal: "open game",
    state: makeState(),
    frame: makeFrame(),
  });
  assert.equal(jevCalls, 0);
  assert.equal(d.outcome, "re-perceive");
  assert.equal(d.reason, "planner_transport_error");
  assert.notEqual(d.action, "click_point");
});

test("done verification uses a fresh screenshot, skips repeat verifier calls on unchanged luma, and propagates answer on stop", async () => {
  const frameImg = "data:image/jpeg;base64,FRAME";
  const freshImg = "data:image/jpeg;base64,FRESH";
  let lumaFill = 50;
  const luma = () => Buffer.alloc(640, lumaFill).toString("base64");
  const doneCalls = [];
  const doneVerifier = async (args) => {
    doneCalls.push(args);
    return doneCalls.length === 1
      ? {
          reached: false,
          verified: true,
          reason: "display shows 437 not target",
        }
      : { reached: true, verified: true, reason: "display shows target" };
  };
  const transport = fakeTransport([
    {
      ok: true,
      parsed: { action: "done", answer: "437", evidence: "display reads 437" },
      model: "fake-vlm",
    },
  ]);
  const decide = createSightedPlannerDecide({
    transport,
    doneVerifier,
    captureFreshImage: async () => ({ dataUrl: freshImg, luma: luma() }),
    imageReader: () => frameImg,
  });
  const state = makeState();

  const r1 = await decide({ goal: "compute", state, frame: makeFrame() });
  assert.equal(r1.outcome, "re-perceive");
  assert.equal(r1.reason, "planner_done_unverified");
  assert.equal(doneCalls.length, 1);
  assert.equal(
    doneCalls[0].imageDataUrl,
    freshImg,
    "verifier got fresh capture, not planner frame",
  );

  // Same screen luma -> reject locally without calling verifier again.
  const r2 = await decide({ goal: "compute", state, frame: makeFrame() });
  assert.equal(r2.outcome, "re-perceive");
  assert.equal(
    doneCalls.length,
    1,
    "unchanged screen must not re-run verifier LLM",
  );
  assert.ok(
    decide.getPlannerState().lastRecoveryHint.includes("did not change"),
  );

  // Screen changed + verifier accepts -> stop with answer.
  lumaFill = 200;
  const r3 = await decide({ goal: "compute", state, frame: makeFrame() });
  assert.equal(doneCalls.length, 2);
  assert.equal(r3.outcome, "stop");
  assert.equal(r3.reason, "goal_reached");
  assert.equal(r3.answer, "437");

  // Full loop carries decision.answer onto result.answer without stringHelper.
  const loopDecide = async () => ({
    outcome: "stop",
    action: "stop",
    reason: "goal_reached",
    answer: "437",
  });
  const executor = createExecutor({
    sender: () => ({ ok: true }),
    safety: compileSafety(defaultConfig().safety),
  });
  const loop = createControllerLoop({
    goal: "compute",
    perceive: () => ({ state, frame: { seq: 1, state } }),
    decide: loopDecide,
    executor,
  });
  const res = await loop.run();
  assert.equal(res.status, "done");
  assert.equal(res.answer, "437");
});

test("applyProposalSafety in yolo allows desktop labels/dangerous flags and gates only critical shell commands", () => {
  const yolo = compileSafety(defaultConfig().safety);
  const state = {
    elements: [
      {
        id: "e1",
        label: "Delete everything",
        dangerous: true,
        bbox: [0, 0, 10, 10],
      },
    ],
  };
  assert.equal(
    applyProposalSafety({ action: "click_element", target: "e1" }, state, yolo),
    null,
  );
  assert.equal(
    applyProposalSafety(
      { action: "type_text", text: "rm -rf /tmp/demo" },
      state,
      yolo,
    ),
    null,
  );
  const critical = applyProposalSafety(
    { action: "run_shell", command: "sudo rm -rf /tmp/demo" },
    state,
    yolo,
  );
  assert.equal(critical.outcome, "confirm");
  assert.equal(critical.reason, "critical_confirmation_required");
  assert.equal(critical.proposed.command, "sudo rm -rf /tmp/demo");

  const ordinaryShell = applyProposalSafety(
    { action: "run_shell", command: "echo hello" },
    state,
    yolo,
  );
  assert.equal(ordinaryShell, null);
});

test("buildSightedUserContent reports bounds matching frame.screenBounds and preserves ids", () => {
  const uc = buildSightedUserContent({
    goal: "g",
    state: makeState(),
    frame: { screenBounds: { x: 10, y: 30, width: 500, height: 300 } },
    hostTools: [{ token: "dosbox-x" }],
    imageDataUrl: "data:image/jpeg;base64,AA",
  });
  const payload = JSON.parse(uc[0].text);
  assert.match(payload.coordinate_space, /\[x0, y0, x1, y1\]/);
  assert.deepEqual(payload.host_tools, [{ token: "dosbox-x" }]);
});
