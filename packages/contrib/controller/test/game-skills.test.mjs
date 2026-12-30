import test from "node:test";
import assert from "node:assert/strict";
import {
  createSkillEngine,
  decodeLuma,
  roiMean,
  darknessCentroid,
  SKILL_KINDS,
} from "../game-skills.mjs";

function lumaFrame(width, height, fill) {
  const bytes = new Uint8Array(width * height);
  bytes.fill(typeof fill === "function" ? fill(width, height) : fill);
  return { width, height, luma: bytes };
}

function makeFakeHelper({ frames = [], frameImpl = null } = {}) {
  const log = [];
  const state = {
    frames: [...frames],
    frameError: null,
    panicCalls: 0,
  };
  const helper = {
    log,
    state,
    async frame(opts) {
      log.push(["frame", opts]);
      if (state.frameError) throw state.frameError;
      if (frameImpl) return frameImpl(opts, state);
      if (state.frames.length === 0) {
        const f = lumaFrame(8, 8, 100);
        return {
          ok: true,
          ...f,
          lumaBase64: Buffer.from(f.luma).toString("base64"),
        };
      }
      const f =
        state.frames.length > 1 ? state.frames.shift() : state.frames[0];
      return {
        ok: true,
        width: f.width,
        height: f.height,
        lumaBase64: Buffer.from(f.luma).toString("base64"),
        bounds: { x: 0, y: 0, width: f.width, height: f.height },
      };
    },
    async keyDown(key) {
      log.push(["key_down", key]);
      return { ok: true };
    },
    async keyUp(key) {
      log.push(["key_up", key]);
      return { ok: true };
    },
    async keyTap(key, mods = []) {
      log.push(["key_tap", key, mods]);
      return { ok: true };
    },
    async mouseDown(x, y) {
      log.push(["mouse_down", x, y]);
      return { ok: true };
    },
    async mouseUp(x, y) {
      log.push(["mouse_up", x, y]);
      return { ok: true };
    },
    async moveTo(x, y) {
      log.push(["move_to", x, y]);
      return { ok: true };
    },
    async drag(x0, y0, x1, y1, opts = {}) {
      log.push(["drag", x0, y0, x1, y1, opts]);
      return { ok: true };
    },
    async panicRelease() {
      state.panicCalls += 1;
      log.push(["panic_release"]);
      return { ok: true, released: 0 };
    },
  };
  return helper;
}

function fakeClockEngine(helper, opts = {}) {
  let now = 1000;
  const sleeps = [];
  const clock = () => now;
  const sleep = async (ms) => {
    sleeps.push(ms);
    now += ms;
  };
  const engine = createSkillEngine({ helper, clock, sleep, ...opts });
  return { engine, sleeps, clock, advance: (ms) => (now += ms) };
}

test("game-skills: SKILL_KINDS lists the four built-in generic skills", () => {
  assert.deepEqual(
    [...SKILL_KINDS],
    ["key_macro", "hold_drive", "tile_sequence", "box_drag_select"],
  );
  assert.equal(Object.isFrozen(SKILL_KINDS), true);
});

test("game-skills: luma decode and ROI helpers compute means and centroid", () => {
  const frame = decodeLuma({
    ok: true,
    width: 4,
    height: 2,
    lumaBase64: Buffer.from([0, 10, 20, 30, 40, 50, 60, 70]).toString("base64"),
  });
  assert.equal(frame.width, 4);
  assert.equal(frame.height, 2);
  assert.equal(roiMean(frame), 35);
  assert.equal(roiMean(frame, [0, 0, 2, 1]), 5);
  const dark = decodeLuma({
    ok: true,
    width: 5,
    height: 1,
    luma: new Uint8Array([240, 240, 10, 240, 240]),
  });
  const centroid = darknessCentroid(dark).centroid;
  assert.ok(centroid > 0.45 && centroid < 0.55, `centroid ${centroid}`);
});

test("game-skills: startSkill returns immediately with a running handle", async () => {
  let releaseFrame;
  const gate = new Promise((resolve) => (releaseFrame = resolve));
  const helper = makeFakeHelper({
    frameImpl: async () => {
      await gate;
      return {
        ...lumaFrame(4, 4, 100),
        ok: true,
        lumaBase64: Buffer.from(lumaFrame(4, 4, 100).luma).toString("base64"),
      };
    },
  });
  const engine = createSkillEngine({ helper, sleep: async () => {} });
  const started = engine.startSkill({
    kind: "hold_drive",
    params: { maxMs: 500, tickMs: 50 },
  });
  assert.equal(started.status, "running");
  assert.match(started.handle, /^skill-\d+$/);
  const running = engine.getSkill(started.handle);
  assert.equal(running.status, "running");
  releaseFrame();
  await engine.stopAllSkills("test_cleanup");
  await engine.waitForIdle();
});

