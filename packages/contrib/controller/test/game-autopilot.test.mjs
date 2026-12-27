import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  GAME_ALLOWED_ACTIONS,
  GAME_THRESHOLDS,
  buildGameGoal,
  buildQuestions,
  createGameScopedSender,
  createJevController,
  resolveHoldMs,
} from "../controller.mjs";
import { buildGatewayState } from "../controller.mjs";
import { createExecutor } from "../executor.mjs";
import { createControllerLoop } from "../loop.mjs";
import { createLiveSender, perceiveLive } from "../adapters.mjs";
import { createLiveSession } from "../voice.mjs";
import { runGamesCli, runLoop } from "../cli.mjs";
import { defaultConfig, validateConfig } from "../config.mjs";

const FIXTURE_IMG = new URL(
  "../perception/fixtures/confirm-640x400.png",
  import.meta.url,
).pathname;
const FIXTURE_BYTES = readFileSync(FIXTURE_IMG);
const FIXTURE_SHA = createHash("sha256").update(FIXTURE_BYTES).digest("hex");

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixtureGamesDir(t) {
  const dir = tempDir(t, "game-autopilot-lib-");
  for (const [sub, exe] of [
    ["PERSIA", "PRINCE.EXE"],
    ["DUNE2", "DUNE2.EXE"],
  ]) {
    mkdirSync(join(dir, sub), { recursive: true });
    writeFileSync(join(dir, sub, exe), "fixture");
  }
  return dir;
}

function keyAnswers({
  key = "right",
  modifier = "shift",
  hold = "medium",
  actionProb = 0.3,
  actionChoice = "key",
  safe = 0.55,
  goalReached = 0.5,
} = {}) {
  return {
    answers: {
      action: {
        choice: actionChoice,
        probabilities: { [actionChoice]: actionProb },
      },
      target: { choice: "none", probabilities: { none: 0.9 } },
      key: { choice: key, probabilities: { [key]: 0.8 } },
      modifier: { choice: modifier, probabilities: { [modifier]: 0.8 } },
      hold_ms: { choice: hold, probabilities: { [hold]: 0.8 } },
      goal_reached: { noul: goalReached },
      next_action_safe: { noul: safe },
    },
  };
}

test("default questions omit hold_ms and keep default action criteria", () => {
  const gs = buildGatewayState("open Calculator", {
    app: "Calculator",
    elements: [],
  });
  const q = buildQuestions(gs);
  assert.equal("hold_ms" in q, false);
  assert.ok(q.action.criteria.click_element);
  assert.equal(q.action.criteria.open_app !== undefined, true);
});

test("game questions include hold_ms and bounded game action criteria", () => {
  const gs = buildGatewayState(
    "play game",
    { app: "dosbox-x", elements: [] },
    { imageAsset: "screen" },
  );
  const q = buildQuestions(gs, { gameMode: true });
  assert.ok(q.hold_ms);
  assert.deepEqual(Object.keys(q.hold_ms.criteria), [
    "tap",
    "short",
    "medium",
    "long",
  ]);
  assert.deepEqual(Object.keys(q.action.criteria), [
    "key",
    "focus_window",
    "click_point",
    "read_screen",
    "stop",
  ]);
  assert.match(q.hold_ms.instructions, /asset "screen"/);
});

test("resolveHoldMs maps named presets and bounded ms values", () => {
  assert.equal(resolveHoldMs({ choice: "none" }), 5);
  assert.equal(resolveHoldMs({ choice: "tap" }), 60);
  assert.equal(resolveHoldMs({ choice: "short" }), 200);
  assert.equal(resolveHoldMs({ choice: "medium" }), 450);
  assert.equal(resolveHoldMs({ choice: "long" }), 900);
  assert.equal(resolveHoldMs("250ms"), 250);
  assert.equal(resolveHoldMs("99999"), 3000);
  assert.equal(resolveHoldMs(undefined), 5);
});

