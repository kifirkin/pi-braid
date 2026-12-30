import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createLiveSender } from "../adapters.mjs";
import { defaultConfig } from "../config.mjs";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const MODULE_DIR = join(TEST_DIR, "..");

function makeSender() {
  const payloads = [];
  const sender = createLiveSender({
    enabled: true,
    safety: defaultConfig().safety,
    run: ({ input }) => {
      const payload = JSON.parse(input);
      payloads.push(payload);
      return {
        status: 0,
        stdout: JSON.stringify({ ok: true, kind: payload.kind, ms: 1 }),
        stderr: "",
      };
    },
  });
  return { sender, payloads };
}

function sliceFunction(source, name, nextMarker) {
  const start = source.indexOf(name);
  assert.ok(start >= 0, `${name} must exist`);
  const end = source.indexOf(nextMarker, start + name.length);
  assert.ok(end > start, `${name} end marker must exist`);
  return source.slice(start, end);
}

test("mouse payloads clamp holdMs to 60..1000 and pass doubleClick through", () => {
  const { sender, payloads } = makeSender();
  const cases = [
    [{ kind: "click_point", params: { x: 10, y: 20, holdMs: 1 } }, 60],
    [{ kind: "click_point", params: { x: 10, y: 20, holdMs: 250 } }, 250],
    [{ kind: "click_point", params: { x: 10, y: 20, holdMs: 5000 } }, 1000],
    [
      {
        kind: "click_element",
        params: { bbox: [0, 0, 20, 10], holdMs: 20, doubleClick: true },
      },
      60,
    ],
  ];
  for (const [intent, expectedHold] of cases) {
    const result = sender(intent);
    assert.equal(result.ok, true, JSON.stringify(result));
    const payload = payloads[payloads.length - 1];
    assert.equal(payload.holdMs, expectedHold, JSON.stringify(intent));
  }
  assert.equal(payloads[3].doubleClick, true);
  assert.equal("doubleClick" in payloads[0], false);

  const plain = sender({ kind: "click_point", params: { x: 10, y: 20 } });
  assert.equal(plain.ok, true);
  assert.equal("holdMs" in payloads[payloads.length - 1], false);

  const explicitFalse = sender({
    kind: "click_point",
    params: { x: 10, y: 20, doubleClick: false },
  });
  assert.equal(explicitFalse.ok, true);
  assert.equal("doubleClick" in payloads[payloads.length - 1], false);
});

test("invalid mouse holdMs and doubleClick are refused before the helper runs", () => {
  const { sender, payloads } = makeSender();
  const badHold = sender({
    kind: "click_point",
    params: { x: 10, y: 20, holdMs: "nope" },
  });
  assert.equal(badHold.ok, false);
  assert.equal(badHold.refused, true);
  assert.equal(badHold.reason, "invalid_hold_ms");
  assert.equal(payloads.length, 0);

  const badDouble = sender({
    kind: "click_element",
    params: { bbox: [0, 0, 20, 10], doubleClick: "yes" },
  });
  assert.equal(badDouble.ok, false);
  assert.equal(badDouble.refused, true);
  assert.equal(badDouble.reason, "invalid_double_click");
  assert.equal(payloads.length, 0);
});

test("input.swift clickAt uses an explicit HID source, deltas, clickState and a bounded hold", () => {
  const source = readFileSync(
    join(MODULE_DIR, "adapters", "input.swift"),
    "utf8",
  );
  const body = sliceFunction(source, "func clickAt(", "func clickOptions(");
  assert.ok(source.includes("CGEventSource(stateID: .hidSystemState)"));
  assert.ok(source.includes("CGEventSource(stateID: .combinedSessionState)"));
  assert.ok(body.includes(".mouseEventDeltaX"));
  assert.ok(body.includes(".mouseEventDeltaY"));
  assert.ok(body.includes(".mouseEventClickState"));
  assert.ok(body.includes("mouseEventSource: source"));
  assert.equal(body.includes("mouseEventSource: nil"), false);
  assert.ok(body.includes("CLICK_MOVE_SETTLE_MS"));
  assert.ok(body.includes("DOUBLE_CLICK_GAP_MS"));
  const holdDefault = source.match(/let DEFAULT_CLICK_HOLD_MS = ([0-9.]+)/);
  const holdMin = source.match(/let MIN_CLICK_HOLD_MS = ([0-9.]+)/);
  const holdMax = source.match(/let MAX_CLICK_HOLD_MS = ([0-9.]+)/);
  assert.ok(holdDefault && Number(holdDefault[1]) >= 60);
  assert.ok(holdMin && Number(holdMin[1]) >= 60);
  assert.ok(holdMax && Number(holdMax[1]) <= 1000);
  assert.ok(source.includes("ensureTargetFrontmost("));
  assert.ok(source.includes("clickAtRequest("));
});

test("game-agent.swift posts mouse events with explicit source and deltas on every move", () => {
  const source = readFileSync(
    join(MODULE_DIR, "adapters", "game-agent.swift"),
    "utf8",
  );
  const postMouse = sliceFunction(
    source,
    "func postMouse(",
    "func postMouseMove(",
  );
  assert.ok(source.includes("CGEventSource(stateID: .hidSystemState)"));
  assert.ok(source.includes("CGEventSource(stateID: .combinedSessionState)"));
  assert.ok(postMouse.includes("mouseEventSource: source"));
  assert.equal(postMouse.includes("mouseEventSource: nil"), false);
  assert.ok(postMouse.includes(".mouseEventDeltaX"));
  assert.ok(postMouse.includes(".mouseEventDeltaY"));
  assert.ok(postMouse.includes(".mouseEventClickState"));

  const moveTo = sliceFunction(
    source,
    "func opMoveTo(",
    "func opRelativeMove(",
  );
  assert.ok(moveTo.includes("postMouseMove(point)"));

  const mouseDown = sliceFunction(
    source,
    "func opMouseDown(",
    "func opMouseUp(",
  );
  assert.ok(mouseDown.includes("postMouseMove(point)"));
  assert.ok(mouseDown.includes("usleep(30_000)"));

  const mouseUp = sliceFunction(source, "func opMouseUp(", "func opMoveTo(");
  assert.ok(mouseUp.includes("postMouse(.leftMouseUp"));

  const drag = sliceFunction(source, "func opDrag(", "func handleRequest(");
  assert.ok(drag.includes("postMouseMove(start)"));
  assert.ok(drag.includes(".leftMouseDragged"));
  assert.ok(drag.includes("deltaX: dx, deltaY: dy"));
  assert.ok(drag.includes("usleep(30_000)"));
});
