import assert from "node:assert/strict";
import test from "node:test";

import { createLiveSender } from "../adapters.mjs";
import { compileSafety, defaultConfig } from "../config.mjs";
import { createExecutor } from "../executor.mjs";

function frameFor(element, { seq = 1, refs = null } = {}) {
  const refPid = 321;
  return {
    seq,
    state: {
      app: "System Settings",
      window_title: "Appearance",
      elements: element ? [element] : [],
    },
    elementRefs:
      refs ??
      (element ? { [element.id]: { pid: refPid, axPath: "0.1.2" } } : {}),
  };
}

function clickDecision(overrides = {}) {
  return {
    outcome: "act",
    action: "click_element",
    target: "e1",
    frameSeq: 1,
    ...overrides,
  };
}

function makeExecutor(sender, options = {}) {
  return createExecutor({
    sender,
    safety: compileSafety({ ...defaultConfig().safety, mode: "strict" }),
    ...options,
  });
}

test("non-pressable element clicks rounded bbox center with via provenance", async () => {
  const sent = [];
  const sender = (intent) => {
    sent.push(intent);
    return { ok: true };
  };
  const exec = makeExecutor(sender);
  const el = {
    id: "e1",
    role: "row",
    label: "Appearance",
    bbox: [100, 200, 200, 40],
    pressable: false,
  };
  const record = await exec.execute({
    decision: clickDecision(),
    frame: frameFor(el),
  });
  assert.equal(record.ok, true);
  assert.equal(record.status, "executed");
  assert.equal(record.via, "element_center_point");
  assert.equal(record.intent.via, "element_center_point");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "click_point");
  assert.equal(sent[0].action, "click_point");
  assert.equal(sent[0].via, "element_center_point");
  assert.equal(sent[0].params.x, 200);
  assert.equal(sent[0].params.y, 220);
  assert.equal(sent[0].params.pid, 321);
  assert.deepEqual(sent[0].params.axTarget, { pid: 321, axPath: "0.1.2" });

  const rounded = await exec.execute({
    decision: clickDecision({ target: "e2" }),
    frame: {
      seq: 1,
      state: {
        elements: [{ ...el, id: "e2", bbox: [10.2, 20.6, 30, 41] }],
      },
      elementRefs: {},
    },
  });
  assert.equal(rounded.ok, true);
  assert.equal(sent[1].params.x, 25);
  assert.equal(sent[1].params.y, 41);
});

test("pressable true and unknown pressable keep the normal AX click path", async () => {
  for (const pressable of [true, undefined]) {
    const sent = [];
    const el = {
      id: "e1",
      role: "button",
      label: "OK",
      bbox: [10, 20, 30, 40],
      ...(pressable !== undefined ? { pressable } : {}),
    };
    const exec = makeExecutor((intent) => {
      sent.push(intent);
      return { ok: true };
    });
    const record = await exec.execute({
      decision: clickDecision(),
      frame: frameFor(el),
    });
    assert.equal(record.ok, true);
    assert.equal(record.via, undefined);
    assert.equal(sent[0].kind, "click_element");
    assert.equal(sent[0].params.x, undefined);
  }
});

test("invalid or non-positive bbox never converts to coordinate click", async () => {
  const badBboxes = [
    null,
    undefined,
    [],
    [10, 20, 0, 40],
    [10, 20, 30, 0],
    [10, 20, -5, 40],
    [10, 20, 30, -2],
    [10, 20, Number.NaN, 40],
    [Number.POSITIVE_INFINITY, 20, 30, 40],
    [10, 20, 10001, 40],
    [10, 20, 30],
  ];
  for (const bbox of badBboxes) {
    const sent = [];
    const el = { id: "e1", label: "Row", pressable: false, bbox };
    const exec = makeExecutor((intent) => {
      sent.push(intent);
      return { ok: false, reason: "ax_press_failed" };
    });
    const record = await exec.execute({
      decision: clickDecision(),
      frame: frameFor(el),
    });
    assert.equal(sent[0]?.kind, "click_element");
    assert.equal(record.via, undefined);
    assert.notEqual(record.via, "element_center_point");
  }
});

