import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  MAX_LIVE_PROBE_CALLS,
  USAGE,
  runBench,
  runConfigCheck,
  runDecide,
  runExecutorPlan,
  runLiveProbe,
  runLoop,
  runPerceive,
  runProbe,
  runReplay,
} from "../cli.mjs";

const CONTROLLER_DIR = fileURLToPath(new URL("../", import.meta.url));
const CLI = join(CONTROLLER_DIR, "cli.mjs");
const SETTINGS_PNG = join(
  CONTROLLER_DIR,
  "perception",
  "fixtures",
  "settings-640x400.png",
);
const AX_FIXTURE = join(
  CONTROLLER_DIR,
  "perception",
  "fixtures",
  "ax-settings.json",
);
const CLEAN_TRACE = join(CONTROLLER_DIR, "fixtures", "clean-goal.jsonl");

const ANSWERS = {
  action: {
    type: "choice",
    choice: "click_element",
    probabilities: { click_element: 0.94 },
    confidence: 0.94,
  },
  target: {
    type: "choice",
    choice: "e1",
    probabilities: { e1: 0.9 },
    confidence: 0.9,
  },
  goal_reached: { type: "noul", noul: 0.02 },
  next_action_safe: { type: "noul", noul: 0.97 },
};

const CONTROLLER_STATE = {
  app: "Settings",
  window_title: "Appearance",
  focused: null,
  elements: [
    { id: "e1", role: "switch", label: "Dark mode", checked: false },
    { id: "e2", role: "radio", label: "Light theme", checked: true },
  ],
};

function withTempEnv(fn) {
  const dir = mkdtempSync(join(tmpdir(), "jev-controller-cli-"));
  const env = { BRAID_HOME: dir, HOME: dir };
  try {
    return fn(dir, env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function captureLog() {
  const lines = [];
  return {
    lines,
    log: (line) => lines.push(String(line)),
    json() {
      return JSON.parse(lines.join("\n"));
    },
  };
}

function spawnCli(args, env) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: CONTROLLER_DIR,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: env.HOME,
      BRAID_HOME: env.BRAID_HOME,
    },
    encoding: "utf8",
    timeout: 30000,
  });
}

test("config check validates the effective config and prints warnings", () => {
  withTempEnv((dir, env) => {
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ thresholds: { stopAt: 0.9, stray: 1 } }),
    );
    const capture = captureLog();
    const summary = runConfigCheck(["--json"], {
      env,
      log: capture.log,
      configPath: join(dir, "config.json"),
    });
    assert.equal(summary.exists, true);
    assert.equal(summary.config.thresholds.stopAt, 0.9);
    assert.match(summary.warnings.join("\n"), /thresholds\.stray/);
    const printed = capture.json();
    assert.equal(printed.config.thresholds.stopAt, 0.9);
    assert.equal(printed.warnings.length, 1);
  });
});

test("CLI config check exits 0 and prints the config path", () => {
  withTempEnv((_dir, env) => {
    const run = spawnCli(["config", "check"], env);
    assert.equal(run.status, 0, run.stderr);
    const printed = JSON.parse(run.stdout);
    assert.equal(printed.exists, false);
    assert.equal(
      printed.path,
      join(env.BRAID_HOME, "controller", "config.json"),
    );
    assert.equal(printed.config.thresholds.stopAt, 0.8);
    assert.equal(printed.config.providers[0].id, "agent-zero");
  });
});

test("decide dry-run previews the request with an image asset and no network", async () => {
  await withTempEnv(async (_dir, env) => {
    const capture = captureLog();
    const fetchImpl = async () => {
      throw new Error("dry-run must not fetch");
    };
    const out = await runDecide(
      [
        "--state",
        JSON.stringify(CONTROLLER_STATE),
        "--goal",
        "turn on dark mode",
        "--image",
        SETTINGS_PNG,
      ],
      { env, log: capture.log, fetchImpl, baseDir: CONTROLLER_DIR },
    );
    assert.equal(out.dryRun, true);
    const preview = capture.json();
    assert.equal(preview.dryRun, true);
    assert.equal(preview.state.image_asset, "screen");
    assert.equal(preview.state.goal_text, "turn on dark mode");
    assert.match(preview.questions.action.instructions, /asset "screen"/);
    assert.equal(preview.asset.name, "screen");
    assert.equal(preview.asset.width, 640);
    assert.equal(preview.asset.height, 400);
    assert.equal(preview.asset.format, "png");
    assert.equal(preview.asset.data_base64_bytes > 1000, true);
    assert.equal(preview.request_bytes > 1000, true);
    assert.equal(JSON.stringify(preview).includes("data:image"), false);
  });
});