test("autopilot acts on moderate probabilities, mid goal_reached and mid next_action_safe with holdMs", () => {
  const c = createJevController({
    transport: () =>
      keyAnswers({ actionProb: 0.3, goalReached: 0.5, safe: 0.55 }),
    autopilot: true,
  });
  const d = c({
    goal: "play",
    state: { app: "dosbox-x", elements: [] },
    frameSeq: 1,
  });
  assert.equal(d.outcome, "act");
  assert.equal(d.action, "key");
  assert.equal(d.key, "shift+right");
  assert.equal(d.holdMs, 450);
});

test("autopilot floors directional arrow holds to 150ms on none while keeping menu taps at 5ms", () => {
  const arrow = createJevController({
    transport: () =>
      keyAnswers({
        key: "right",
        modifier: "none",
        hold: "none",
        actionProb: 0.6,
      }),
    autopilot: true,
  });
  assert.equal(arrow({ goal: "play", state: {}, frameSeq: 1 }).holdMs, 150);

  const enter = createJevController({
    transport: () =>
      keyAnswers({
        key: "enter",
        modifier: "none",
        hold: "none",
        actionProb: 0.6,
      }),
    autopilot: true,
  });
  assert.equal(enter({ goal: "play", state: {}, frameSeq: 1 }).holdMs, 5);
});

test("autopilot never emits ask/confirm on low confidence, ask choice, disallowed actions or transport errors", () => {
  const low = createJevController({
    transport: () => keyAnswers({ actionProb: 0.05 }),
    autopilot: true,
  });
  const dLow = low({ goal: "play", state: {}, frameSeq: 1 });
  assert.equal(dLow.outcome, "re-perceive");

  const ask = createJevController({
    transport: () => keyAnswers({ actionChoice: "ask", actionProb: 0.8 }),
    autopilot: true,
  });
  assert.equal(
    ask({ goal: "play", state: {}, frameSeq: 1 }).outcome,
    "re-perceive",
  );

  const typeIt = createJevController({
    transport: () => keyAnswers({ actionChoice: "type_text", actionProb: 0.9 }),
    autopilot: true,
  });
  const dType = typeIt({ goal: "play", state: {}, frameSeq: 1 });
  assert.equal(dType.outcome, "re-perceive");
  assert.equal(dType.reason, "action_outside_game_profile");

  const boom = createJevController({
    transport: () => {
      throw new Error("network down");
    },
    autopilot: true,
  });
  const dBoom = boom({ goal: "play", state: {}, frameSeq: 1 });
  assert.equal(dBoom.outcome, "re-perceive");
  assert.equal(dBoom.reason, "autopilot_transport_error_reperceive");
});

test("autopilot blocks cmd chords (e.g. cmd+q) even when model proposes them", () => {
  const c = createJevController({
    transport: () =>
      keyAnswers({ key: "q", modifier: "cmd", actionProb: 0.95, safe: 0.99 }),
    autopilot: true,
  });
  const d = c({ goal: "play", state: {}, frameSeq: 1 });
  assert.notEqual(d.outcome, "act");
  assert.equal(d.reason, "cmd_chord_blocked_in_game");
});

test("window-scoped click_point translates window-local cell pixels to global screen points", () => {
  const c = createJevController({
    transport: () => ({
      answers: {
        ...keyAnswers({ actionChoice: "click_point", actionProb: 0.95 })
          .answers,
        point_x: { choice: "8", probabilities: { 8: 0.8 } },
        point_y: { choice: "5", probabilities: { 5: 0.8 } },
      },
    }),
    autopilot: true,
  });
  const state = {
    app: "dosbox-x",
    elements: [],
    screen: { width: 960, height: 600 },
    captureScope: "window",
    windowBounds: { x: 400, y: 234, w: 960, h: 600 },
  };
  const d = c({ goal: "click menu", state, frameSeq: 1 });
  assert.equal(d.outcome, "act");
  assert.equal(d.action, "click_point");
  assert.ok(d.x >= 400 && d.x < 1360, `x=${d.x} must be inside window x range`);
  assert.ok(d.y >= 234 && d.y < 834, `y=${d.y} must be inside window y range`);
});