test("game-skills: hold_drive holds throttle once and releases on timeout", async () => {
  const helper = makeFakeHelper();
  const { engine, sleeps } = fakeClockEngine(helper);
  const started = engine.startSkill({
    kind: "hold_drive",
    params: { maxMs: 300, tickMs: 100 },
  });
  assert.equal(started.status, "running");
  assert.equal(await engine.waitForIdle(1000), true);
  const snap = engine.getSkill(started.handle);
  assert.equal(snap.status, "done");
  assert.equal(snap.stopReason, "timeout");
  const downs = helper.log.filter((e) => e[0] === "key_down" && e[1] === "up");
  assert.equal(downs.length, 1);
  assert.ok(helper.state.panicCalls >= 1);
  assert.equal(snap.telemetry.throttleHeld, false);
  assert.ok(sleeps.length >= 2);
  assert.ok(helper.log.some((e) => e[0] === "panic_release"));
});

test("game-skills: hold_drive releases on error and on stopSkill", async () => {
  const helper = makeFakeHelper();
  helper.state.frameError = new Error("frame boom");
  const { engine } = fakeClockEngine(helper);
  const started = engine.startSkill({
    kind: "hold_drive",
    params: { maxMs: 1000, tickMs: 100 },
  });
  assert.equal(await engine.waitForIdle(1000), true);
  const snap = engine.getSkill(started.handle);
  assert.equal(snap.status, "error");
  assert.match(snap.lastError, /frame boom/);
  assert.ok(helper.state.panicCalls >= 1);
  assert.equal(
    helper.log.filter((e) => e[0] === "key_down" && e[1] === "up").length,
    1,
  );

  const helper2 = makeFakeHelper({
    frameImpl: async () => {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return {
        ...lumaFrame(4, 4, 100),
        ok: true,
        lumaBase64: Buffer.from(lumaFrame(4, 4, 100).luma).toString("base64"),
      };
    },
  });
  const engine2 = createSkillEngine({ helper: helper2 });
  const started2 = engine2.startSkill({
    kind: "hold_drive",
    params: { maxMs: 5000, tickMs: 50 },
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const stopped = await engine2.stopSkill(started2.handle, "owner");
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.stopReason, "owner");
  assert.ok(helper2.state.panicCalls >= 1);
  await engine2.stopAllSkills();
  assert.equal(engine2.getSkill(started2.handle).status, "stopped");
});

test("game-skills: hold_drive steers with hysteresis and releases keys", async () => {
  const helper = makeFakeHelper();
  const steer = [-0.5, -0.02, 0.5, 0.5, 0];
  let index = 0;
  const { engine } = fakeClockEngine(helper);
  const started = engine.startSkill({
    kind: "hold_drive",
    params: {
      maxMs: 400,
      tickMs: 100,
      deadband: 0.1,
      steerEvaluator: () => ({
        steer: steer[Math.min(index++, steer.length - 1)],
      }),
    },
  });
  assert.equal(await engine.waitForIdle(1000), true);
  const snap = engine.getSkill(started.handle);
  assert.equal(snap.status, "done");
  const leftDowns = helper.log.filter(
    (e) => e[0] === "key_down" && e[1] === "left",
  );
  const rightDowns = helper.log.filter(
    (e) => e[0] === "key_down" && e[1] === "right",
  );
  assert.equal(leftDowns.length, 1);
  assert.equal(rightDowns.length, 1);
  assert.ok(helper.log.some((e) => e[0] === "key_up" && e[1] === "left"));
  assert.ok(helper.log.some((e) => e[0] === "key_up" && e[1] === "right"));
  assert.ok(helper.state.panicCalls >= 1);
});

test("game-skills: tile_sequence executes moves at cadence and stops on guard", async () => {
  const frames = [
    lumaFrame(8, 8, 100),
    lumaFrame(8, 8, 100),
    lumaFrame(8, 8, 5),
    lumaFrame(8, 8, 100),
  ];
  const helper = makeFakeHelper({ frames });
  const { engine, sleeps } = fakeClockEngine(helper);
  const started = engine.startSkill({
    kind: "tile_sequence",
    params: {
      moves: ["up", "down", "left", "right"],
      stepMs: 140,
      guard: { forbiddenLumaBelow: 10 },
    },
  });
  assert.equal(await engine.waitForIdle(1000), true);
  const snap = engine.getSkill(started.handle);
  assert.equal(snap.status, "done");
  assert.equal(snap.stopReason, "guard");
  assert.equal(snap.telemetry.executedMoves, 2);
  assert.deepEqual(snap.telemetry.remainingMoves, ["left", "right"]);
  assert.deepEqual(sleeps, [140, 140]);
  const taps = helper.log.filter((e) => e[0] === "key_tap").map((e) => e[1]);
  assert.deepEqual(taps, ["up", "down"]);
});

test("game-skills: tile_sequence stops on drastic screen change", async () => {
  const frames = [
    lumaFrame(8, 8, 100),
    lumaFrame(8, 8, 180),
    lumaFrame(8, 8, 180),
  ];
  const helper = makeFakeHelper({ frames });
  const { engine } = fakeClockEngine(helper);
  const started = engine.startSkill({
    kind: "tile_sequence",
    params: {
      moves: ["left", "right", "up"],
      stepMs: 50,
      stopOnChange: { threshold: 20 },
    },
  });
  assert.equal(await engine.waitForIdle(1000), true);
  const snap = engine.getSkill(started.handle);
  assert.equal(snap.stopReason, "screen_changed");
  assert.equal(snap.telemetry.executedMoves, 1);
  assert.deepEqual(snap.telemetry.remainingMoves, ["right", "up"]);
});

test("game-skills: key_macro runs steps and stops on stopWhen condition", async () => {
  const frames = [
    lumaFrame(4, 4, 200),
    lumaFrame(4, 4, 200),
    lumaFrame(4, 4, 200),
    lumaFrame(4, 4, 10),
  ];
  const helper = makeFakeHelper({ frames });
  const { engine } = fakeClockEngine(helper);
  const started = engine.startSkill({
    kind: "key_macro",
    params: {
      steps: [
        { type: "key", key: "enter" },
        { type: "wait", ms: 50 },
        { type: "key", key: "right" },
        { type: "key", key: "right" },
      ],
      stopWhen: { meanLumaBelow: 50 },
      maxEdge: 64,
    },
  });
  assert.equal(await engine.waitForIdle(1000), true);
  const snap = engine.getSkill(started.handle);
  assert.equal(snap.status, "done");
  assert.equal(snap.stopReason, "mean_luma_below");
  assert.equal(snap.telemetry.stepsExecuted, 4);
  assert.ok(helper.log.some((e) => e[0] === "key_tap" && e[1] === "enter"));
});

test("game-skills: key_macro down/up releases held keys on error", async () => {
  const helper = makeFakeHelper();
  helper.keyTap = async () => {
    throw new Error("tap failed");
  };
  const { engine } = fakeClockEngine(helper);
  const started = engine.startSkill({
    kind: "key_macro",
    params: {
      steps: [
        { type: "down", key: "up" },
        { type: "key", key: "enter" },
      ],
    },
  });
  assert.equal(await engine.waitForIdle(1000), true);
  const snap = engine.getSkill(started.handle);
  assert.equal(snap.status, "error");
  assert.ok(helper.state.panicCalls >= 1);
});

test("game-skills: box_drag_select drags boxes and clicks after settle", async () => {
  const helper = makeFakeHelper();
  const { engine, sleeps } = fakeClockEngine(helper);
  const started = engine.startSkill({
    kind: "box_drag_select",
    params: {
      boxes: [
        [10, 20, 100, 80],
        [200, 30, 260, 90],
      ],
      clickAfter: { x: 500, y: 400 },
      settleMs: 250,
    },
  });
  assert.equal(await engine.waitForIdle(1000), true);
  const snap = engine.getSkill(started.handle);
  assert.equal(snap.status, "done");
  assert.equal(snap.telemetry.boxesCompleted, 2);
  assert.equal(snap.telemetry.clicked, true);
  assert.equal(helper.log.filter((e) => e[0] === "drag").length, 2);
  assert.ok(helper.log.some((e) => e[0] === "mouse_down" && e[1] === 500));
  assert.ok(sleeps.includes(250));
});

test("game-skills: concurrency limit rejects third skill and stopAll is idempotent", async () => {
  const helper = makeFakeHelper({
    frameImpl: async () => {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return {
        ok: true,
        width: 4,
        height: 4,
        lumaBase64: Buffer.alloc(16, 100).toString("base64"),
      };
    },
  });
  const engine = createSkillEngine({ helper, maxConcurrent: 2 });
  const a = engine.startSkill({
    kind: "hold_drive",
    params: { maxMs: 5000, tickMs: 50 },
  });
  const b = engine.startSkill({
    kind: "hold_drive",
    params: { maxMs: 5000, tickMs: 50 },
  });
  assert.equal(a.status, "running");
  assert.equal(b.status, "running");
  const c = engine.startSkill({
    kind: "hold_drive",
    params: { maxMs: 5000, tickMs: 50 },
  });
  assert.equal(c.status, "rejected");
  assert.equal(c.error, "max_concurrent_skills");
  const stopped1 = await engine.stopAllSkills("cleanup");
  assert.equal(stopped1.length, 2);
  const stopped2 = await engine.stopAllSkills("cleanup");
  assert.deepEqual(stopped2, []);
  const list = engine.listSkills();
  assert.equal(list.length, 2);
  assert.ok(list.every((s) => s.status === "stopped"));
  assert.ok(helper.state.panicCalls >= 2);
  await engine.waitForIdle();
});