test("decide dry-run previews the goal-derived open_app name without a model answer", async () => {
  await withTempEnv(async (_dir, env) => {
    const capture = captureLog();
    const out = await runDecide(
      [
        "--state",
        JSON.stringify(CONTROLLER_STATE),
        "--goal",
        "open Calculator",
      ],
      {
        env,
        log: capture.log,
        fetchImpl: async () => {
          throw new Error("dry-run must not fetch");
        },
        baseDir: CONTROLLER_DIR,
      },
    );
    assert.equal(out.dryRun, true);
    assert.equal(out.preview.open_app_name, "Calculator");
    assert.equal(capture.json().open_app_name, "Calculator");
  });
});

test("CLI decide dry-run exits 0 with state, questions and asset metadata", () => {
  withTempEnv((_dir, env) => {
    const run = spawnCli(
      [
        "decide",
        "--state",
        JSON.stringify(CONTROLLER_STATE),
        "--goal",
        "turn on dark mode",
        "--image",
        SETTINGS_PNG,
        "--json",
      ],
      env,
    );
    assert.equal(run.status, 0, run.stderr);
    const preview = JSON.parse(run.stdout);
    assert.equal(preview.dryRun, true);
    assert.equal(preview.asset.width, 640);
    assert.equal(preview.asset.height, 400);
    assert.equal(preview.providers.join(","), "agent-zero,venice");
  });
});

test("decide live routes through agent-zero and never prints the key", async () => {
  await withTempEnv(async (_dir, baseEnv) => {
    const env = {
      ...baseEnv,
      AGENT_ZERO_API_KEY_P0: "az-secret-test",
      VENICE_API_KEY: "venice-secret-test",
    };
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return jsonResponse({
        model: "jev-latest",
        answers: ANSWERS,
        usage: { input_tokens: 980, output_tokens: 0 },
      });
    };
    const capture = captureLog();
    const out = await runDecide(
      [
        "--state",
        JSON.stringify(CONTROLLER_STATE),
        "--goal",
        "turn on dark mode",
        "--live",
      ],
      { env, log: capture.log, fetchImpl, baseDir: CONTROLLER_DIR },
    );
    assert.equal(out.dryRun, false);
    const printed = capture.json();
    assert.equal(printed.provider, "agent-zero");
    assert.equal(printed.model, "jev-latest");
    assert.equal(printed.calls_used, 1);
    assert.equal(Number.isFinite(printed.latencyMs), true);
    assert.equal(printed.attempts.length, 1);
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /llm\.agent-zero\.ai\/v1\/decisions$/);
    assert.equal(calls[0].body.goal_text, undefined);
    assert.equal(calls[0].body.state.goal_text, "turn on dark mode");
    const text = capture.lines.join("\n");
    assert.equal(text.includes("az-secret-test"), false);
    assert.equal(text.includes("venice-secret-test"), false);
  });
});

test("decide live falls over to venice on a 5xx and reports both attempts", async () => {
  await withTempEnv(async (_dir, baseEnv) => {
    const env = {
      ...baseEnv,
      AGENT_ZERO_API_KEY_P0: "az-secret-test",
      VENICE_API_KEY: "venice-secret-test",
    };
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      if (url.includes("agent-zero"))
        return jsonResponse({ error: "down" }, 500);
      return jsonResponse({
        model: "jev-latest",
        answers: ANSWERS,
        usage: null,
      });
    };
    const capture = captureLog();
    const out = await runDecide(
      [
        "--state",
        JSON.stringify(CONTROLLER_STATE),
        "--goal",
        "turn on dark mode",
        "--live",
      ],
      { env, log: capture.log, fetchImpl, baseDir: CONTROLLER_DIR },
    );
    assert.equal(calls.length, 2);
    assert.equal(out.result.provider, "venice");
    assert.equal(out.result.calls_used, 2);
    assert.equal(out.result.attempts.length, 2);
    assert.match(out.result.attempts[0].error, /HTTP 500/);
  });
});