test("createGameScopedSender attaches pid/focus scope and refuses non-profile actions", () => {
  const seen = [];
  const s = createGameScopedSender(
    (intent) => {
      seen.push(intent);
      return { ok: true };
    },
    { pid: 777, app: "dosbox-x" },
  );
  s({ kind: "key", params: { chord: "right", holdMs: 400 } });
  assert.equal(seen[0].params.pid, 777);
  assert.equal(seen[0].params.focusIfNeeded, true);
  assert.equal(seen[0].params.holdMs, 400);

  s({ kind: "focus_window", params: { title: "wrong title" } });
  assert.equal(seen[1].params.title, "");
  assert.equal(seen[1].params.pid, 777);
  assert.equal(seen[1].params.app, "dosbox-x");

  const before = seen.length;
  const refused = s({ kind: "open_app", params: { name: "Safari" } });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "action_outside_game_profile");
  assert.equal(seen.length, before);
});

test("executor passes holdMs on key params to sender and omits when not given", async () => {
  const seen = [];
  const ex = createExecutor({
    sender: (intent) => {
      seen.push(intent);
      return { ok: true };
    },
  });
  await ex.execute({
    decision: {
      outcome: "act",
      action: "key",
      key: "right",
      holdMs: 150,
      frameSeq: 1,
    },
  });
  assert.equal(seen[0].params.holdMs, 150);
  await ex.execute({
    decision: { outcome: "act", action: "key", key: "left", frameSeq: 2 },
  });
  assert.deepEqual(seen[1].params, { chord: "left" });
});