test("stale element refuses before any coordinate click", async () => {
  const sent = [];
  const el = {
    id: "e1",
    label: "Row",
    bbox: [10, 20, 30, 40],
    pressable: false,
    stale: true,
  };
  const exec = makeExecutor((intent) => {
    sent.push(intent);
    return { ok: true };
  });
  const record = await exec.execute({
    decision: clickDecision(),
    frame: frameFor(el),
  });
  assert.equal(record.refused, true);
  assert.equal(record.reason, "ax_stale_element");
  assert.equal(sent.length, 0);
});

test("forbidden label and confirmation gates run before center fallback", async () => {
  const sent = [];
  const exec = makeExecutor((intent) => {
    sent.push(intent);
    return { ok: true };
  });
  const forbidden = {
    id: "e1",
    role: "button",
    label: "Delete",
    bbox: [10, 20, 30, 40],
    pressable: false,
  };
  const refusedLabel = await exec.execute({
    decision: clickDecision(),
    frame: frameFor(forbidden),
  });
  assert.equal(refusedLabel.refused, true);
  assert.equal(refusedLabel.reason, "safety_floor_forbidden_label");
  assert.equal(sent.length, 0);

  const confirmDecision = clickDecision({ outcome: "confirm" });
  const unconfirmed = await exec.execute({
    decision: confirmDecision,
    frame: frameFor(forbidden, { seq: 2 }),
  });
  assert.equal(unconfirmed.refused, true);
  assert.equal(unconfirmed.reason, "confirmation_required");
  assert.equal(sent.length, 0);

  const confirmed = await exec.execute({
    decision: { ...confirmDecision, frameSeq: 3 },
    frame: frameFor(forbidden, { seq: 3 }),
    confirmed: true,
  });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.via, "element_center_point");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "click_point");
  assert.equal(sent[0].confirmed, true);
});

test("live sender converts direct non-pressable intent and passes axTarget staleness check", async () => {
  const payloads = [];
  const run = ({ input }) => {
    const payload = JSON.parse(input);
    payloads.push(payload);
    return {
      status: 4,
      stdout: JSON.stringify({
        ok: false,
        kind: payload.kind,
        ms: 0.4,
        error: "ax_stale_element",
      }),
      stderr: "",
    };
  };
  const sender = createLiveSender({
    run,
    enabled: true,
    safety: defaultConfig().safety,
  });
  const result = await sender({
    kind: "click_element",
    outcome: "act",
    params: {
      target: "e1",
      label: "Appearance",
      bbox: [100, 200, 200, 40],
      pressable: false,
      axTarget: { pid: 321, axPath: "0.1.2" },
    },
  });
  assert.deepEqual(result, {
    ok: false,
    refused: false,
    reason: "ax_stale_element",
  });
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].kind, "click_point");
  assert.equal(payloads[0].x, 200);
  assert.equal(payloads[0].y, 220);
  assert.deepEqual(payloads[0].axTarget, { pid: 321, axPath: "0.1.2" });
});

test("live sender center fallback success surfaces via and method provenance", () => {
  let seen = null;
  const sender = createLiveSender({
    run: ({ input }) => {
      seen = JSON.parse(input);
      return {
        status: 0,
        stdout: JSON.stringify({
          ok: true,
          kind: "click_point",
          method: "element_center_point",
          ms: 2,
        }),
        stderr: "",
      };
    },
    enabled: true,
    safety: defaultConfig().safety,
  });
  const result = sender({
    kind: "click_element",
    params: {
      bbox: [10, 20, 40, 20],
      pressable: false,
      pid: 99,
      focusIfNeeded: true,
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.via, "element_center_point");
  assert.equal(result.method, "element_center_point");
  assert.deepEqual(seen, {
    kind: "click_point",
    x: 30,
    y: 30,
    pid: 99,
    focusIfNeeded: true,
  });
});

test("live-shaped state element without pressable uses frame elementRefs pressable false", async () => {
  const sent = [];
  const sender = (intent) => {
    sent.push(intent);
    return { ok: true };
  };
  const exec = makeExecutor(sender);
  const el = { id: "e1", role: "row", label: "", bbox: [279, 294, 215, 28] };
  const frame = frameFor(el, {
    refs: { e1: { pid: 321, axPath: "0.1.2", pressable: false } },
  });
  const record = await exec.execute({
    decision: clickDecision(),
    frame,
  });
  assert.equal(record.ok, true);
  assert.equal(record.status, "executed");
  assert.equal(record.via, "element_center_point");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "click_point");
  assert.equal(sent[0].params.x, 387);
  assert.equal(sent[0].params.y, 308);
});