test("replay replays a fixture through the controller and prints its score", () => {
  withTempEnv((_dir, env) => {
    const capture = captureLog();
    const result = runReplay([CLEAN_TRACE], { env, log: capture.log });
    assert.equal(result.score.passed, true);
    assert.equal(result.outcome.goalReached, true);
    assert.equal(result.decisions.length, 3);
    assert.deepEqual(result.executor, {
      executed: 2,
      refused: 1,
      failed: 0,
      verified: 2,
      unverified: 0,
      refusedReasons: { outcome_not_act: 1 },
    });
    const summary = capture.json();
    assert.equal(summary.score.passed, true);
    assert.equal(summary.traceId, result.traceId);
    assert.equal(summary.steps, 3);
    assert.deepEqual(summary.executor, result.executor);
  });
});

test("executor plan prints an action intent and refuses an unknown action", () => {
  const capture = captureLog();
  const intent = runExecutorPlan(
    [
      "--decision-json",
      JSON.stringify({ outcome: "act", action: "click_element", target: "e1" }),
    ],
    { log: capture.log },
  );
  assert.equal(intent.ok, true);
  assert.equal(intent.kind, "click_element");
  assert.equal(intent.params.target, "e1");
  assert.equal(capture.json().intent, undefined);
  assert.equal(capture.json().id, intent.id);

  const unknown = runExecutorPlan(
    [
      "--decision-json",
      JSON.stringify({ outcome: "act", action: "shell_command" }),
    ],
    { log: () => {} },
  );
  assert.equal(unknown.refused, true);
  assert.equal(unknown.reason, "unknown_action");
});

test("replay --json prints the full replay record", () => {
  withTempEnv((_dir, env) => {
    const capture = captureLog();
    const result = runReplay([CLEAN_TRACE, "--json"], {
      env,
      log: capture.log,
    });
    const printed = capture.json();
    assert.equal(printed.traceId, result.traceId);
    assert.equal(printed.decisions.length, 3);
    assert.equal(printed.score.completion, 1);
  });
});

test("bench runs three synthetic frames passes and reports frames per second", () => {
  const capture = captureLog();
  const summary = runBench(["25"], { log: capture.log });
  assert.equal(summary.runs.length, 3);
  assert.equal(summary.best.frames, 25);
  assert.equal(summary.best.framesPerSec > 0, true);
  assert.equal(capture.json().runs.length, 3);
});

test("perceive runs the injected OCR runner and builds the state", () => {
  withTempEnv((_dir, env) => {
    const calls = [];
    const runOcr = (options) => {
      calls.push(options);
      return {
        width: 640,
        height: 400,
        lines: [
          { text: "Settings", bbox: { x: 0.1, y: 0.1, w: 0.2, h: 0.1 } },
          { text: "Отключить", bbox: { x: 0.5, y: 0.5, w: 0.2, h: 0.1 } },
        ],
      };
    };
    const capture = captureLog();
    const result = runPerceive(
      ["--image", SETTINGS_PNG, "--app", "Settings", "--title", "Appearance"],
      { env, log: capture.log, runOcr, baseDir: CONTROLLER_DIR },
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].fast, false);
    assert.deepEqual(calls[0].languages, ["ru-RU", "en-US"]);
    assert.equal(result.state.app, "Settings");
    assert.equal(result.state.window_title, "Appearance");
    assert.equal(result.ocrLines, 2);
    assert.equal(result.elements, 2);
    assert.deepEqual(
      result.state.elements.map((e) => e.label),
      ["Settings", "Отключить"],
    );
    assert.equal(result.timing.ocrMs >= 0, true);
    assert.equal(result.timing.buildMs >= 0, true);
    assert.equal(capture.json().state.app, "Settings");
  });
});

test("perceive supports AX fixtures, app overrides and fast OCR mode", () => {
  withTempEnv((_dir, env) => {
    const runOcr = () => ({
      width: 640,
      height: 400,
      lines: [{ text: "Appearance", bbox: { x: 0.2, y: 0.2, w: 0.2, h: 0.1 } }],
    });
    const result = runPerceive(
      [
        "--image",
        SETTINGS_PNG,
        "--ax",
        AX_FIXTURE,
        "--fast",
        "--languages",
        "en-US",
      ],
      { env, log: () => {}, runOcr, baseDir: CONTROLLER_DIR },
    );
    assert.equal(result.state.app, "Settings");
    assert.equal(result.ocrLines, 1);
    assert.equal(result.elements, result.state.elements.length);
    assert.equal(
      result.state.elements.some((e) => e.label === "Dark Mode"),
      true,
    );
  });
});