test("createLiveSender sends holdMs/pid/focusIfNeeded JSON to helper and rejects invalid holdMs before spawn", () => {
  const inputs = [];
  const run = ({ input }) => {
    inputs.push(JSON.parse(input));
    return {
      status: 0,
      signal: null,
      stdout: JSON.stringify({ ok: true, kind: "key", ms: 10 }),
      stderr: "",
    };
  };
  const sender = createLiveSender({ run, enabled: true });
  const ok = sender({
    kind: "key",
    params: { chord: "right", holdMs: 400, pid: 1234, focusIfNeeded: true },
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(inputs[0], {
    kind: "key",
    chord: "right",
    holdMs: 400,
    pid: 1234,
    focusIfNeeded: true,
  });

  const bad = sender({ kind: "key", params: { chord: "right", holdMs: 9000 } });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, "invalid_hold_ms");
  assert.equal(inputs.length, 1);
});

test("perceiveLive with window-scoped capture passes pid to capture and maps OCR into global points", () => {
  let capArgs = null;
  const result = perceiveLive({
    capture: (args) => {
      capArgs = args;
      return {
        image: {
          path: FIXTURE_IMG,
          sha256: FIXTURE_SHA,
          width: 640,
          height: 400,
          mime: "image/png",
        },
        windowBounds: { x: 100, y: 200, w: 640, h: 400 },
      };
    },
    ax: () => ({
      pid: 55,
      frontmostPid: 55,
      app: "dosbox-x",
      windowTitle: "GAME",
      nodes: [],
      windowBounds: { x: 100, y: 200, w: 640, h: 400 },
    }),
    ocr: () => ({
      lines: [{ text: "MENU", bbox: { x: 0.25, y: 0.5, w: 0.5, h: 0.1 } }],
    }),
    pid: 55,
    ocrFallbackBelow: 5,
    seq: 3,
  });
  assert.deepEqual(capArgs, { pid: 55, app: "" });
  assert.equal(result.state.captureScope, "window");
  assert.deepEqual(result.state.screen, { width: 640, height: 400 });
  const menu = result.state.elements.find((e) => e.label === "MENU");
  assert.ok(menu, "OCR element present");
  assert.deepEqual(menu.bbox, [260, 400, 320, 40]);
  assert.equal(result.frame.screenshot.sha256, FIXTURE_SHA);
});

test("perceiveLive with both pid and app never passes both into ax dump (pid XOR app contract)", () => {
  let axArgs = null;
  const out = perceiveLive({
    capture: () => ({
      image: {
        path: FIXTURE_IMG,
        sha256: FIXTURE_SHA,
        width: 640,
        height: 400,
        mime: "image/png",
      },
      windowBounds: { x: 10, y: 20, w: 640, h: 400 },
    }),
    ax: {
      dump: (args) => {
        if (args.pid != null && args.app) {
          throw new Error(
            "controller adapter: ax accepts pid or app, not both",
          );
        }
        axArgs = args;
        return {
          pid: 55,
          frontmostPid: 55,
          app: "dosbox-x",
          windowTitle: "G",
          nodes: [],
          windowBounds: { x: 10, y: 20, w: 640, h: 400 },
        };
      },
    },
    axNodeCount: 0,
    app: "dosbox-x",
    pid: 55,
    ocrFallbackBelow: 0,
    seq: 1,
  });
  assert.deepEqual(axArgs, { pid: 55 });
  assert.equal(out.state.app, "dosbox-x");
});

test("loop stops immediately with stopped_by_owner/screen_locked when sender reports screen_locked", async () => {
  const ex = createExecutor({
    sender: () => ({ ok: false, refused: false, reason: "screen_locked" }),
  });
  let perceives = 0;
  const loop = createControllerLoop({
    goal: "play",
    perceive: () => {
      perceives++;
      return {
        frame: { seq: perceives, state: { app: "dosbox-x", elements: [] } },
        state: { app: "dosbox-x", elements: [] },
      };
    },
    decide: () => ({
      outcome: "act",
      action: "key",
      key: "right",
      frameSeq: perceives,
    }),
    executor: ex,
  });
  const out = await loop.run();
  assert.equal(out.status, "stopped_by_owner");
  assert.equal(out.reason, "screen_locked");
  assert.equal(perceives, 1);
});

test("loop honors stepIntervalMs via injected sleepImpl and maxDurationMs budget", async () => {
  const ex = createExecutor({ sender: () => ({ ok: true }) });
  const sleeps = [];
  let nowMs = 1000;
  const clock = { now: () => nowMs };
  const loop = createControllerLoop({
    goal: "play",
    clock,
    limits: { maxSteps: 50, stepIntervalMs: 25, maxDurationMs: 100 },
    sleepImpl: async (ms) => {
      sleeps.push(ms);
      nowMs += ms;
    },
    perceive: () => {
      const state = { app: "dosbox-x", elements: [] };
      return { frame: { seq: sleeps.length + 1, state }, state };
    },
    decide: ({ frame }) => ({
      outcome: "act",
      action: "key",
      key: "left",
      frameSeq: frame.seq,
    }),
    executor: ex,
  });
  const out = await loop.run();
  assert.equal(out.status, "max_steps");
  assert.equal(out.reason, "max_duration_ms");
  assert.ok(sleeps.length >= 3);
  assert.ok(sleeps.every((ms) => ms === 25));
});

test("loop default limits keep snapshot limits shape unchanged and never call sleepImpl", async () => {
  const ex = createExecutor({ sender: () => ({ ok: true }) });
  let slept = 0;
  let seq = 0;
  const loop2 = createControllerLoop({
    goal: "g",
    limits: { maxSteps: 2 },
    sleepImpl: async () => {
      slept++;
    },
    perceive: () => {
      seq++;
      return {
        frame: { seq, state: { elements: [] } },
        state: { elements: [] },
      };
    },
    decide: () => ({ outcome: "act", action: "key", key: "a", frameSeq: seq }),
    executor: ex,
  });
  const out = await loop2.run();
  assert.deepEqual(out.limits, { maxSteps: 2, maxConsecutiveRefusals: 2 });
  assert.equal(slept, 0);
});

test("config games section validates, defaults match and env config loads", () => {
  const d = defaultConfig();
  assert.equal(d.games.dir, "~/projects/dosbox");
  assert.equal(d.games.sound, true);
  const { config } = validateConfig({
    games: { sound: false, minActionProb: 0.3 },
  });
  assert.equal(config.games.sound, false);
  assert.equal(config.games.minActionProb, 0.3);
  assert.throws(
    () => validateConfig({ games: { minActionProb: 2 } }),
    /games\.minActionProb/,
  );
});

test("runGamesCli returns discovered games and prints JSON", (t) => {
  const lines = [];
  const dir = fixtureGamesDir(t);
  const games = runGamesCli(["--dir", dir, "--json"], {
    log: (s) => lines.push(s),
  });
  assert.ok(Array.isArray(games) && games.length >= 1);
  assert.ok(games.some((g) => g.title === "Prince of Persia"));
  const parsed = JSON.parse(lines.join("\n"));
  assert.equal(parsed.length, games.length);
});

test("run --game lifecycle: resolves game, launches silent when --no-sound, runs loop and stops on exit", async (t) => {
  const logs = [];
  const launched = [];
  const stopped = [];
  const fakeHandle = {
    pid: 654321,
    app: "dosbox-x",
    workRoot: "/tmp/fake-game-work",
  };
  const sentIntents = [];
  let seq = 0;
  const out = await runLoop(
    [
      "--game",
      "prince",
      "--dir",
      fixtureGamesDir(t),
      "--goal",
      "walk around",
      "--enable",
      "--max-steps",
      "2",
      "--duration-ms",
      "30000",
      "--no-sound",
      "--json",
    ],
    {
      log: (s) => logs.push(s),
      env: { ...process.env },
      launchGameFn: (spec, opts) => {
        launched.push({ spec, opts });
        return fakeHandle;
      },
      stopGameFn: async (handle, opts) => {
        stopped.push({ handle, opts });
        return { ok: true, sigkillUsed: false, exitedAfterSigterm: true };
      },
      perceive: () => {
        seq++;
        const state = {
          app: "dosbox-x",
          elements: [],
          screen: { width: 960, height: 600 },
        };
        return {
          frame: {
            seq,
            state,
            screenshot: {
              path: "/nonexistent/frame.jpg",
              sha256: "x".repeat(64),
            },
          },
          state,
        };
      },
      decide: ({ frame }) => ({
        outcome: "act",
        action: "key",
        key: "right",
        holdMs: 150,
        reason: "model_choice",
        frameSeq: frame.seq,
      }),
      sender: (intent) => {
        sentIntents.push(intent);
        return { ok: true, kind: intent.kind, ms: 1 };
      },
    },
  );
  assert.equal(launched.length, 1);
  assert.equal(
    logs.length,
    1,
    "exactly one output payload logged for --json game run",
  );
  assert.doesNotThrow(
    () => JSON.parse(logs[0]),
    "game --json stdout is pure JSON",
  );
  assert.equal(launched[0].spec.title, "Prince of Persia");
  assert.equal(launched[0].opts.sound, false);
  assert.equal(
    stopped.length,
    1,
    "stopGame called on completion when keep false",
  );
  assert.equal(out.game.title, "Prince of Persia");
  assert.equal(out.game.closedOnExit, true);
  assert.equal(out.status, "max_steps");
  assert.ok(Array.isArray(out.frameScreenshots));
  // First sender call is initial focus_window on the game pid; subsequent acts carry holdMs & pid scope.
  assert.equal(sentIntents[0].kind, "focus_window");
  assert.equal(sentIntents[0].params.pid, 654321);
  assert.ok(sentIntents.slice(1).length >= 1);
  assert.equal(sentIntents[1].params.holdMs, 150);
  assert.equal(sentIntents[1].params.pid, 654321);
});

test("run --game --keep leaves launched game running and game_not_found never launches", async (t) => {
  const gamesDir = fixtureGamesDir(t);
  let stopCalls = 0;
  const fakeHandle = { pid: 654322, app: "dosbox-x" };
  let seq = 0;
  const kept = await runLoop(
    [
      "--game",
      "dune",
      "--games-dir",
      gamesDir,
      "--enable",
      "--keep",
      "--max-steps",
      "1",
    ],
    {
      log: () => {},
      launchGameFn: () => fakeHandle,
      stopGameFn: async () => {
        stopCalls++;
        return { ok: true };
      },
      perceive: () => {
        seq++;
        return {
          frame: { seq, state: { elements: [] } },
          state: { elements: [] },
        };
      },
      decide: () => ({
        outcome: "act",
        action: "key",
        key: "enter",
        frameSeq: seq,
      }),
      sender: () => ({ ok: true }),
    },
  );
  assert.equal(kept.game.keep, true);
  assert.equal(stopCalls, 0);

  let launches = 0;
  const refused = await runLoop(
    ["--game", "zzzznopegame", "--games-dir", gamesDir, "--enable", "--json"],
    {
      log: () => {},
      launchGameFn: () => {
        launches++;
        return fakeHandle;
      },
    },
  );
  assert.equal(refused.refused, true);
  assert.equal(refused.reason, "game_not_found");
  assert.equal(launches, 0);
});

test("buildGameGoal includes title prompt and optional objective", () => {
  const g = buildGameGoal(
    { title: "Prince of Persia", prompt: "Find the sword." },
    "reach the door",
  );
  assert.match(g, /Prince of Persia/);
  assert.match(g, /Find the sword\./);
  assert.match(g, /reach the door/);
  assert.ok(GAME_THRESHOLDS.minActionProb < 0.6);
  assert.ok(GAME_ALLOWED_ACTIONS.includes("key"));
});

test("createLiveSession launches a game session, scopes perceive to pid and closes via stopGame on --no-keep abort", async (t) => {
  const stateDir = tempDir(t, "game-voice-state-");
  const runsDir = tempDir(t, "game-voice-runs-");
  const cfg = defaultConfig();
  cfg.live.enabled = true;
  cfg.games.dir = fixtureGamesDir(t);
  cfg.games.maxSteps = 30;
  cfg.games.maxDurationMs = 5000;
  cfg.games.stepIntervalMs = 5;

  const launchedPids = [];
  const stopped = [];
  const keyPayloads = [];
  const run = ({ input }) => {
    if (input) {
      const req = JSON.parse(input);
      keyPayloads.push(req);
    }
    return {
      status: 0,
      signal: null,
      stdout: JSON.stringify({ ok: true, kind: "key", ms: 1 }),
      stderr: "",
    };
  };

  let axDumps = 0;
  const fakeAx = {
    status: () => ({ accessibilityTrusted: true }),
    dump: () => {
      axDumps++;
      return {
        pid: 424242,
        frontmostPid: 424242,
        app: "dosbox-x",
        windowTitle: "DOSBox-X: PRINCE",
        nodes: [],
        windowBounds: { x: 100, y: 50, w: 640, h: 400 },
      };
    },
  };
  const fakeCapture = {
    status: () => ({ screenRecording: true }),
    capture: () => ({
      image: {
        path: FIXTURE_IMG,
        sha256: FIXTURE_SHA,
        width: 640,
        height: 400,
        mime: "image/png",
      },
      windowBounds: { x: 100, y: 50, w: 640, h: 400 },
    }),
  };
  const fakeInput = {
    status: () => ({ accessibilityTrusted: true, postEventAccess: true }),
  };

  const answers = keyAnswers({
    key: "right",
    modifier: "none",
    hold: "short",
    actionProb: 0.7,
  }).answers;
  answers.goal_reached = { noul: 0.95 };
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ answers, model: "jev-latest" }),
  });

  const session = createLiveSession({
    goal: "Play Prince of Persia",
    kind: "game",
    game: "Prince of Persia",
    config: cfg,
    env: { ...process.env },
    runsDir,
    stateDir,
    keep: false,
    capture: fakeCapture,
    ax: fakeAx,
    input: fakeInput,
    run,
    runOcr: () => ({ lines: [], width: 640, height: 400 }),
    fetchImpl,
    launchGameFn: () => {
      launchedPids.push(424242);
      return { pid: 424242, app: "dosbox-x", workRoot: "/tmp/fake-voice-game" };
    },
    stopGameFn: async (handle, opts) => {
      stopped.push({ pid: handle.pid, opts });
      return { ok: true };
    },
  });

  assert.equal(launchedPids.length, 1);
  assert.equal(session.kind, "game");
  // goal_reached 0.95 >= stopAt stops on first frame cleanly.
  const result = await session.settled;
  assert.equal(result.status, "done");

  // Abort and release closes launched game via stopGame (never cmd+q).
  session.abort("owner_stop");
  const rel = await session.release({ keep: false });
  assert.equal(rel.ok, true);
  assert.equal(stopped.length, 1);
  assert.equal(stopped[0].pid, 424242);
  assert.ok(
    keyPayloads.every(
      (p) => !(p.kind === "key" && String(p.chord).includes("cmd")),
    ),
  );
});
