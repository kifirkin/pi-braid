import test from "node:test";
import assert from "node:assert/strict";
import {
  PLANNER_ACTION_TYPES,
  normalizeGameSkill,
  normalizeStopGameSkill,
  validatePlannerAction,
} from "../planner-schema.mjs";
import { PLANNER_SYSTEM_PROMPT } from "../planner-prompt.mjs";
import { plan } from "../executor.mjs";
import { defaultConfig, validateConfig } from "../config.mjs";

const BOUNDS = { x: 0, y: 0, width: 1280, height: 720 };

test("game schema: action list includes game_skill and stop_game_skill", () => {
  assert.ok(PLANNER_ACTION_TYPES.includes("game_skill"));
  assert.ok(PLANNER_ACTION_TYPES.includes("stop_game_skill"));
  assert.ok(PLANNER_SYSTEM_PROMPT.includes('"game_skill"'));
  assert.ok(PLANNER_SYSTEM_PROMPT.includes('"stop_game_skill"'));
});

test("game schema: valid game_skill proposals pass and normalize", () => {
  const res = validatePlannerAction({
    action: "game_skill",
    kind: "tile_sequence",
    params: { moves: ["up", "left"], stepMs: 120 },
    profile: { game: "supaplex" },
  });
  assert.equal(res.ok, true);
  assert.equal(res.proposal.action, "game_skill");
  assert.equal(res.proposal.kind, "tile_sequence");
  assert.deepEqual(res.proposal.params.moves, ["up", "left"]);
  assert.deepEqual(res.proposal.profile, { game: "supaplex" });
  for (const kind of [
    "key_macro",
    "hold_drive",
    "tile_sequence",
    "box_drag_select",
  ]) {
    assert.equal(
      validatePlannerAction({ action: "game_skill", kind, params: {} }).ok,
      true,
    );
  }
});

test("game schema: unknown skill kind and unknown action are rejected", () => {
  assert.equal(
    validatePlannerAction({ action: "game_skill", kind: "cheat", params: {} })
      .ok,
    false,
  );
  assert.equal(
    validatePlannerAction({
      action: "game_skill",
      kind: "key_macro",
      params: [],
    }).ok,
    false,
  );
  assert.equal(validatePlannerAction({ action: "game_magic" }).ok, false);
});

test("game schema: shell/binary fields inside params or profile are rejected", () => {
  for (const key of [
    "bash",
    "command",
    "shell",
    "exec",
    "binary",
    "args",
    "cmd",
  ]) {
    assert.equal(
      validatePlannerAction({
        action: "game_skill",
        kind: "key_macro",
        params: { [key]: "rm something" },
      }).ok,
      false,
      key,
    );
  }
  assert.equal(
    validatePlannerAction({
      action: "game_skill",
      kind: "key_macro",
      params: {
        steps: [{ type: "key", key: "enter", nested: { shell: "x" } }],
      },
    }).ok,
    false,
  );
  assert.equal(
    validatePlannerAction({
      action: "game_skill",
      kind: "key_macro",
      params: {},
      profile: { command: "x" },
    }).ok,
    false,
  );
});

test("game schema: params size, depth and node count are bounded", () => {
  assert.equal(
    validatePlannerAction({
      action: "game_skill",
      kind: "key_macro",
      params: { blob: "x".repeat(5000) },
    }).ok,
    false,
  );
  let deep = { value: 1 };
  for (let i = 0; i < 8; i++) deep = { nested: deep };
  assert.equal(
    validatePlannerAction({
      action: "game_skill",
      kind: "key_macro",
      params: deep,
    }).ok,
    false,
  );
  assert.equal(
    validatePlannerAction({
      action: "game_skill",
      kind: "key_macro",
      params: { values: new Array(300).fill(1) },
    }).ok,
    false,
  );
  assert.equal(
    validatePlannerAction({
      action: "game_skill",
      kind: "key_macro",
      params: { values: new Array(50).fill(1) },
    }).ok,
    true,
  );
  assert.equal(
    validatePlannerAction({
      action: "game_skill",
      kind: "key_macro",
      params: { bad: Number.NaN },
    }).ok,
    false,
  );
});

test("game schema: stop_game_skill handle validation", () => {
  const all = normalizeStopGameSkill({ action: "stop_game_skill" });
  assert.equal(all.ok, true);
  assert.deepEqual(all.proposal, { action: "stop_game_skill" });
  const one = normalizeStopGameSkill({
    action: "stop_game_skill",
    handle: "skill-12",
  });
  assert.equal(one.ok, true);
  assert.deepEqual(one.proposal, {
    action: "stop_game_skill",
    handle: "skill-12",
  });
  assert.equal(
    normalizeStopGameSkill({ action: "stop_game_skill", handle: "bad handle!" })
      .ok,
    false,
  );
  assert.equal(
    normalizeStopGameSkill({
      action: "stop_game_skill",
      handle: "x".repeat(100),
    }).ok,
    false,
  );
});

test("game schema: executor plan accepts game_skill intents", () => {
  const frame = {
    seq: 3,
    state: {
      app: "dosbox-x",
      elements: [],
      screen: { width: 1280, height: 720 },
    },
  };
  const planned = plan(
    {
      action: "game_skill",
      kind: "tile_sequence",
      params: { moves: ["up"] },
      frameSeq: 3,
    },
    { frame, goal: "win" },
  );
  assert.equal(planned.ok, true);
  assert.equal(planned.kind, "game_skill");
  assert.equal(planned.params.kind, "tile_sequence");
  const stopPlanned = plan(
    { action: "stop_game_skill", handle: "skill-1", frameSeq: 3 },
    { frame, goal: "win" },
  );
  assert.equal(stopPlanned.ok, true);
  assert.equal(stopPlanned.params.handle, "skill-1");
  const bad = plan(
    {
      action: "game_skill",
      kind: "key_macro",
      params: { shell: "x" },
      frameSeq: 3,
    },
    { frame, goal: "win" },
  );
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, "invalid_action_params");
});

test("game schema: config game section defaults and validation", () => {
  const base = defaultConfig();
  assert.deepEqual(base.game, {
    enabled: true,
    streamFps: 8,
    keyWatchdogMs: 3000,
    maxConcurrentSkills: 2,
  });
  const { config, warnings } = validateConfig({
    game: {
      enabled: true,
      streamFps: 12,
      keyWatchdogMs: 2000,
      maxConcurrentSkills: 3,
    },
  });
  assert.deepEqual(config.game, {
    enabled: true,
    streamFps: 12,
    keyWatchdogMs: 2000,
    maxConcurrentSkills: 3,
  });
  assert.deepEqual(warnings, []);
  assert.throws(
    () => validateConfig({ game: { streamFps: 0 } }),
    /game\.streamFps/,
  );
  assert.throws(
    () => validateConfig({ game: { maxConcurrentSkills: 99 } }),
    /game\.maxConcurrentSkills/,
  );
  assert.throws(
    () => validateConfig({ game: { enabled: "yes" } }),
    /game\.enabled/,
  );
});