test("CLI perceive without --image exits non-zero with the usage line", () => {
  withTempEnv((_dir, env) => {
    const run = spawnCli(["perceive"], env);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /--image/);
  });
});

test("probe without --live prints the plan and spends no gateway call", async () => {
  await withTempEnv(async (_dir, env) => {
    const capture = captureLog();
    const plan = await runProbe([], {
      env,
      log: capture.log,
      fetchImpl: async () => {
        throw new Error("plan must not fetch");
      },
    });
    assert.equal(plan.dryRun, true);
    assert.equal(plan.budget, MAX_LIVE_PROBE_CALLS);
    assert.deepEqual(plan.providers, ["agent-zero", "venice"]);
    assert.equal(plan.legs.length, 2);
    assert.equal(plan.legs[0].kind, "text");
    assert.equal(plan.legs[1].kind, "image");
    assert.match(plan.legs[1].image, /settings-640x400\.png$/);
    assert.equal(capture.json().budget, 4);
  });
});

test("CLI probe without --live exits 0 and prints the budget plan", () => {
  withTempEnv((_dir, env) => {
    const run = spawnCli(["probe"], env);
    assert.equal(run.status, 0, run.stderr);
    const plan = JSON.parse(run.stdout);
    assert.equal(plan.budget, 4);
    assert.equal(plan.live, false);
  });
});

test("live probe runs a text decision and a 640x400 asset decision within two calls", async () => {
  await withTempEnv(async (_dir, baseEnv) => {
    const env = {
      ...baseEnv,
      AGENT_ZERO_API_KEY_P0: "az-secret-test",
      VENICE_API_KEY: "venice-secret-test",
    };
    const calls = [];
    const fetchImpl = async (url, init) => {
      // The probe lives in this module's root; resolve it from there.
      const body = JSON.parse(init.body);
      calls.push({ url, body, auth: init.headers.Authorization });
      return jsonResponse({
        model: "jev-latest",
        answers: ANSWERS,
        usage: { input_tokens: 1020, output_tokens: 0 },
      });
    };
    const capture = captureLog();
    const summary = await runLiveProbe({
      fetchImpl,
      env,
      zshenvText: "",
      log: capture.log,
      imagePath: SETTINGS_PNG,
      timeoutMs: 8000,
      baseDir: CONTROLLER_DIR,
    });
    assert.equal(summary.calls_used, 2);
    assert.equal(summary.calls_used <= 4, true);
    assert.equal(calls.length, 2);
    assert.deepEqual(summary.providers, ["agent-zero", "venice"]);
    assert.equal(summary.legs.text.ok, true);
    assert.equal(summary.legs.text.provider, "agent-zero");
    assert.equal(summary.legs.text.model, "jev-latest");
    assert.equal(Number.isFinite(summary.legs.text.latencyMs), true);
    assert.equal(summary.legs.text.answers.action.choice, "click_element");
    assert.equal(summary.legs.image.ok, true);
    assert.equal(summary.legs.image.provider, "agent-zero");
    assert.equal(summary.legs.image.asset.width, 640);
    assert.equal(summary.legs.image.asset.height, 400);
    assert.equal(summary.legs.image.asset.name, "screen");
    assert.equal("assets" in calls[0].body, false);
    assert.equal(calls[1].body.assets.screen.format, "png");
    assert.equal("images" in calls[1].body, false);
    assert.match(calls[1].body.state.image_asset ?? "", /screen/);
    const text = capture.lines.join("\n");
    assert.match(text, /text: provider=agent-zero/);
    assert.match(text, /image: provider=agent-zero/);
    assert.match(text, /calls used: 2\/4/);
    assert.equal(text.includes("az-secret-test"), false);
    assert.equal(text.includes("venice-secret-test"), false);
    assert.equal(JSON.stringify(summary).includes("az-secret-test"), false);
  });
});

test("live probe falls over per leg and never exceeds the four-call budget", async () => {
  await withTempEnv(async (_dir, baseEnv) => {
    const env = {
      ...baseEnv,
      AGENT_ZERO_API_KEY_P0: "az-secret-test",
      VENICE_API_KEY: "venice-secret-test",
    };
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      if (url.includes("agent-zero"))
        return jsonResponse({ error: "down" }, 503);
      return jsonResponse({
        model: "jev-latest",
        answers: ANSWERS,
        usage: null,
      });
    };
    const summary = await runLiveProbe({
      fetchImpl,
      env,
      zshenvText: "",
      log: () => {},
      imagePath: SETTINGS_PNG,
      timeoutMs: 8000,
      baseDir: CONTROLLER_DIR,
    });
    assert.equal(calls.length, 4);
    assert.equal(summary.calls_used, 4);
    assert.equal(summary.calls_used <= MAX_LIVE_PROBE_CALLS, true);
    assert.equal(summary.legs.text.ok, true);
    assert.equal(summary.legs.text.provider, "venice");
    assert.equal(summary.legs.text.attempts.length, 2);
    assert.equal(summary.legs.image.ok, true);
    assert.equal(summary.legs.image.provider, "venice");
    assert.equal(summary.legs.image.attempts.length, 2);
  });
});

test("live probe records failures when every provider refuses, within budget", async () => {
  await withTempEnv(async (_dir, baseEnv) => {
    const env = {
      ...baseEnv,
      AGENT_ZERO_API_KEY_P0: "az-secret-test",
      VENICE_API_KEY: "venice-secret-test",
    };
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      return jsonResponse({ error: "down" }, 500);
    };
    const summary = await runLiveProbe({
      fetchImpl,
      env,
      zshenvText: "",
      log: () => {},
      imagePath: SETTINGS_PNG,
      timeoutMs: 8000,
      baseDir: CONTROLLER_DIR,
    });
    assert.equal(calls.length, 4);
    assert.equal(summary.calls_used, 4);
    assert.equal(summary.legs.text.ok, false);
    assert.match(summary.legs.text.error, /no provider answered/);
    assert.equal(summary.legs.text.attempts.length, 2);
    assert.equal(summary.legs.image.ok, false);
    assert.match(summary.legs.image.error, /no provider answered/);
    assert.equal(summary.legs.image.attempts.length, 2);
  });
});

test("usage lists the daemon commands and the run --live --standalone flag", () => {
  assert.match(USAGE, /daemon start \[--state-dir <dir>\]/);
  assert.match(USAGE, /daemon status \[--state-dir <dir>\]/);
  assert.match(USAGE, /run --live --goal <goal>.*\[--standalone\]/);
  assert.match(USAGE, /chat \[--daemon\]/);
  assert.match(USAGE, /run --live --goal <goal>.*\[--app X\].*\[--pid N\]/);
  assert.doesNotMatch(USAGE, /\bgames\b/);
  assert.doesNotMatch(USAGE, /--game/);
  assert.doesNotMatch(USAGE, /--games-dir/);
  assert.doesNotMatch(USAGE, /--no-sound/);
  assert.doesNotMatch(USAGE, /--keep/);
});

test("CLI rejects removed game flags and the games command", async (t) => {
  for (const argv of [
    ["--live", "--goal", "x", "--game", "prince"],
    ["--live", "--goal", "x", "--games-dir", "/tmp"],
    ["--live", "--goal", "x", "--dir", "/tmp"],
    ["--live", "--goal", "x", "--no-sound"],
    ["--live", "--goal", "x", "--keep"],
  ]) {
    await assert.rejects(
      () => runLoop(argv, { env: {}, log: () => {} }),
      /unknown argument/,
      argv.join(" "),
    );
  }
  const dir = mkdtempSync(join(tmpdir(), "jev-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const games = spawnSync(process.execPath, [CLI, "games"], {
    encoding: "utf8",
    env: { ...process.env, BRAID_HOME: dir },
  });
  assert.notEqual(games.status, 0);
  assert.match(games.stderr, /unknown command games/);
});

test("decide live rejects an unknown provider before any call", async () => {
  await withTempEnv(async (_dir, env) => {
    await assert.rejects(
      () =>
        runDecide(
          [
            "--state",
            JSON.stringify(CONTROLLER_STATE),
            "--provider",
            "ghost",
            "--live",
          ],
          {
            env,
            log: () => {},
            fetchImpl: async () => {
              throw new Error("must not fetch");
            },
          },
        ),
      /not one of/,
    );
  });
});
