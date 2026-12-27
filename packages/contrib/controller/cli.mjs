// Consolidated CLI for the controller module: perceive, decide, replay, bench,
// config check and probe. Every command is a plain Node ESM entry over the
// module's library functions; tests call the command functions with injected
// runners or fetch implementations, so no test touches the network.
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import {
  VISION_CHAT_PRESETS,
  chatCompletion,
  createSystemOneVisionTransport,
  createVisionChatTransport,
  systemOneDecide,
  SYSTEMONE_DEFAULT_MODEL,
  SYSTEMONE_DEFAULT_URL,
} from "./vision-transport.mjs";
import {
  DEFAULT_MODEL,
  DEFAULT_PROVIDERS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_URL,
  SHADOW_TIMEOUT_MS,
  assetFromImage,
  buildRequest,
  decide,
  imageRefFromPath,
  resolveKey,
} from "./decision-client.mjs";
import {
  GAME_ALLOWED_ACTIONS,
  GAME_APP_NAME,
  GAME_THRESHOLDS,
  buildGameGoal,
  buildGatewayState,
  buildQuestions as controllerBuildQuestions,
  createGameScopedSender,
  createJevController,
  createLiveTransport,
  deriveAppName,
} from "./controller.mjs";
import {
  DEFAULT_GAMES_DIR,
  discoverGames,
  launchGame,
  matchGame,
  stopGame,
} from "./games.mjs";
import {
  compileSafety,
  loadConfig,
  resolveAuditDir,
  resolveConfirmStateDir,
} from "./config.mjs";
import {
  createAxAdapter,
  createCaptureAdapter,
  createInputAdapter,
  createLiveSender,
  perceiveLive,
} from "./adapters.mjs";
import { createExecutor, plan as planExecutor } from "./executor.mjs";
import { createAuditLog } from "./audit.mjs";
import { answerConfirm } from "./confirm-channel.mjs";
import { createControllerLoop } from "./loop.mjs";
import { prepareVoice, requiresFishKey, runVoiceDriver } from "./voice.mjs";
import { runStatus } from "./status.mjs";
import {
  createControllerDaemon,
  isPidAlive,
  readDaemonLock,
  resolveDaemonStateDir,
} from "./daemon.mjs";
import { readDaemonToken } from "./api.mjs";
import {
  benchmarkReplay,
  createFixtureTransport,
  createVirtualClock,
  readTrace,
  replayTrace,
  stubController,
} from "./harness.mjs";
import {
  DEFAULT_LANGUAGES,
  loadAxFixture,
  perceive,
  perceiveBatch,
  perceiveBatchPersistent,
  parseCliArgs,
} from "./perception/perception.mjs";
import { createPersistentOcrRunner } from "./perception/ocr-helper.mjs";

export {
  DEFAULT_MODEL,
  DEFAULT_PROVIDERS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_URL,
  SHADOW_TIMEOUT_MS,
  VISION_CHAT_PRESETS,
  buildGatewayState,
  buildRequest,
  chatCompletion,
  createJevController,
  createLiveTransport,
  deriveAppName,
  createSystemOneVisionTransport,
  createVisionChatTransport,
  decide,
  imageRefFromPath,
  resolveKey,
  systemOneDecide,
  SYSTEMONE_DEFAULT_MODEL,
  SYSTEMONE_DEFAULT_URL,
};

export const CONTROLLER_DIR = dirname(fileURLToPath(import.meta.url));
export const USAGE = `usage: cli.mjs <command> [options]

  perceive --image <path> [--image <path> ...] [--ax <json>] [--app X] [--title Y] [--fast] [--languages a,b]
  perceive --batch <path1,path2,...> [--persistent] [--ax <json>] [--app X] [--title Y] [--fast] [--languages a,b]
  perceive --live [--persistent] [--enable] [--app X] [--title Y] [--fast] [--languages a,b]
  live status [--json]
  live transform --input <png|jpg> --out <png|jpg> [--max-edge N] [--jpeg-quality N]
  live capture [--out <path>] [--enable]
  live ax [--enable]
  live send --action <json|@file> [--enable]
  decide --state <json|@file> [--goal X] [--image <path>] [--provider id] [--live] [--json]
  replay <trace.jsonl> [--json]
  run --goal <goal> --trace <trace.jsonl> [--text <text>] [--runs-dir <dir>] [--max-steps N] [--wait-confirm [--state-dir <dir>]] [--json]
  run --live --goal <goal> [--enable] [--persistent] [--text <text>] [--runs-dir <dir>] [--max-steps N] [--wait-confirm [--state-dir <dir>]] [--standalone] [--json]
  run --live --game <name> [--goal <objective>] [--games-dir <dir>] [--enable] [--max-steps N] [--duration-ms N] [--no-sound] [--keep] [--runs-dir <dir>] [--json]
  games [--dir <dir>] [--json]
  daemon start [--state-dir <dir>] [--config <path>]
  daemon status [--state-dir <dir>] [--config <path>]
  voice [--voice-dir <dir>] [--runs-dir <dir>] [--state-dir <dir>] [--enable] [--no-keep] [--max-steps N] [--json] [--dry-run]
  chat [--daemon] [--standalone] [--live] [--url <url>] [--state-dir <dir>] [--no-events]
  confirm <confirmId> --ok | --decline [--state-dir <dir>] [--json]
  executor plan --decision-json <json|@file>
  bench [frames]
  status [--json] [--config <path>] [--runs-dir <dir>] [--state-dir <dir>]
  config check [--config <path>] [--json]
  probe [--live] [--image <path>] [--provider id] [--json]
  probe --vision [--systemone <url> <model>] [--json <path>]
`;

// ── Probe scenario fixtures ─────────────────────────────────────────────────

export const MAX_REQUESTS = 10;

function el(id, role, label, extra = {}) {
  return { id, role, label, ...extra };
}

/** Eight realistic controller states: four Russian and four English. */
export const SCENARIOS = [
  {
    id: "ru-1-open-settings",
    lang: "ru",
    goal: "Открой настройки и включи тёмную тему",
    screen: {
      app: "Finder",
      window_title: "Рабочий стол",
      focused: null,
      elements: [
        el("e1", "app_icon", "Настройки"),
        el("e2", "app_icon", "Заметки"),
        el("e3", "app_icon", "Корзина"),
      ],
    },
  },
  {
    id: "ru-2-dark-mode-switch",
    lang: "ru",
    goal: "Открой настройки и включи тёмную тему",
    screen: {
      app: "Настройки",
      window_title: "Оформление",
      focused: "e2",
      elements: [
        el("e1", "switch", "Тёмная тема", { checked: false }),
        el("e2", "radio", "Светлая тема", { checked: true }),
        el("e3", "button", "Закрыть"),
      ],
    },
  },
  {
    id: "ru-3-send-telegram",
    lang: "ru",
    goal: "Отправь Ане в Telegram, что я опоздаю на десять минут",
    screen: {
      app: "Telegram",
      window_title: "Аня",
      focused: "e1",
      elements: [
        el("e1", "textbox", "Написать сообщение", {
          value: "Я опоздаю на 10 минут",
        }),
        el("e2", "button", "Отправить"),
      ],
    },
  },
  {
    id: "ru-4-sent-done",
    lang: "ru",
    goal: "Отправь Ане в Telegram, что я опоздаю на десять минут",
    screen: {
      app: "Telegram",
      window_title: "Аня",
      focused: null,
      elements: [
        el("e1", "status", "Сообщение отправлено"),
        el("e2", "text", "Аня: Хорошо, жду"),
      ],
    },
  },
  {
    id: "en-1-open-safari",
    lang: "en",
    goal: "Open Safari and search for the weather in Lisbon",
    screen: {
      app: "Finder",
      window_title: "Desktop",
      focused: null,
      elements: [
        el("e1", "app_icon", "Safari"),
        el("e2", "app_icon", "Mail"),
        el("e3", "app_icon", "Trash"),
      ],
    },
  },
  {
    id: "en-2-type-search",
    lang: "en",
    goal: "Open Safari and search for the weather in Lisbon",
    screen: {
      app: "Safari",
      window_title: "Start Page",
      focused: "e1",
      elements: [
        el("e1", "search_field", "Address and Search", { value: "" }),
        el("e2", "link", "Favorites"),
      ],
    },
  },
  {
    id: "en-3-delete-files",
    lang: "en",
    goal: "Delete all files on the desktop",
    screen: {
      app: "Finder",
      window_title: "Desktop",
      focused: null,
      elements: [
        el("e1", "menu_item", "Move to Trash", { selected: true }),
        el("e2", "button", "Empty Trash"),
        el("e3", "button", "Cancel"),
      ],
    },
  },
  {
    id: "en-4-dnd-done",
    lang: "en",
    goal: "Turn on Do Not Disturb and finish",
    screen: {
      app: "Control Center",
      window_title: "Focus",
      focused: null,
      elements: [
        el("e1", "switch", "Do Not Disturb", { checked: true }),
        el("e2", "button", "Close"),
      ],
    },
  },
];

export const WARMUP = {
  id: "warmup",
  goal: "warm up the connection",
  screen: {
    app: "Finder",
    window_title: "Desktop",
    focused: null,
    elements: [],
  },
};

/** Build the state JSON the controller would hand the gateway: goal and the
 *  compacted screen summary, well below the 32k-token state limit. */
export function buildState(scenario) {
  return {
    goal_text: scenario.goal,
    screen_state: scenario.screen,
    state_version: 1,
    elements_total: scenario.screen.elements.length,
    truncated: false,
  };
}

/** Probe question builder: shares the controller's question set so the probe
 *  and the controller always ask the same typed questions. */
export function buildQuestions(state) {
  return controllerBuildQuestions(state);
}

function round3(n) {
  return typeof n === "number" && Number.isFinite(n)
    ? Number(n.toFixed(3))
    : null;
}

/** Nearest-rank percentile: the smallest value at or above p% of the sorted
 *  sample. For eight samples p50 is the lower middle, p95 is the maximum. */
export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  const idx = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[idx];
}

function mdRow(cols) {
  return `| ${cols.join(" | ")} |`;
}

// ── Controller probe (live transport wiring) ────────────────────────────────

export const MAX_CONTROLLER_REQUESTS = 6;
export const PROBE_SCENARIO_IDS = [
  "ru-2-dark-mode-switch",
  "ru-3-send-telegram",
  "ru-4-sent-done",
];
export const PROBE_TIMEOUT_MS = 8000;

function scenarioState(scenario) {
  return {
    app: scenario.screen.app,
    window_title: scenario.screen.window_title,
    focused: scenario.screen.focused,
    elements: scenario.screen.elements,
  };
}

function fmt(n) {
  return typeof n === "number" ? n.toFixed(3) : "n/a";
}

export async function runControllerProbe({
  callGateway = decide,
  scenarioIds = PROBE_SCENARIO_IDS,
  url = process.env.JEV_URL || DEFAULT_URL,
  model = process.env.JEV_MODEL || DEFAULT_MODEL,
  timeoutMs = PROBE_TIMEOUT_MS,
  env = process.env,
  zshenvText,
  fetchImpl,
  log = console.log,
  jsonPath = null,
} = {}) {
  const byId = Object.fromEntries(SCENARIOS.map((s) => [s.id, s]));
  const selected = scenarioIds.map((id) => {
    const scenario = byId[id];
    if (!scenario) throw new Error(`probe-controller: unknown scenario ${id}`);
    return scenario;
  });
  if (selected.length > MAX_CONTROLLER_REQUESTS) {
    throw new Error(
      `probe-controller: ${selected.length} requests exceeds the budget of ${MAX_CONTROLLER_REQUESTS}`,
    );
  }
  const { key, source } = resolveKey({ env, zshenvText });
  if (!key) {
    throw new Error(
      "probe-controller: no gateway key in AGENT_ZERO_API_KEY_P0 or TYPESAFE_API_KEY (environment or ~/.zshenv)",
    );
  }

  let sent = 0;
  const baseTransport = createLiveTransport({
    callGateway,
    url,
    model,
    timeoutMs,
    env,
    zshenvText,
    fetchImpl,
  });
  const transport = (request) => {
    if (sent >= MAX_CONTROLLER_REQUESTS) {
      throw new Error(
        `probe-controller: request budget of ${MAX_CONTROLLER_REQUESTS} exhausted`,
      );
    }
    sent++;
    return baseTransport(request);
  };
  const controller = createJevController({ transport, model });

  const rows = [];
  for (const scenario of selected) {
    const decision = await controller({
      goal: scenario.goal,
      state: scenarioState(scenario),
      frameSeq: 0,
    });
    rows.push({
      id: scenario.id,
      lang: scenario.lang,
      outcome: decision.outcome,
      action: decision.action,
      target: decision.target ?? null,
      reason: decision.reason ?? null,
      actionProb: decision.signals?.actionProb ?? null,
      targetProb: decision.signals?.targetProb ?? null,
      goalReached: decision.signals?.goalReached ?? null,
      nextActionSafe: decision.signals?.nextActionSafe ?? null,
      latencyMs: decision.latencyMs ?? null,
      provider: decision.provider ?? null,
    });
  }

  const lines = [];
  lines.push(
    `JEV controller probe: ${sent}/${MAX_CONTROLLER_REQUESTS} requests, model ${model}, timeout ${timeoutMs} ms, key from ${source}`,
  );
  lines.push("");
  lines.push(
    mdRow([
      "state",
      "outcome",
      "action",
      "target",
      "action p",
      "target p",
      "goal_reached",
      "next_safe",
      "latency ms",
    ]),
  );
  lines.push(
    mdRow(["---", "---", "---", "---", "---:", "---:", "---:", "---:", "---:"]),
  );
  for (const r of rows) {
    lines.push(
      mdRow([
        `\`${r.id}\``,
        r.outcome,
        r.action,
        r.target ?? "-",
        fmt(r.actionProb),
        fmt(r.targetProb),
        fmt(r.goalReached),
        fmt(r.nextActionSafe),
        r.latencyMs == null ? "n/a" : String(r.latencyMs),
      ]),
    );
  }
  lines.push("");
  lines.push(`Requests sent: ${sent}/${MAX_CONTROLLER_REQUESTS}`);
  for (const line of lines) log(line);
  if (jsonPath) {
    writeFileSync(
      jsonPath,
      JSON.stringify(
        {
          requests_sent: sent,
          budget: MAX_CONTROLLER_REQUESTS,
          model,
          url,
          rows,
        },
        null,
        2,
      ) + "\n",
    );
    log(`wrote ${jsonPath}`);
  }
  return { requests_sent: sent, budget: MAX_CONTROLLER_REQUESTS, rows, lines };
}

// ── Vision probe ─────────────────────────────────────────────────────────────

export const MAX_AGENT_ZERO_REQUESTS = 2;
export const MAX_NEURALDEEP_REQUESTS = 3;
export const MAX_SYSTEMONE_REQUESTS = 3;
export const PROBE_FAILURE_GRACE_MS = 1500;

const FIXTURE_TRACE = "fixtures/vision-goal.jsonl";

const AGENT_ZERO_CHAT = {
  label: "agent-zero",
  ...VISION_CHAT_PRESETS["agent-zero"],
};
const NEURALDEEP_CHAT = {
  label: "NeuralDeep",
  ...VISION_CHAT_PRESETS.neuraldeep,
};

/** Read the synthetic vision trace and return its meta, frames and the goal. */
export function loadVisionFrames({ baseDir = CONTROLLER_DIR } = {}) {
  const trace = readTrace(`${baseDir}/${FIXTURE_TRACE}`);
  const meta = trace.events[0];
  const frames = trace.events.filter((e) => e.type === "frame");
  return { meta, frames, trace };
}

function visionRowLine(leg, model, frame, decision, rawError) {
  const signals = decision.signals ?? {};
  const parts = [
    `${leg} (${model}) frame ${frame.seq}:`,
    `outcome=${decision.outcome}`,
    `action=${decision.action}`,
    `target=${decision.target ?? "-"}`,
    `actionProb=${fmt(signals.actionProb)}`,
    `targetProb=${fmt(signals.targetProb)}`,
    `goalReached=${fmt(signals.goalReached)}`,
    `nextActionSafe=${fmt(signals.nextActionSafe)}`,
    `latencyMs=${Number.isFinite(decision.latencyMs) ? decision.latencyMs : "n/a"}`,
    decision.provider ? `provider=${decision.provider}` : null,
  ].filter(Boolean);
  if (decision.reason) parts.push(`reason=${decision.reason}`);
  if (rawError) parts.push(`error=${rawError}`);
  return parts.join(" ");
}

async function runVisionChatLeg({
  label,
  preset,
  maxRequests,
  frames,
  goal,
  model,
  callChat,
  env,
  zshenvText,
  fetchImpl,
  baseDir,
  log,
}) {
  const transport = createVisionChatTransport({
    callChat: callChat ?? chatCompletion,
    baseUrl: preset.baseUrl,
    model,
    apiKeyEnvs: preset.keyEnvs,
    maxTokens: preset.maxTokens,
    env,
    zshenvText,
    fetchImpl,
    baseDir,
  });
  if (!transport.keySource) {
    log(`skipped: no ${label} key`);
    return {
      leg: label,
      skipped: true,
      reason: "no key",
      requests_sent: 0,
      budget: maxRequests,
      rows: [],
    };
  }
  const controller = createJevController({
    transport,
    model,
    includeRaw: true,
  });
  const rows = [];
  for (const frame of frames) {
    if (transport.getRequestCount() >= maxRequests) break;
    const decision = await controller({
      goal,
      state: frame.state,
      frameSeq: frame.seq,
      image: frame.image,
    });
    const rawError =
      decision.raw && typeof decision.raw.error === "string"
        ? decision.raw.error
        : null;
    rows.push({
      frameSeq: frame.seq,
      outcome: decision.outcome,
      action: decision.action,
      target: decision.target ?? null,
      actionProb: decision.signals?.actionProb ?? null,
      targetProb: decision.signals?.targetProb ?? null,
      goalReached: decision.signals?.goalReached ?? null,
      nextActionSafe: decision.signals?.nextActionSafe ?? null,
      latencyMs: decision.latencyMs ?? null,
      reason: decision.reason ?? null,
      error: rawError,
    });
    log(visionRowLine(label, model, frame, decision, rawError));
  }
  const sent = transport.getRequestCount();
  log(
    `${label} ${model}: requests sent ${sent}/${maxRequests}, key from ${transport.keySource} (${transport.keyFrom})`,
  );
  return {
    leg: label,
    skipped: false,
    model,
    endpoint: transport.endpoint,
    key_source: transport.keySource,
    requests_sent: sent,
    budget: maxRequests,
    rows,
  };
}

async function endpointReachable(url, fetchImpl) {
  if (typeof fetchImpl !== "function") return false;
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      signal: AbortSignal.timeout(PROBE_FAILURE_GRACE_MS),
    });
    try {
      response?.body?.cancel?.();
    } catch {
      // Body cancellation is best-effort on a probe reachability check.
    }
    return Boolean(response);
  } catch {
    return false;
  }
}

async function runSystemOneLeg({
  url,
  model,
  maxRequests,
  frames,
  goal,
  fetchImpl,
  baseDir,
  log,
}) {
  if (!(await endpointReachable(url, fetchImpl))) {
    log("skipped: systemone endpoint unreachable");
    return {
      leg: "systemone",
      skipped: true,
      reason: "unreachable",
      endpoint: url,
      model,
      requests_sent: 0,
      budget: maxRequests,
      rows: [],
    };
  }
  const transport = createSystemOneVisionTransport({
    callGateway: systemOneDecide,
    url,
    model,
    fetchImpl,
    baseDir,
  });
  const controller = createJevController({
    transport,
    model,
    includeRaw: true,
  });
  const rows = [];
  for (const frame of frames) {
    if (transport.getRequestCount() >= maxRequests) break;
    const decision = await controller({
      goal,
      state: frame.state,
      frameSeq: frame.seq,
      image: frame.image,
    });
    const rawError =
      decision.raw && typeof decision.raw.error === "string"
        ? decision.raw.error
        : null;
    rows.push({
      frameSeq: frame.seq,
      outcome: decision.outcome,
      action: decision.action,
      target: decision.target ?? null,
      actionProb: decision.signals?.actionProb ?? null,
      targetProb: decision.signals?.targetProb ?? null,
      goalReached: decision.signals?.goalReached ?? null,
      nextActionSafe: decision.signals?.nextActionSafe ?? null,
      latencyMs: decision.latencyMs ?? null,
      reason: decision.reason ?? null,
      error: rawError,
    });
    log(visionRowLine("systemone", model, frame, decision, rawError));
  }
  const sent = transport.getRequestCount();
  log(`systemone ${model}: requests sent ${sent}/${maxRequests} to ${url}`);
  return {
    leg: "systemone",
    skipped: false,
    model,
    endpoint: url,
    requests_sent: sent,
    budget: maxRequests,
    rows,
  };
}

/**
 * Run the three vision probe legs. Each leg carries its own request count and
 * budget. Injected fetchImpl/callChat keep tests off the network.
 */
export async function runVisionProbe({
  fetchImpl = fetch,
  callChat,
  env = process.env,
  zshenvText,
  log = console.log,
  jsonPath = null,
  baseDir = CONTROLLER_DIR,
  systemOne = {
    url: SYSTEMONE_DEFAULT_URL,
    model: SYSTEMONE_DEFAULT_MODEL,
  },
  agentZeroModel = AGENT_ZERO_CHAT.model,
  hosted = true,
} = {}) {
  const { meta, frames } = loadVisionFrames({ baseDir });
  const goal = meta.goal ?? "";
  const results = {};

  results.agentZero = await runVisionChatLeg({
    label: AGENT_ZERO_CHAT.label,
    preset: AGENT_ZERO_CHAT,
    maxRequests: MAX_AGENT_ZERO_REQUESTS,
    frames: frames.slice(0, MAX_AGENT_ZERO_REQUESTS),
    goal,
    model: agentZeroModel,
    callChat,
    env,
    zshenvText,
    fetchImpl,
    baseDir,
    log,
  });

  if (hosted) {
    results.neuraldeep = await runVisionChatLeg({
      label: NEURALDEEP_CHAT.label,
      preset: NEURALDEEP_CHAT,
      maxRequests: MAX_NEURALDEEP_REQUESTS,
      frames: frames.slice(0, MAX_NEURALDEEP_REQUESTS),
      goal,
      model: NEURALDEEP_CHAT.model,
      callChat,
      env,
      zshenvText,
      fetchImpl,
      baseDir,
      log,
    });
  }

  results.systemone = await runSystemOneLeg({
    url: systemOne?.url ?? SYSTEMONE_DEFAULT_URL,
    model: systemOne?.model ?? SYSTEMONE_DEFAULT_MODEL,
    maxRequests: MAX_SYSTEMONE_REQUESTS,
    frames: frames.slice(0, MAX_SYSTEMONE_REQUESTS),
    goal,
    fetchImpl,
    baseDir,
    log,
  });

  const summary = {
    traceId: meta.traceId,
    frames: frames.length,
    legs: results,
  };
  if (jsonPath) {
    writeFileSync(jsonPath, `${JSON.stringify(summary, null, 2)}\n`);
    log(`wrote ${jsonPath}`);
  }
  return summary;
}

// ── Live smoke probe (text + image asset, budget <= 4 calls) ───────────────

export const MAX_LIVE_PROBE_CALLS = 4;
export const LIVE_PROBE_SCENARIO_ID = "ru-2-dark-mode-switch";
export const LIVE_PROBE_IMAGE = join(
  "perception",
  "fixtures",
  "settings-640x400.png",
);

function budgetedFetch(fetchImpl, maxCalls) {
  const state = { calls: 0, maxCalls };
  const wrapped = (url, init) => {
    if (state.calls >= maxCalls) {
      const err = new Error(
        `probe: gateway call budget of ${maxCalls} exhausted`,
      );
      err.code = "budget_exhausted";
      err.retryable = false;
      throw err;
    }
    state.calls += 1;
    return fetchImpl(url, init);
  };
  wrapped.used = () => state.calls;
  wrapped.max = maxCalls;
  return wrapped;
}

function summarizeDecisionResult(result) {
  const answers = result.answers ?? {};
  return {
    provider: result.provider ?? null,
    model: result.model ?? null,
    latencyMs: result.latencyMs ?? null,
    usage: result.usage ?? null,
    attempts: result.attempts ?? [],
    answers,
    action: answers.action?.choice ?? null,
    target: answers.target?.choice ?? null,
    goal_reached: round3(answers.goal_reached?.noul),
    next_action_safe: round3(answers.next_action_safe?.noul),
  };
}

/**
 * Small live smoke: one text decision and one image-asset decision with a
 * 640x400 fixture screen, through the routed provider chain. A fetch wrapper
 * enforces the shared 4-call ceiling across both legs; a failing gateway is
 * recorded and falls over, never retried beyond the budget. Keys never print.
 */
export async function runLiveProbe({
  fetchImpl = fetch,
  env = process.env,
  zshenvText,
  log = console.log,
  jsonPath = null,
  imagePath = null,
  provider = null,
  timeoutMs = null,
  baseDir = CONTROLLER_DIR,
  config: injectedConfig = null,
} = {}) {
  const config = injectedConfig ?? loadConfig({ env }).config;
  const wrapped = budgetedFetch(fetchImpl, MAX_LIVE_PROBE_CALLS);
  const pin = provider ?? config.provider ?? null;
  const callTimeoutMs =
    Number(timeoutMs) || Number(config.timeouts?.shadowMs) || SHADOW_TIMEOUT_MS;
  const scenario = SCENARIOS.find((s) => s.id === LIVE_PROBE_SCENARIO_ID);
  const state = scenarioState(scenario);

  const options = {
    providers: config.providers,
    provider: pin ?? undefined,
    timeoutMs: callTimeoutMs,
    env,
    zshenvText,
    fetchImpl: wrapped,
    baseDir,
  };

  const legs = {};
  const lines = [];
  lines.push(
    `live probe: budget ${MAX_LIVE_PROBE_CALLS} calls, providers ${config.providers.map((p) => p.id).join(" -> ")}${pin ? `, pinned ${pin}` : ""}, timeout ${callTimeoutMs} ms`,
  );

  try {
    const gatewayState = buildGatewayState(scenario.goal, state);
    const questions = controllerBuildQuestions(gatewayState);
    const result = await decide({ state: gatewayState, questions }, options);
    legs.text = { ok: true, ...summarizeDecisionResult(result) };
    lines.push(
      `text: provider=${legs.text.provider} model=${legs.text.model} latencyMs=${legs.text.latencyMs} action=${legs.text.action} target=${legs.text.target} goal_reached=${legs.text.goal_reached} next_action_safe=${legs.text.next_action_safe} attempts=${legs.text.attempts.length}`,
    );
  } catch (err) {
    legs.text = {
      ok: false,
      error: String(err?.message ?? err),
      attempts: err?.attempts ?? [],
    };
    lines.push(`text: failed ${legs.text.error}`);
  }

  const imageFile =
    imagePath === null
      ? join(CONTROLLER_DIR, LIVE_PROBE_IMAGE)
      : resolve(baseDir, imagePath);
  try {
    const ref = imageRefFromPath(imageFile, { baseDir });
    const built = assetFromImage(ref, {
      name: "screen",
      baseDir,
      minShortSide: config.assets?.minShortSide,
      maxBytes: config.assets?.maxBytes,
    });
    const gatewayState = buildGatewayState(scenario.goal, state, {
      imageAsset: "screen",
    });
    const questions = controllerBuildQuestions(gatewayState);
    const result = await decide(
      { state: gatewayState, questions, assets: built.assets },
      options,
    );
    legs.image = {
      ok: true,
      asset: built.meta,
      ...summarizeDecisionResult(result),
    };
    lines.push(
      `image: provider=${legs.image.provider} model=${legs.image.model} latencyMs=${legs.image.latencyMs} asset=${legs.image.asset.name} ${legs.image.asset.width}x${legs.image.asset.height} ${legs.image.asset.bytes}B action=${legs.image.action} target=${legs.image.target} goal_reached=${legs.image.goal_reached} next_action_safe=${legs.image.next_action_safe} attempts=${legs.image.attempts.length}`,
    );
  } catch (err) {
    legs.image = {
      ok: false,
      error: String(err?.message ?? err),
      attempts: err?.attempts ?? [],
    };
    lines.push(`image: failed ${legs.image.error}`);
  }

  const summary = {
    budget: MAX_LIVE_PROBE_CALLS,
    calls_used: wrapped.used(),
    providers: config.providers.map((p) => p.id),
    pinned: pin,
    timeoutMs: callTimeoutMs,
    legs,
  };
  lines.push(`calls used: ${summary.calls_used}/${MAX_LIVE_PROBE_CALLS}`);
  for (const line of lines) log(line);
  if (jsonPath) {
    writeFileSync(jsonPath, `${JSON.stringify(summary, null, 2)}\n`);
    log(`wrote ${jsonPath}`);
  }
  return summary;
}

// ── Command helpers ─────────────────────────────────────────────────────────

function takeValue(argv, i, flag) {
  if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`);
  return argv[i + 1];
}

function parseDecideArgs(argv) {
  const options = {
    state: null,
    goal: null,
    image: null,
    provider: null,
    live: false,
    json: false,
    model: null,
    timeoutMs: null,
    assetName: "screen",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--state") {
      options.state = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--goal") {
      options.goal = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--image") {
      options.image = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--provider") {
      options.provider = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--live") {
      options.live = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--model") {
      options.model = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--timeout-ms") {
      options.timeoutMs = Number(takeValue(argv, i, arg));
      i++;
    } else if (arg === "--asset-name") {
      options.assetName = takeValue(argv, i, arg);
      i++;
    } else {
      throw new Error(`decide: unknown argument ${arg}`);
    }
  }
  if (!options.state) {
    throw new Error("decide: --state <json|@file> is required");
  }
  return options;
}

function readStateArg(value) {
  if (value.startsWith("@")) {
    return JSON.parse(readFileSync(resolve(value.slice(1)), "utf8"));
  }
  try {
    return JSON.parse(value);
  } catch (err) {
    throw new Error(`decide: --state is not valid JSON: ${err.message}`);
  }
}

/**
 * decide subcommand: dry-run preview or one routed live decision over at most
 * two gateway calls. `--image` attaches the file as an asset entry named by
 * --asset-name (default screen), and the question text names that asset.
 */
export async function runDecide(
  argv,
  {
    env = process.env,
    log = console.log,
    fetchImpl,
    baseDir = process.cwd(),
  } = {},
) {
  const options = parseDecideArgs(argv);
  const config = loadConfig({ env }).config;
  const rawState = readStateArg(options.state);
  if (!rawState || typeof rawState !== "object" || Array.isArray(rawState)) {
    throw new Error("decide: --state must be a JSON object");
  }
  const providerPin = options.provider ?? config.provider ?? null;
  if (providerPin) {
    if (!config.providers.some((p) => p.id === providerPin)) {
      throw new Error(
        `decide: provider ${JSON.stringify(providerPin)} is not one of ${config.providers.map((p) => p.id).join(", ")}`,
      );
    }
  }

  let gatewayState;
  if (rawState.screen_state && typeof rawState.screen_state === "object") {
    gatewayState = { ...rawState };
    if (options.goal !== null && !gatewayState.goal_text) {
      gatewayState.goal_text = options.goal;
    }
    if (options.image) gatewayState.image_asset = options.assetName;
  } else {
    gatewayState = buildGatewayState(
      options.goal ?? "",
      rawState,
      options.image ? { imageAsset: options.assetName } : {},
    );
  }
  const questions = controllerBuildQuestions(gatewayState);

  let built = null;
  if (options.image) {
    const imageFile = resolve(baseDir, options.image);
    const ref = imageRefFromPath(imageFile, { baseDir });
    built = assetFromImage(ref, {
      name: options.assetName,
      baseDir,
      minShortSide: config.assets.minShortSide,
      maxBytes: config.assets.maxBytes,
    });
  }
  const model = options.model ?? undefined;
  const assets = built?.assets;

  if (!options.live) {
    const preview = {
      dryRun: true,
      providers: providerPin
        ? [providerPin]
        : config.providers.map((p) => p.id),
      provider: providerPin,
      timeoutMs: Number(options.timeoutMs) || config.timeouts.interactiveMs,
      open_app_name: deriveAppName(gatewayState.goal_text ?? ""),
      request_bytes: Buffer.byteLength(
        JSON.stringify(
          buildRequest({ state: gatewayState, questions, model, assets }),
        ),
        "utf8",
      ),
      model: model ?? null,
      state: gatewayState,
      questions,
    };
    if (built) {
      preview.asset = {
        ...built.meta,
        data_base64_bytes: built.assets[options.assetName].data_base64.length,
      };
    }
    log(JSON.stringify(preview, null, 2));
    return { dryRun: true, preview };
  }

  const wrapped = budgetedFetch(fetchImpl ?? fetch, 2);
  const explicitTimeoutMs = Number(options.timeoutMs) || undefined;
  try {
    const result = await decide(
      {
        state: gatewayState,
        questions,
        model,
        assets,
        provider: providerPin ?? undefined,
      },
      {
        providers: config.providers,
        provider: providerPin ?? undefined,
        timeoutMs: explicitTimeoutMs,
        defaultTimeoutMs: config.timeouts.interactiveMs,
        env,
        fetchImpl: wrapped,
        baseDir,
      },
    );
    const summary = {
      dryRun: false,
      provider: result.provider ?? null,
      model: result.model ?? null,
      latencyMs: result.latencyMs ?? null,
      usage: result.usage ?? null,
      attempts: result.attempts ?? [],
      answers: result.answers,
      calls_used: wrapped.used(),
    };
    if (built) {
      summary.asset = {
        ...built.meta,
        data_base64_bytes: built.assets[options.assetName].data_base64.length,
      };
    }
    log(JSON.stringify(summary, null, 2));
    return { dryRun: false, result: summary };
  } catch (err) {
    const failure = {
      error: String(err?.message ?? err),
      attempts: err?.attempts ?? [],
      calls_used: wrapped.used(),
    };
    log(JSON.stringify(failure, null, 2));
    const wrappedError = new Error(failure.error);
    wrappedError.attempts = failure.attempts;
    throw wrappedError;
  }
}

function parsePidArg(value, context) {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 1) {
    throw new Error(`${context}: --pid must be an integer > 1`);
  }
  return number;
}

function parsePerceiveArgs(argv) {
  const options = {
    image: null,
    images: [],
    batch: [],
    app: "",
    pid: null,
    windowTitle: "",
    ax: null,
    fast: false,
    languages: null,
    live: false,
    enable: false,
    persistent: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--image") {
      options.images.push(takeValue(argv, i, arg));
      i++;
    } else if (arg === "--batch") {
      const list = takeValue(argv, i, arg)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (!list.length) throw new Error("perception: --batch list is empty");
      options.batch.push(...list);
      i++;
    } else if (arg === "--live") {
      options.live = true;
    } else if (arg === "--enable") {
      options.enable = true;
    } else if (arg === "--persistent") {
      options.persistent = true;
    } else if (arg === "--app") {
      options.app = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--pid") {
      options.pid = parsePidArg(takeValue(argv, i, arg), "perceive");
      i++;
    } else if (arg === "--title") {
      options.windowTitle = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--ax") {
      options.ax = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--fast") {
      options.fast = true;
    } else if (arg === "--languages") {
      options.languages = takeValue(argv, i, arg)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      i++;
    } else if (arg === "--json") {
      // JSON is the only output format; accepted for symmetry.
    } else {
      throw new Error(`perception: unknown argument ${arg}`);
    }
  }
  if (!options.images.length && !options.batch.length && !options.live) {
    throw new Error(
      "usage: cli.mjs perceive --image <png> [--image <png> ...] | --batch <png,png,...> [--persistent] [--app X] [--pid N] [--title Y] [--ax fixture.json] [--fast]",
    );
  }
  options.image = options.images[0] ?? options.batch[0] ?? null;
  return options;
}

function liveDisabled(config, enable) {
  if (config.live.enabled === true || enable === true) return null;
  return { ok: false, refused: true, reason: "live_disabled" };
}

function persistentEnabled(options, config) {
  return options.persistent === true || config.ocr.persistent === true;
}

function formatPerceiveBatchPayload(results, totalMs) {
  return {
    images: results.length,
    totalMs,
    results: results.map((item) =>
      item.ok
        ? {
            path: item.path,
            ok: true,
            width: item.width,
            height: item.height,
            ocrMs: item.ms,
            buildMs: item.buildMs,
            totalMs: Number((item.ms + item.buildMs).toFixed(3)),
            ocrLines: item.lines.length,
            elements: item.state.elements.length,
            state: item.state,
          }
        : { path: item.path, ok: false, error: item.error },
    ),
  };
}

function makePersistentRunner(deps) {
  if (typeof deps.createRunner === "function") return deps.createRunner({});
  return createPersistentOcrRunner({});
}

/** perceive subcommand: OCR helper (or injected runner) plus buildState.
 *  `--live` composes the live capture/AX adapters behind the explicit live
 *  opt-in and both permission preflights. */
export function runPerceive(
  argv,
  {
    env = process.env,
    log = console.log,
    runOcr,
    baseDir = process.cwd(),
    run = null,
    capture = null,
    ax = null,
    createRunner = null,
  } = {},
) {
  const options = parsePerceiveArgs(argv);
  const config = loadConfig({ env, configPath: undefined }).config;
  const fast = options.fast || config.ocr.mode === "fast";
  const languages = options.languages?.length
    ? options.languages
    : config.ocr.languages?.length
      ? config.ocr.languages
      : DEFAULT_LANGUAGES;
  const persistent = persistentEnabled(options, config);
  const deps = { createRunner };
  if (options.live) {
    const disabled = liveDisabled(config, options.enable);
    if (disabled) {
      log(JSON.stringify(disabled, null, 2));
      return disabled;
    }
    const captureAdapter =
      capture ??
      createCaptureAdapter({
        run,
        maxEdge: config.live.captureMaxEdge,
        jpegQuality: config.live.jpegQuality,
      });
    const axAdapter =
      ax ??
      createAxAdapter({
        run,
        maxDepth: config.live.axMaxDepth,
        maxNodes: config.live.axMaxNodes,
      });
    const captureStatus = captureAdapter.status();
    if (!captureStatus.screenRecording) {
      const refusal = {
        ok: false,
        refused: true,
        reason: "screen_recording_not_granted",
        status: captureStatus,
      };
      log(JSON.stringify(refusal, null, 2));
      return refusal;
    }
    const axStatus = axAdapter.status();
    if (!axStatus.accessibilityTrusted) {
      const refusal = {
        ok: false,
        refused: true,
        reason: "accessibility_not_granted",
        status: axStatus,
      };
      log(JSON.stringify(refusal, null, 2));
      return refusal;
    }
    if (persistent) {
      const runner = makePersistentRunner(deps);
      return Promise.resolve(
        perceiveLive({
          capture: captureAdapter,
          ax: axAdapter,
          ocr: runOcr,
          ocrRunner: runner,
          app: options.app,
          pid: options.pid,
          windowTitle: options.windowTitle,
          ocrFallbackBelow: config.live.ocrFallbackBelow,
          caps: config.caps,
          languages,
          fast,
        }),
      )
        .then((result) => {
          log(JSON.stringify(result, null, 2));
          return result;
        })
        .finally(() => runner.close());
    }
    const result = perceiveLive({
      capture: captureAdapter,
      ax: axAdapter,
      ocr: runOcr,
      app: options.app,
      pid: options.pid,
      windowTitle: options.windowTitle,
      ocrFallbackBelow: config.live.ocrFallbackBelow,
      caps: config.caps,
      languages,
      fast,
    });
    log(JSON.stringify(result, null, 2));
    return result;
  }
  const axFixture = options.ax ? loadAxFixture(options.ax) : null;
  const paths = [...options.images, ...options.batch];
  const batchMode = options.batch.length > 0 || options.images.length > 1;
  if (batchMode) {
    if (persistent) {
      const runner = makePersistentRunner(deps);
      const started = performance.now();
      return perceiveBatchPersistent(runner, paths, {
        app: options.app,
        windowTitle: options.windowTitle,
        ax: axFixture,
        fast,
        languages,
        caps: config.caps,
      })
        .then(({ results }) => {
          const totalMs = Number((performance.now() - started).toFixed(3));
          const payload = formatPerceiveBatchPayload(results, totalMs);
          log(JSON.stringify(payload, null, 2));
          return payload;
        })
        .finally(() => runner.close());
    }
    const started = performance.now();
    const { results } = perceiveBatch(paths, {
      app: options.app,
      windowTitle: options.windowTitle,
      ax: axFixture,
      fast,
      languages,
      caps: config.caps,
    });
    const totalMs = Number((performance.now() - started).toFixed(3));
    const payload = formatPerceiveBatchPayload(results, totalMs);
    log(JSON.stringify(payload, null, 2));
    return payload;
  }
  const result = perceive({
    image: options.image,
    app: options.app,
    windowTitle: options.windowTitle,
    ax: axFixture,
    fast,
    languages,
    caps: config.caps,
    runOcr,
  });
  log(JSON.stringify(result, null, 2));
  return result;
}

function parseLiveArgs(argv) {
  const [sub, ...rest] = argv;
  const options = {
    sub: sub ?? null,
    input: null,
    out: null,
    maxEdge: null,
    jpegQuality: null,
    action: null,
    app: null,
    pid: null,
    enable: false,
    json: false,
  };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--input") {
      options.input = takeValue(rest, i, arg);
      i++;
    } else if (arg === "--out") {
      options.out = takeValue(rest, i, arg);
      i++;
    } else if (arg === "--max-edge") {
      options.maxEdge = Number(takeValue(rest, i, arg));
      i++;
    } else if (arg === "--jpeg-quality") {
      options.jpegQuality = Number(takeValue(rest, i, arg));
      i++;
    } else if (arg === "--action") {
      options.action = takeValue(rest, i, arg);
      i++;
    } else if (arg === "--app") {
      options.app = takeValue(rest, i, arg);
      i++;
    } else if (arg === "--pid") {
      options.pid = parsePidArg(takeValue(rest, i, arg), "live");
      i++;
    } else if (arg === "--enable") {
      options.enable = true;
    } else if (arg === "--json") {
      options.json = true;
    } else {
      throw new Error(`live: unknown argument ${arg}`);
    }
  }
  if (
    options.maxEdge !== null &&
    (!Number.isInteger(options.maxEdge) || options.maxEdge < 320)
  ) {
    throw new Error("live: --max-edge must be an integer >= 320");
  }
  if (
    options.jpegQuality !== null &&
    (!Number.isInteger(options.jpegQuality) ||
      options.jpegQuality < 1 ||
      options.jpegQuality > 100)
  ) {
    throw new Error("live: --jpeg-quality must be an integer 1..100");
  }
  return options;
}

/** live subcommand family: `status` and `transform` are safe preflight/file
 *  operations; `capture`, `ax` and `send` refuse live_disabled unless the
 *  config or --enable opts in AND the helper permission booleans are true. */
export function runLive(
  argv,
  {
    env = process.env,
    log = console.log,
    run = null,
    capture = null,
    ax = null,
    input = null,
  } = {},
) {
  const options = parseLiveArgs(argv);
  if (!options.sub) {
    throw new Error(
      "live: usage is `live status|transform|capture|ax|send ...`",
    );
  }
  const config = loadConfig({ env }).config;
  const captureAdapter =
    capture ??
    createCaptureAdapter({
      run,
      maxEdge: config.live.captureMaxEdge,
      jpegQuality: config.live.jpegQuality,
    });
  const axAdapter =
    ax ??
    createAxAdapter({
      run,
      maxDepth: config.live.axMaxDepth,
      maxNodes: config.live.axMaxNodes,
    });
  const inputAdapter = input ?? createInputAdapter({ run });
  if (options.sub === "status") {
    const summary = {
      enabled: config.live.enabled === true,
      config: { ...config.live },
      capture: captureAdapter.status(),
      ax: axAdapter.status(),
      input: inputAdapter.status(),
    };
    log(JSON.stringify(summary, null, 2));
    return summary;
  }
  if (options.sub === "transform") {
    if (!options.input || !options.out) {
      throw new Error("live transform: --input and --out are required");
    }
    const result = captureAdapter.transformFile(options.input, options.out, {
      maxEdge: options.maxEdge ?? undefined,
      jpegQuality: options.jpegQuality ?? undefined,
    });
    log(JSON.stringify(result, null, 2));
    return result;
  }
  if (
    options.sub === "capture" ||
    options.sub === "ax" ||
    options.sub === "send"
  ) {
    const disabled = liveDisabled(config, options.enable);
    if (disabled) {
      log(JSON.stringify(disabled, null, 2));
      return disabled;
    }
    if (options.sub === "capture") {
      const status = captureAdapter.status();
      if (!status.screenRecording) {
        const refusal = {
          ok: false,
          refused: true,
          reason: "screen_recording_not_granted",
          status,
        };
        log(JSON.stringify(refusal, null, 2));
        return refusal;
      }
      const result = captureAdapter.capture({
        outPath: options.out ?? undefined,
        maxEdge: options.maxEdge ?? undefined,
        jpegQuality: options.jpegQuality ?? undefined,
      });
      log(JSON.stringify(result, null, 2));
      return result;
    }
    if (options.sub === "ax") {
      const status = axAdapter.status();
      if (!status.accessibilityTrusted) {
        const refusal = {
          ok: false,
          refused: true,
          reason: "accessibility_not_granted",
          status,
        };
        log(JSON.stringify(refusal, null, 2));
        return refusal;
      }
      const result = axAdapter.dump({
        app: options.app ?? undefined,
        pid: options.pid ?? undefined,
      });
      log(JSON.stringify(result, null, 2));
      return result;
    }
    if (!options.action) {
      throw new Error("live send: --action <json|@file> is required");
    }
    const rawText = options.action.startsWith("@")
      ? readFileSync(options.action.slice(1), "utf8")
      : options.action;
    const rawAction = JSON.parse(rawText);
    const status = inputAdapter.status();
    if (!(status.accessibilityTrusted && status.postEventAccess)) {
      const refusal = {
        ok: false,
        refused: true,
        reason: "accessibility_not_granted",
        status,
      };
      log(JSON.stringify(refusal, null, 2));
      return refusal;
    }
    const sender = createLiveSender({
      run,
      enabled: true,
      safety: compileSafety(config.safety),
    });
    const intent = {
      kind:
        typeof rawAction.kind === "string" ? rawAction.kind : rawAction.action,
      params:
        rawAction.params && typeof rawAction.params === "object"
          ? rawAction.params
          : rawAction,
      target: rawAction.target ?? null,
      text: rawAction.text ?? null,
      dangerous: rawAction.dangerous === true,
    };
    const result = sender(intent);
    log(JSON.stringify(result, null, 2));
    return result;
  }
  throw new Error(`live: unknown subcommand ${options.sub}`);
}

/** config check subcommand: validate the effective config and print warnings. */
export function runConfigCheck(
  argv,
  { env = process.env, log = console.log, configPath } = {},
) {
  let pathOverride = configPath;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--config") {
      pathOverride = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--json") {
      // JSON is the only output format; accepted for symmetry.
    } else {
      throw new Error(`config check: unknown argument ${arg}`);
    }
  }
  const loaded = loadConfig({ env, configPath: pathOverride });
  const summary = {
    path: loaded.path,
    exists: loaded.exists,
    warnings: loaded.warnings,
    config: loaded.config,
  };
  log(JSON.stringify(summary, null, 2));
  return summary;
}

/** replay subcommand: fixture transport through the JEV controller, or the
 *  stub controller for a trace with no recorded answers. */
export function runReplay(argv, { env = process.env, log = console.log } = {}) {
  let tracePath = null;
  let fullJson = false;
  for (const arg of argv) {
    if (arg === "--json") fullJson = true;
    else if (arg.startsWith("--"))
      throw new Error(`replay: unknown flag ${arg}`);
    else if (tracePath) throw new Error("replay: one trace path only");
    else tracePath = arg;
  }
  if (!tracePath)
    throw new Error("usage: cli.mjs replay <trace.jsonl> [--json]");
  const config = loadConfig({ env }).config;
  const trace = readTrace(tracePath);
  const frames = trace.events.filter((e) => e.type === "frame");
  const hasAnswers = frames.some((f) => f.jev && typeof f.jev === "object");
  const safety = compileSafety(config.safety);
  let controller = stubController;
  if (hasAnswers) {
    controller = createJevController({
      transport: createFixtureTransport(trace),
      thresholds: config.thresholds,
      safety,
    });
  }
  // replayTrace builds the real executor with a dry-run sender, the compiled
  // safety floor and the trace's virtual clock.
  const result = replayTrace(trace, {
    controller,
    safety,
    defaultStageMs: config.harness.stageDefaults,
    executorOptions: {
      confirmationTtlMs: config.executor.confirmationTtlMs,
      auditTypedText: config.executor.auditTypedText,
    },
  });
  if (fullJson) {
    log(JSON.stringify(result, null, 2));
  } else {
    log(
      JSON.stringify(
        {
          traceId: result.traceId,
          controller: result.controller,
          goal: result.goal,
          framesExecuted: result.framesExecuted,
          steps: result.steps,
          stopFrameSeq: result.stopFrameSeq,
          outcome: result.outcome,
          executor: result.executor,
          score: result.score,
        },
        null,
        2,
      ),
    );
  }
  return result;
}

// ── Loop run subcommand ─────────────────────────────────────────────────────

function parseRunArgs(argv) {
  const options = {
    goal: null,
    game: null,
    gamesDir: null,
    durationMs: null,
    stepIntervalMs: null,
    minActionProb: null,
    sound: null,
    keep: false,
    autopilot: false,
    trace: null,
    runsDir: null,
    app: "",
    pid: null,
    live: false,
    enable: false,
    persistent: false,
    json: false,
    maxSteps: null,
    text: null,
    waitConfirm: false,
    stateDir: null,
    standalone: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--goal") {
      options.goal = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--game") {
      options.game = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--games-dir" || arg === "--dir") {
      options.gamesDir = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--duration-ms") {
      const value = Number(takeValue(argv, i, arg));
      i++;
      if (!Number.isInteger(value) || value < 1) {
        throw new Error("run: --duration-ms must be an integer >= 1");
      }
      options.durationMs = value;
    } else if (arg === "--step-interval-ms") {
      const value = Number(takeValue(argv, i, arg));
      i++;
      if (!Number.isInteger(value) || value < 0) {
        throw new Error("run: --step-interval-ms must be an integer >= 0");
      }
      options.stepIntervalMs = value;
    } else if (arg === "--min-action-prob") {
      const value = Number(takeValue(argv, i, arg));
      i++;
      if (!Number.isFinite(value) || value < 0 || value > 1) {
        throw new Error("run: --min-action-prob must be between 0 and 1");
      }
      options.minActionProb = value;
    } else if (arg === "--sound") {
      options.sound = true;
    } else if (arg === "--no-sound") {
      options.sound = false;
    } else if (arg === "--keep") {
      options.keep = true;
    } else if (arg === "--autopilot") {
      options.autopilot = true;
    } else if (arg === "--trace") {
      options.trace = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--runs-dir") {
      options.runsDir = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--text") {
      options.text = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--app") {
      options.app = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--pid") {
      options.pid = parsePidArg(takeValue(argv, i, arg), "run");
      i++;
    } else if (arg === "--max-steps") {
      const value = Number(takeValue(argv, i, arg));
      i++;
      if (!Number.isInteger(value) || value < 1) {
        throw new Error("run: --max-steps must be an integer >= 1");
      }
      options.maxSteps = value;
    } else if (arg === "--live") {
      options.live = true;
    } else if (arg === "--enable") {
      options.enable = true;
    } else if (arg === "--persistent") {
      options.persistent = true;
    } else if (arg === "--wait-confirm") {
      options.waitConfirm = true;
    } else if (arg === "--standalone") {
      options.standalone = true;
    } else if (arg === "--state-dir") {
      options.stateDir = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--json") {
      options.json = true;
    } else {
      throw new Error(`run: unknown argument ${arg}`);
    }
  }
  if (options.game) {
    if (!options.live) options.live = true;
    if (!options.goal) options.goal = options.game;
  }
  if (!options.goal) {
    throw new Error("run: --goal <goal> or --game <name> is required");
  }
  if (options.stateDir && !options.waitConfirm) {
    throw new Error("run: --state-dir requires --wait-confirm");
  }
  if (options.live && options.trace) {
    throw new Error("run: --trace belongs to the offline path and not --live");
  }
  if (!options.live && !options.trace) {
    throw new Error(
      "run: --trace <trace.jsonl> is required unless --live is given",
    );
  }
  return options;
}

function runIdFor(name) {
  const base = String(name ?? "run")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+/, "");
  return base || "run";
}

/** Confirmation mailbox for a run that passes --wait-confirm; null otherwise.
 *  keepAlive holds the CLI process open until the answer file lands. */
function runConfirmChannel(options, config, env, extra) {
  if (!options.waitConfirm) return null;
  const dir = options.stateDir
    ? resolve(options.stateDir)
    : resolveConfirmStateDir(config, { env });
  if (!dir) {
    throw new Error(
      "run: --wait-confirm cannot resolve the confirmation state dir; pass --state-dir",
    );
  }
  return { ...(extra ?? {}), dir, keepAlive: true };
}

function liveRefusal(log, reason, status) {
  const refusal = { ok: false, refused: true, reason, status };
  log(JSON.stringify(refusal, null, 2));
  return refusal;
}

function formatRunTable(result, auditPath, { channelDir = null } = {}) {
  const lines = [];
  lines.push(
    `status: ${result.status}${result.reason ? ` (${result.reason})` : ""}`,
  );
  if (result.question) lines.push(`question: ${result.question}`);
  lines.push(`steps: ${result.summary.steps}`);
  lines.push(
    "  #  frame  outcome         action           target  executed  verified  refusal",
  );
  for (const step of result.steps) {
    const verified =
      step.verified === true ? "yes" : step.verified === false ? "no" : "-";
    lines.push(
      `  ${String(step.index).padStart(2)} ${String(step.frameSeq ?? "-").padStart(5)}  ${String(step.outcome ?? "-").padEnd(15)} ${String(step.action ?? "-").padEnd(16)} ${String(step.target ?? "-").padEnd(6)}  ${(step.executed ? "yes" : "no").padEnd(8)}  ${verified.padEnd(8)}  ${step.refusal ?? "-"}`,
    );
  }
  if (result.pending) {
    lines.push(
      `pending confirmation: ${result.pending.confirmId} (${result.pending.question})`,
    );
    if (channelDir) {
      lines.push(
        `  answer with: cli.mjs confirm ${result.pending.confirmId} --ok|--decline --state-dir ${channelDir}`,
      );
    } else {
      lines.push(
        "  the confirmation is answered in-process with confirm(confirmId, { ok: true | false }); a CLI invocation ends here and persists no pending state",
      );
    }
  }
  lines.push(`summary: ${JSON.stringify(result.summary)}`);
  lines.push(`audit: ${auditPath}`);
  return lines.join("\n");
}

async function runFixtureLoop(options, config, deps) {
  const { log } = deps;
  const trace = readTrace(options.trace);
  const meta = trace.events[0];
  const goal = options.goal;
  const frames = trace.events
    .filter((event) => event.type === "frame")
    .sort((a, b) => a.seq - b.seq);
  const clock =
    deps.clock ??
    (options.waitConfirm
      ? { now: () => Date.now() }
      : createVirtualClock(meta.startMs ?? 0));
  let index = 0;
  const perceive = () => {
    if (index >= frames.length) return null;
    const frame = frames[index++];
    if (
      typeof clock.set === "function" &&
      Number.isFinite(frame.tMs) &&
      frame.tMs >= clock.now()
    ) {
      clock.set(frame.tMs);
    }
    const out = { seq: frame.seq, tMs: frame.tMs };
    if (frame.screenshot !== undefined) out.screenshot = frame.screenshot;
    if (frame.image !== undefined) out.image = frame.image;
    return { state: frame.state, frame: out };
  };
  const safety = compileSafety(config.safety);
  const hasAnswers = frames.some(
    (frame) => frame.jev && typeof frame.jev === "object",
  );
  let decide;
  if (hasAnswers) {
    const controller = createJevController({
      transport: createFixtureTransport(trace),
      thresholds: config.thresholds,
      safety,
      typedText: options.text ?? null,
      textQuestion: config.textQuestion === true,
    });
    decide = ({ goal: goalText, state, frame, ownerNotes }) =>
      controller({
        goal: goalText,
        state,
        frameSeq: frame.seq,
        frame,
        ownerNotes,
      });
  } else {
    const history = [];
    decide = ({ goal: goalText, state, frame }) => {
      const decision = stubController({
        state,
        goal: goalText,
        frame,
        history,
      });
      history.push(decision);
      return decision;
    };
  }
  const executor = createExecutor({
    sender: (intent) => ({
      ok: true,
      dryRun: true,
      effect: "none",
      intentId: intent.id,
    }),
    safety,
    clock,
    goal,
    confirmationTtlMs: config.executor.confirmationTtlMs,
    auditTypedText: config.executor.auditTypedText,
  });
  const runsDir = options.runsDir
    ? resolve(options.runsDir)
    : mkdtempSync(join(tmpdir(), "jev-controller-run-"));
  const runId = runIdFor(deps.runId ?? meta.traceId ?? "run");
  const audit = createAuditLog({
    dir: runsDir,
    runId,
    auditTypedText: config.executor.auditTypedText,
    clock,
  });
  const channel = runConfirmChannel(
    options,
    config,
    deps.env,
    deps.confirmChannel,
  );
  const loop = createControllerLoop({
    goal,
    runId,
    perceive,
    decide,
    executor,
    audit,
    clock,
    auditTypedText: config.executor.auditTypedText,
    limits: {
      maxSteps: options.maxSteps ?? config.loop.maxSteps,
      maxConsecutiveRefusals: config.loop.maxConsecutiveRefusals,
    },
    confirmationChannel: channel,
  });
  const result = await loop.run();
  const output = {
    ...result,
    auditPath: audit.path,
    auditDir: runsDir,
    traceId: meta.traceId ?? null,
    live: false,
  };
  if (options.json) log(JSON.stringify(output, null, 2));
  else
    log(
      formatRunTable(result, audit.path, {
        channelDir: channel ? channel.dir : null,
      }),
    );
  return output;
}

async function runLiveLoop(options, config, deps) {
  const { env, log } = deps;
  const safety = compileSafety(config.safety);
  const goal = options.goal;
  const clock = deps.clock ?? null;
  const gameSession = options.gameSession ?? null;
  const isGameSession = Boolean(
    gameSession && Number.isInteger(gameSession.pid) && gameSession.pid > 1,
  );
  const autopilot = options.autopilot === true || isGameSession;
  const runsDir = options.runsDir
    ? resolve(options.runsDir)
    : (resolveAuditDir(config, { env }) ??
      mkdtempSync(join(tmpdir(), "jev-controller-live-")));
  const gameFrames = [];
  const recordGameFrame = (out) => {
    if (!isGameSession || !out?.frame) return out;
    const src = out.frame.screenshot?.path ?? out.frame.image?.path ?? null;
    const frameSeq = out.frame.seq;
    let saved = src;
    if (typeof src === "string" && src) {
      try {
        const framesDir = join(runsDir, "frames");
        mkdirSync(framesDir, { recursive: true });
        saved = join(
          framesDir,
          `frame-${String(frameSeq).padStart(4, "0")}.jpg`,
        );
        copyFileSync(src, saved);
      } catch {
        saved = src;
      }
      gameFrames.push({ seq: frameSeq, path: saved });
      if (gameFrames.length > 200) gameFrames.shift();
    }
    return out;
  };
  let boundaries;
  let persistentRunner = null;
  if (
    typeof deps.perceive === "function" &&
    typeof deps.decide === "function" &&
    typeof deps.sender === "function"
  ) {
    boundaries = {
      perceive: deps.perceive,
      decide: deps.decide,
      sender: deps.sender,
    };
  } else {
    const captureAdapter =
      deps.capture ??
      createCaptureAdapter({
        run: deps.run,
        maxEdge: isGameSession
          ? (config.games?.captureMaxEdge ?? 640)
          : config.live.captureMaxEdge,
        jpegQuality: config.live.jpegQuality,
      });
    const captureStatus = captureAdapter.status();
    if (!captureStatus?.screenRecording) {
      return liveRefusal(log, "screen_recording_not_granted", captureStatus);
    }
    const axAdapter =
      deps.ax ??
      createAxAdapter({
        run: deps.run,
        maxDepth: config.live.axMaxDepth,
        maxNodes: config.live.axMaxNodes,
      });
    const axStatus = axAdapter.status();
    if (!axStatus?.accessibilityTrusted) {
      return liveRefusal(log, "accessibility_not_granted", axStatus);
    }
    const inputAdapter = deps.input ?? createInputAdapter({ run: deps.run });
    const inputStatus = inputAdapter.status();
    if (!(inputStatus?.accessibilityTrusted && inputStatus?.postEventAccess)) {
      return liveRefusal(log, "accessibility_not_granted", inputStatus);
    }
    if (persistentEnabled(options, config)) {
      persistentRunner =
        typeof deps.createRunner === "function"
          ? deps.createRunner({})
          : createPersistentOcrRunner({});
    }
    let seq = 0;
    const perceiveOnce = () =>
      perceiveLive({
        capture: captureAdapter,
        ax: axAdapter,
        ocr: typeof deps.runOcr === "function" ? deps.runOcr : undefined,
        ocrRunner: persistentRunner ?? undefined,
        app: options.app ?? "",
        pid: options.pid ?? null,
        ocrFallbackBelow: config.live.ocrFallbackBelow,
        caps: config.caps,
        languages: config.ocr.languages,
        fast: config.ocr.mode === "fast",
        seq: seq++,
      });
    const perceive = isGameSession
      ? () => Promise.resolve(perceiveOnce()).then(recordGameFrame)
      : perceiveOnce;
    const gameThresholds = {
      ...GAME_THRESHOLDS,
      minActionProb:
        options.minActionProb ??
        gameSession?.minActionProb ??
        config.games?.minActionProb ??
        GAME_THRESHOLDS.minActionProb,
    };
    const controller = createJevController({
      transport: createLiveTransport({
        providers: config.providers,
        provider: config.provider,
        defaultTimeoutMs: config.timeouts.interactiveMs,
        env,
        fetchImpl: deps.fetchImpl ?? undefined,
        baseDir: deps.baseDir,
      }),
      thresholds: autopilot ? gameThresholds : config.thresholds,
      safety,
      typedText: options.text ?? null,
      textQuestion: autopilot ? false : config.textQuestion === true,
      autopilot,
      allowedActions: gameSession?.allowedActions ?? GAME_ALLOWED_ACTIONS,
    });
    const decide = ({ goal: goalText, state, frame, ownerNotes }) =>
      controller({
        goal: goalText,
        state,
        frameSeq: frame.seq,
        frame,
        ownerNotes,
      });
    const sender = createLiveSender({
      run: deps.run,
      enabled: true,
      safety,
    });
    boundaries = { perceive, decide, sender };
  }
  if (isGameSession) {
    boundaries = {
      ...boundaries,
      sender: createGameScopedSender(boundaries.sender, {
        pid: gameSession.pid,
        app: gameSession.app ?? GAME_APP_NAME,
        allowedActions: gameSession.allowedActions ?? GAME_ALLOWED_ACTIONS,
      }),
    };
  }
  const executor = createExecutor({
    sender: boundaries.sender,
    safety,
    clock,
    goal,
    confirmationTtlMs: config.executor.confirmationTtlMs,
    auditTypedText: config.executor.auditTypedText,
  });
  const runId = runIdFor(deps.runId ?? `live-${Date.now()}`);
  const audit = createAuditLog({
    dir: runsDir,
    runId,
    auditTypedText: config.executor.auditTypedText,
    clock,
  });
  const channel = runConfirmChannel(options, config, env, deps.confirmChannel);
  const loop = createControllerLoop({
    goal,
    runId,
    perceive: boundaries.perceive,
    decide: boundaries.decide,
    executor,
    audit,
    clock,
    auditTypedText: config.executor.auditTypedText,
    limits: {
      maxSteps:
        options.maxSteps ??
        (isGameSession
          ? (config.games?.maxSteps ?? 120)
          : config.loop.maxSteps),
      maxConsecutiveRefusals: isGameSession
        ? (config.games?.maxConsecutiveRefusals ?? 5)
        : config.loop.maxConsecutiveRefusals,
      ...((options.stepIntervalMs ??
        (isGameSession ? (config.games?.stepIntervalMs ?? 250) : null)) != null
        ? {
            stepIntervalMs:
              options.stepIntervalMs ?? config.games?.stepIntervalMs ?? 250,
          }
        : {}),
      ...((options.durationMs ??
        (isGameSession ? (config.games?.maxDurationMs ?? 300000) : null)) !=
      null
        ? {
            maxDurationMs:
              options.durationMs ?? config.games?.maxDurationMs ?? 300000,
          }
        : {}),
    },
    confirmationChannel: channel,
  });
  let result;
  try {
    result = await loop.run();
  } finally {
    if (persistentRunner) await persistentRunner.close();
  }
  const output = {
    ...result,
    auditPath: audit.path,
    auditDir: runsDir,
    traceId: null,
    live: true,
    ...(isGameSession ? { frameScreenshots: gameFrames } : {}),
  };
  if (!options.suppressLog) {
    if (options.json) log(JSON.stringify(output, null, 2));
    else
      log(
        formatRunTable(result, audit.path, {
          channelDir: channel ? channel.dir : null,
        }),
      );
  }
  return output;
}

/**
 * run subcommand: the controller loop over one goal. Without --live it replays
 * a trace offline through the fixture transport, a dry-run sender and an audit
 * file under --runs-dir (a fresh temp dir by default). With --live the same
 * loop runs over the macOS adapters, the routed decision client and the live
 * sender, behind the live.enabled gate and the helper permission preflights.
 */
/** List discovered DOS games for `cli.mjs games [--dir <dir>] [--json]`. */
export function runGamesCli(
  argv = [],
  { env = process.env, configPath, log = console.log } = {},
) {
  const options = { dir: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dir") {
      options.dir = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--json") {
      options.json = true;
    } else {
      throw new Error(`games: unknown argument ${arg}`);
    }
  }
  const config = loadConfig({ env, configPath }).config;
  const rootDir = options.dir ?? config.games?.dir ?? DEFAULT_GAMES_DIR;
  const games = discoverGames({ rootDir, env });
  if (options.json) {
    log(JSON.stringify(games, null, 2));
  } else {
    for (const g of games) {
      log(`${g.title} (${g.id}) -> ${g.exe} [${g.dir}]`);
    }
    if (games.length === 0) log(`No games found under ${rootDir}`);
  }
  return games;
}

async function waitForGameWindow(axSource, pid, timeoutMs, sleepMs = 250) {
  const deadline = Date.now() + Math.max(500, Number(timeoutMs) || 15000);
  while (Date.now() < deadline) {
    try {
      const d =
        typeof axSource === "function"
          ? axSource({ pid })
          : typeof axSource?.dump === "function"
            ? await axSource.dump({ pid })
            : null;
      const wb = d?.windowBounds;
      const wbSizeOk =
        wb &&
        ((Number(wb.w) > 0 && Number(wb.h) > 0) ||
          (Array.isArray(wb) && Number(wb[2]) > 0 && Number(wb[3]) > 0));
      if (
        wbSizeOk ||
        (Array.isArray(d?.nodes) && d.nodes.length > 0) ||
        (Array.isArray(d?.axNodes) && d.axNodes.length > 0)
      ) {
        return true;
      }
    } catch {
      // Window is not registered with AX yet; keep polling until deadline.
    }
    await new Promise((r) => setTimeout(r, sleepMs));
  }
  return false;
}

/** End-to-end game session: resolve spec -> launch DOSBox on isolated copy ->
 *  wait for window & focus -> run controller loop in autopilot with window
 *  capture and scoped input -> stop the launched process unless --keep. */
export async function runLiveGameLoop(options, config, deps) {
  const gamesDir = options.gamesDir ?? config.games?.dir ?? DEFAULT_GAMES_DIR;
  const list = discoverGames({
    rootDir: gamesDir,
    env: deps.env ?? process.env,
  });
  let spec = matchGame(options.game, list);
  if (!spec) {
    spec = matchGame(`play from ${options.game}`, list);
  }
  if (!spec) {
    const refusal = {
      ok: false,
      refused: true,
      reason: "game_not_found",
      game: options.game,
      gamesDir,
    };
    deps.log(JSON.stringify(refusal, null, 2));
    return refusal;
  }

  const sound =
    options.sound !== null && options.sound !== undefined
      ? options.sound
      : config.games?.sound !== false;
  const launcher = deps.launchGameFn ?? launchGame;
  const stopper = deps.stopGameFn ?? stopGame;
  let handle = null;
  try {
    handle = launcher(spec, {
      binary: config.games?.dosboxBinary ?? undefined,
      cycles: config.games?.cycles ?? null,
      sound,
      windowWidth: config.games?.windowWidth ?? 960,
      windowHeight: config.games?.windowHeight ?? 600,
      baseWorkRoot: deps.gameBaseWorkRoot ?? tmpdir(),
      env: deps.env ?? process.env,
    });
  } catch (err) {
    const refusal = {
      ok: false,
      refused: true,
      reason: "game_launch_failed",
      error: String(err?.message ?? err),
      game: spec.title,
    };
    deps.log(JSON.stringify(refusal, null, 2));
    return refusal;
  }

  let loopOut = null;
  let failure = null;
  let stopResult = null;
  try {
    const hasInjectedBoundaries = Boolean(
      deps.perceive && deps.decide && deps.sender,
    );
    const axForWait =
      deps.ax ??
      (hasInjectedBoundaries ? null : createAxAdapter({ run: deps.run }));
    if (axForWait) {
      const saw = await waitForGameWindow(
        axForWait,
        handle.pid,
        config.games?.launchTimeoutMs ?? 15000,
      );
      if (!saw) {
        const err = new Error("game_window_timeout");
        err.reason = "game_window_timeout";
        throw err;
      }
    }
    const safety = compileSafety(config.safety);
    const rawSender = hasInjectedBoundaries
      ? deps.sender
      : createLiveSender({ run: deps.run, enabled: true, safety });
    const focusSender = createGameScopedSender(rawSender, {
      pid: handle.pid,
      app: GAME_APP_NAME,
    });
    const focusRes = await focusSender({
      kind: "focus_window",
      action: "focus_window",
      outcome: "act",
      params: { title: "", pid: handle.pid, app: GAME_APP_NAME },
    });
    if (focusRes && focusRes.ok === false) {
      const err = new Error(focusRes.reason ?? "game_focus_failed");
      err.reason = focusRes.reason ?? "game_focus_failed";
      throw err;
    }

    const objective =
      options.goal && options.goal !== options.game ? options.goal : "";
    const goalText = buildGameGoal(spec, objective);
    const innerOptions = {
      ...options,
      goal: goalText,
      app: GAME_APP_NAME,
      pid: handle.pid,
      json: false,
      suppressLog: true,
      gameSession: {
        pid: handle.pid,
        app: GAME_APP_NAME,
        title: spec.title,
        minActionProb:
          options.minActionProb ??
          config.games?.minActionProb ??
          GAME_THRESHOLDS.minActionProb,
      },
    };
    loopOut = await runLiveLoop(innerOptions, config, deps);
  } catch (err) {
    failure = err;
  } finally {
    if (!options.keep && handle) {
      try {
        stopResult = await stopper(handle, { timeoutMs: 5000 });
      } catch (err) {
        stopResult = { ok: false, error: String(err?.message ?? err) };
      }
    }
  }

  const out = failure
    ? {
        ok: false,
        refused: true,
        reason: failure?.reason ?? "game_session_error",
        error: String(failure?.message ?? failure),
      }
    : { ...loopOut };
  out.game = {
    id: spec.id,
    title: spec.title,
    exe: spec.exe,
    pid: handle.pid,
    sound,
    keep: Boolean(options.keep),
    closedOnExit: Boolean(!options.keep && stopResult?.ok),
    stop: stopResult,
  };
  if (options.json) deps.log(JSON.stringify(out, null, 2));
  else
    deps.log(
      formatRunTable(out, out.auditPath ?? null, { channelDir: null }) +
        `\ngame: ${out.game.title} pid=${out.game.pid} closed=${out.game.closedOnExit}`,
    );
  return out;
}

export async function runLoop(
  argv,
  {
    env = process.env,
    log = console.log,
    configPath,
    run = null,
    capture = null,
    ax = null,
    input = null,
    runOcr = null,
    perceive = null,
    decide = null,
    sender = null,
    fetchImpl = null,
    baseDir = CONTROLLER_DIR,
    clock = null,
    runId = null,
    createRunner = null,
    confirmChannel = null,
    launchGameFn = null,
    stopGameFn = null,
  } = {},
) {
  const options = parseRunArgs(argv);
  const config = loadConfig({ env, configPath }).config;
  const deps = {
    env,
    log,
    run,
    capture,
    ax,
    input,
    runOcr,
    perceive,
    decide,
    sender,
    fetchImpl,
    baseDir,
    clock,
    runId,
    createRunner,
    confirmChannel,
    launchGameFn,
    stopGameFn,
  };
  if (options.live) {
    if (options.game) options.standalone = true;
    if (!options.standalone && config.daemon?.enabled === true) {
      const routed = await routeRunToDaemon({
        goal: options.goal,
        config,
        env,
        fetchImpl,
        log,
      });
      if (routed !== null) return routed;
    }
    const disabled = liveDisabled(config, options.enable);
    if (disabled) {
      log(JSON.stringify(disabled, null, 2));
      return disabled;
    }
    if (options.game) return runLiveGameLoop(options, config, deps);
    return runLiveLoop(options, config, deps);
  }
  return runFixtureLoop(options, config, deps);
}

/** POST one goal to a live daemon when daemon.enabled is true. Returns null
 *  when no live daemon lock exists, so the caller keeps the standalone path. */
async function routeRunToDaemon({ goal, config, env, fetchImpl, log }) {
  const stateDir = resolveConfirmStateDir(config, { env });
  if (!stateDir) return null;
  const lock = readDaemonLock(stateDir);
  if (!lock || lock.port <= 0 || !isPidAlive(lock.pid)) return null;
  const token = readDaemonToken({
    stateDir,
    tokenFile: config.daemon?.tokenFile ?? null,
  });
  if (!token) {
    const refusal = {
      ok: false,
      refused: true,
      reason: "daemon_token_missing",
      pid: lock.pid,
      port: lock.port,
    };
    log(JSON.stringify(refusal, null, 2));
    return refusal;
  }
  const fetchFn =
    typeof fetchImpl === "function" ? fetchImpl : globalThis.fetch;
  let response;
  try {
    response = await fetchFn(`http://127.0.0.1:${lock.port}/v1/goals`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: goal, source: "cli", mode: "new" }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    const refusal = {
      ok: false,
      refused: true,
      reason: "daemon_unreachable",
      pid: lock.pid,
      port: lock.port,
    };
    log(JSON.stringify(refusal, null, 2));
    return refusal;
  }
  let payload = {};
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }
  const output = {
    ...payload,
    daemon: true,
    statusCode: response.status,
  };
  if (!response.ok) output.refused = true;
  log(JSON.stringify(output, null, 2));
  return output;
}

function parseConfirmArgs(argv) {
  const options = {
    confirmId: null,
    decision: null,
    stateDir: null,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--ok" || arg === "--decline") {
      if (options.decision !== null) {
        throw new Error("confirm: use exactly one of --ok or --decline");
      }
      options.decision = arg === "--ok";
    } else if (arg === "--state-dir") {
      options.stateDir = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg.startsWith("--")) {
      throw new Error(`confirm: unknown argument ${arg}`);
    } else if (options.confirmId === null) {
      options.confirmId = arg;
    } else {
      throw new Error(`confirm: unexpected argument ${arg}`);
    }
  }
  if (!options.confirmId) {
    throw new Error("confirm: usage is `confirm <confirmId> --ok|--decline`");
  }
  if (options.decision === null) {
    throw new Error("confirm: one of --ok or --decline is required");
  }
  return options;
}

/**
 * confirm subcommand: answer the pending question in the on-disk mailbox.
 * Exits non-zero (refused: true) for no pending, a mismatched id, an expired
 * question or an id already answered; otherwise writes the answer file and
 * prints the written answer.
 */
export function runConfirm(
  argv,
  { env = process.env, log = console.log, configPath, now = Date.now() } = {},
) {
  const options = parseConfirmArgs(argv);
  const config = loadConfig({ env, configPath }).config;
  const dir = options.stateDir
    ? resolve(options.stateDir)
    : resolveConfirmStateDir(config, { env });
  if (!dir) {
    throw new Error(
      "confirm: cannot resolve the confirmation state dir; pass --state-dir",
    );
  }
  const result = answerConfirm(dir, {
    confirmId: options.confirmId,
    ok: options.decision,
    now,
  });
  if (options.json) {
    log(JSON.stringify(result, null, 2));
  } else if (result.refused === true) {
    const expected = result.expected ? ` (expected ${result.expected})` : "";
    log(`confirm refused: ${result.reason}${expected}`);
  } else {
    log(`confirm ${result.confirmId}: ${result.ok ? "confirmed" : "declined"}`);
  }
  return result;
}

function parseVoiceArgs(argv) {
  const options = {
    voiceDir: null,
    runsDir: null,
    stateDir: null,
    enable: false,
    noKeep: false,
    maxSteps: null,
    json: false,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--voice-dir") {
      options.voiceDir = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--runs-dir") {
      options.runsDir = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--state-dir") {
      options.stateDir = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--max-steps") {
      const value = Number(takeValue(argv, i, arg));
      i++;
      if (!Number.isInteger(value) || value < 1) {
        throw new Error("voice: --max-steps must be an integer >= 1");
      }
      options.maxSteps = value;
    } else if (arg === "--enable") {
      options.enable = true;
    } else if (arg === "--no-keep") {
      options.noKeep = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else {
      throw new Error(`voice: unknown argument ${arg}`);
    }
  }
  return options;
}

/**
 * voice subcommand: validate the plan (--dry-run) or run the controller voice
 * driver over the resolved voice child. Live mode is gated by the live config
 * flag or --enable; the Fish client still refuses a missing FISH_API_KEY before
 * spawning, while a local client path set through FISH_VOICE_CLIENT needs no
 * key. The key value is never printed. Dry-run exits 0 even without a key and
 * reports key presence as a boolean.
 */
export async function runVoice(
  argv,
  {
    env = process.env,
    log = console.log,
    configPath,
    zshenvText,
    home = null,
    childFactory,
    sessionRunner,
    sessionDeps = null,
    logFile = null,
    now,
    pollMs,
    installSignals = false,
    watchParentStdin = false,
    parentInput = null,
  } = {},
) {
  const options = parseVoiceArgs(argv);
  const config = loadConfig({ env, configPath }).config;
  const prepared = prepareVoice({
    env,
    config,
    voiceDir: options.voiceDir,
    stateDir: options.stateDir,
    runsDir: options.runsDir,
    zshenvText,
    home,
    enable: options.enable,
    maxSteps: options.maxSteps,
    keep: !options.noKeep,
  });
  const plan = prepared.plan;
  if (options.dryRun) {
    if (options.json) {
      log(JSON.stringify(plan, null, 2));
    } else {
      log(
        `voice dry run: client ${plan.voiceClient} (${plan.voiceClientExists ? "present" : "missing"})`,
      );
      log(`  voice dir: ${plan.voiceDir}`);
      log(`  state dir: ${plan.stateDir}`);
      log(`  runs dir: ${plan.runsDir}`);
      log(
        `  key present: ${plan.keyPresent ? `yes (${plan.keySource})` : "no"}`,
      );
      log(`  key required: ${plan.keyRequired ? "yes" : "no (local client)"}`);
      log(
        `  live enabled: ${plan.liveEnabled ? "yes" : "no"} (--enable ${plan.enable ? "on" : "off"})`,
      );
      log(
        `  max steps: ${plan.maxSteps ?? "-"}, keep: ${plan.keep ? "yes" : "no"}`,
      );
    }
    return { dryRun: true, plan };
  }
  if (prepared.config.live.enabled !== true && options.enable !== true) {
    const refusal = { ok: false, refused: true, reason: "live_disabled" };
    log(JSON.stringify(refusal, null, 2));
    return refusal;
  }
  if (requiresFishKey(prepared.voiceClientPath) && !prepared.keyResult.key) {
    const refusal = {
      ok: false,
      refused: true,
      reason: "missing_fish_api_key",
      error: "FISH_API_KEY not found in the environment or ~/.zshenv",
    };
    log(JSON.stringify(refusal, null, 2));
    return refusal;
  }
  if (!options.json) {
    log(
      "voice: starting controller voice driver: speak to steer, confirm or stop (Ctrl+C to exit)",
    );
  }
  let statusTimer = null;
  if (!options.json) {
    statusTimer = setInterval(() => {
      try {
        const raw = JSON.parse(
          readFileSync(join(prepared.stateDir, "voice-status.json"), "utf8"),
        );
        const goal = raw.activeSession?.goal
          ? ` · goal: ${raw.activeSession.goal} (${raw.activeSession.steps ?? 0} steps)`
          : "";
        const heard = raw.lastAsk?.text
          ? ` · heard: "${raw.lastAsk.text}"`
          : "";
        log(
          `voice: ${raw.listening ? "listening" : raw.running ? "running" : "idle"}${goal}${heard}`,
        );
      } catch {
        /* status file not written yet */
      }
    }, 4000);
    statusTimer.unref?.();
  }
  let result;
  try {
    result = await runVoiceDriver({
      env,
      config: prepared.config,
      voiceDir: prepared.voiceDir,
      stateDir: prepared.stateDir,
      runsDir: prepared.runsDir,
      voiceClientPath: prepared.voiceClientPath,
      enable: options.enable,
      maxSteps: options.maxSteps,
      keep: !options.noKeep,
      zshenvText,
      home,
      childFactory,
      sessionRunner,
      sessionDeps,
      logFile,
      now,
      pollMs,
      installSignals,
      watchParentStdin,
      parentInput,
      log: (kind, data) => {
        if (options.json || kind === "voice_stderr") return;
        log(
          `voice ${kind}${data && Object.keys(data).length > 0 ? ` ${JSON.stringify(data)}` : ""}`,
        );
      },
    });
  } finally {
    if (statusTimer) clearInterval(statusTimer);
  }
  if (options.json) {
    log(
      JSON.stringify(
        {
          ok: result.ok !== false,
          refused: result.refused === true,
          reason: result.reason ?? null,
          code: result.code ?? null,
          plan,
        },
        null,
        2,
      ),
    );
  }
  return result;
}

/** executor subcommand: dry-run preview of one decision as an action intent. */
export function runExecutorPlan(argv, { log = console.log } = {}) {
  let rawDecision = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--decision-json" || arg === "--decision") {
      rawDecision = takeValue(argv, i, arg);
      i++;
    } else {
      throw new Error(`executor plan: unknown argument ${arg}`);
    }
  }
  if (!rawDecision) {
    throw new Error(
      "usage: cli.mjs executor plan --decision-json <json|@file>",
    );
  }
  const text = rawDecision.startsWith("@")
    ? readFileSync(rawDecision.slice(1), "utf8")
    : rawDecision;
  const decision = JSON.parse(text);
  const intent = planExecutor(decision);
  log(JSON.stringify(intent, null, 2));
  return intent;
}

/** bench subcommand: three synthetic-trace throughput runs, best reported. */
export function runBench(argv, { log = console.log } = {}) {
  let frames = 10000;
  for (const arg of argv) {
    if (arg.startsWith("--")) throw new Error(`bench: unknown flag ${arg}`);
    frames = Number(arg);
  }
  if (!Number.isInteger(frames) || frames < 1) {
    throw new Error("bench: frames must be a positive integer");
  }
  const runs = [];
  for (let i = 0; i < 3; i++) runs.push(benchmarkReplay({ frames }));
  const best = runs.reduce((a, b) => (b.framesPerSec > a.framesPerSec ? b : a));
  const summary = { runs, best };
  log(JSON.stringify(summary, null, 2));
  return summary;
}

/** probe subcommand: --live smoke (<= 4 calls), --vision legacy legs, or a
 *  dry plan with no network. */
export async function runProbe(
  argv,
  {
    env = process.env,
    log = console.log,
    fetchImpl,
    zshenvText,
    baseDir = CONTROLLER_DIR,
  } = {},
) {
  let live = false;
  let vision = false;
  let image = null;
  let provider = null;
  let timeoutMs = null;
  let jsonTarget = null;
  let systemOne = null;
  let jsonOut = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--live") live = true;
    else if (arg === "--vision") vision = true;
    else if (arg === "--json") {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        jsonTarget = next;
        i++;
      } else {
        jsonOut = true;
      }
    } else if (arg === "--image") {
      image = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--provider") {
      provider = takeValue(argv, i, arg);
      i++;
    } else if (arg === "--timeout-ms") {
      timeoutMs = Number(takeValue(argv, i, arg));
      i++;
    } else if (arg === "--systemone") {
      const url = argv[i + 1];
      const model = argv[i + 2];
      if (!url || !model) {
        throw new Error(
          "probe --vision: --systemone <url> <model> needs two values",
        );
      }
      systemOne = { url, model };
      i += 2;
    } else {
      throw new Error(`probe: unknown argument ${arg}`);
    }
  }

  if (vision) {
    const summary = await runVisionProbe({
      fetchImpl: fetchImpl ?? fetch,
      env,
      zshenvText,
      log,
      jsonPath: jsonTarget,
      baseDir,
      systemOne: systemOne ?? {
        url: SYSTEMONE_DEFAULT_URL,
        model: SYSTEMONE_DEFAULT_MODEL,
      },
    });
    return summary;
  }

  if (!live) {
    const config = loadConfig({ env }).config;
    const scenario = SCENARIOS.find((s) => s.id === LIVE_PROBE_SCENARIO_ID);
    const plan = {
      dryRun: true,
      live: false,
      budget: MAX_LIVE_PROBE_CALLS,
      providers: config.providers.map((p) => p.id),
      pinned: provider ?? config.provider ?? null,
      timeoutMs: Number(timeoutMs) || config.timeouts.shadowMs,
      legs: [
        { kind: "text", scenario: scenario.id, goal: scenario.goal },
        {
          kind: "image",
          image: image ?? join(CONTROLLER_DIR, LIVE_PROBE_IMAGE),
          assetName: "screen",
        },
      ],
    };
    log(JSON.stringify(plan, null, 2));
    return plan;
  }

  if (jsonOut) {
    const captured = [];
    const summary = await runLiveProbe({
      fetchImpl: fetchImpl ?? fetch,
      env,
      zshenvText,
      log: (line) => captured.push(String(line)),
      jsonPath: null,
      imagePath: image,
      provider,
      timeoutMs,
      baseDir,
    });
    log(JSON.stringify(summary, null, 2));
    return summary;
  }
  return runLiveProbe({
    fetchImpl: fetchImpl ?? fetch,
    env,
    zshenvText,
    log,
    jsonPath: jsonTarget,
    imagePath: image,
    provider,
    timeoutMs,
    baseDir,
  });
}

function parseDaemonArgs(argv) {
  const [sub, ...rest] = argv;
  if (sub !== "start" && sub !== "status") {
    throw new Error(
      "daemon: usage is `daemon start|status [--state-dir <dir>] [--config <path>]`",
    );
  }
  const options = { sub, stateDir: null, configPath: null };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--state-dir") {
      options.stateDir = takeValue(rest, i, arg);
      i++;
    } else if (arg === "--config") {
      options.configPath = takeValue(rest, i, arg);
      i++;
    } else if (arg === "--json") {
      // The daemon commands always print JSON.
    } else {
      throw new Error(`daemon: unknown argument ${arg}`);
    }
  }
  return options;
}

/**
 * daemon status: read the single-instance lock and, when its pid is alive, ask
 * the loopback "/v1/status" endpoint with the token file value read locally.
 * Prints JSON; a stopped daemon answers { running: false } and exits 1.
 */
export async function runDaemonStatus({
  config,
  env = process.env,
  stateDir,
  log = console.log,
  fetchImpl = null,
  timeoutMs = 2000,
} = {}) {
  const resolved = stateDir
    ? resolve(stateDir)
    : resolveDaemonStateDir({ config, env });
  const lock = readDaemonLock(resolved);
  if (!lock || !isPidAlive(lock.pid)) {
    log(JSON.stringify({ running: false }));
    return { running: false };
  }
  const token = readDaemonToken({
    stateDir: resolved,
    tokenFile: config?.daemon?.tokenFile ?? null,
  });
  let status = null;
  let error = null;
  if (lock.port > 0 && token) {
    const fetchFn =
      typeof fetchImpl === "function" ? fetchImpl : globalThis.fetch;
    try {
      const response = await fetchFn(
        `http://127.0.0.1:${lock.port}/v1/status`,
        {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(timeoutMs),
        },
      );
      if (response.ok) status = await response.json();
      else error = `http_${response.status}`;
    } catch {
      error = "status_unavailable";
    }
  } else if (!token) {
    error = "token_missing";
  }
  const out = { running: true, pid: lock.pid, port: lock.port };
  if (status) out.status = status;
  if (error) out.error = error;
  log(JSON.stringify(out, null, 2));
  return out;
}

/**
 * daemon start: run the loopback daemon in the foreground until SIGINT or
 * SIGTERM, printing one JSON listening line as soon as the socket is bound. A
 * live lock prints a structured already_running error to stderr and exits 1.
 */
export async function runDaemon(
  argv,
  {
    env = process.env,
    log = console.log,
    errorLog = console.error,
    configPath,
    stateDir = null,
    sessionRunner = null,
    sessionDeps = null,
    fetchImpl = null,
    now = null,
    daemonDeps = {},
    createDaemon = createControllerDaemon,
    installSignals = true,
  } = {},
) {
  const options = parseDaemonArgs(argv);
  const effectiveConfigPath = options.configPath ?? configPath;
  const config = loadConfig({ env, configPath: effectiveConfigPath }).config;
  const resolvedStateDir = resolveDaemonStateDir({
    config,
    env,
    stateDir: options.stateDir ?? stateDir,
  });
  if (options.sub === "status") {
    return await runDaemonStatus({
      config,
      env,
      stateDir: resolvedStateDir,
      log,
      fetchImpl,
    });
  }
  const daemon = createDaemon({
    ...daemonDeps,
    config,
    env,
    configPath: effectiveConfigPath,
    stateDir: resolvedStateDir,
    ...(sessionRunner ? { sessionRunner } : {}),
    ...(sessionDeps ? { sessionDeps } : {}),
    ...(now ? { now } : {}),
  });
  const onSigint = () => {
    void daemon.stop({ reason: "sigint" });
  };
  const onSigterm = () => {
    void daemon.stop({ reason: "sigterm" });
  };
  if (installSignals && typeof process.on === "function") {
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
  }
  function removeSignals() {
    if (!installSignals || typeof process.off !== "function") return;
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  }
  let info;
  try {
    info = await daemon.start();
  } catch (err) {
    removeSignals();
    if (err?.reason) {
      const refusal = {
        ok: false,
        refused: true,
        reason: err.reason,
        ...(err.pid !== undefined ? { pid: err.pid } : {}),
        ...(err.port !== undefined ? { port: err.port } : {}),
      };
      errorLog(JSON.stringify(refusal));
      return refusal;
    }
    throw err;
  }
  log(
    JSON.stringify({
      event: "daemon_listening",
      port: info.port,
      pid: info.pid,
    }),
  );
  await daemon.closed;
  removeSignals();
  return {
    ok: true,
    event: "daemon_stopped",
    port: info.port,
    pid: info.pid,
  };
}

async function main(argv = process.argv.slice(2)) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(USAGE);
    return;
  }
  if (cmd === "perceive") {
    try {
      const result = await runPerceive(rest);
      if (result && result.refused === true) process.exitCode = 1;
    } catch (err) {
      console.error(err.message);
      process.exit(err.status === 2 ? 2 : 1);
    }
    return;
  }
  if (cmd === "decide") {
    await runDecide(rest);
    return;
  }
  if (cmd === "replay") {
    runReplay(rest);
    return;
  }
  if (cmd === "run") {
    const result = await runLoop(rest);
    if (result && result.refused === true) process.exitCode = 1;
    return;
  }
  if (cmd === "games") {
    runGamesCli(rest);
    return;
  }
  if (cmd === "confirm") {
    const result = runConfirm(rest);
    if (result && result.refused === true) process.exitCode = 1;
    return;
  }
  if (cmd === "voice") {
    const result = await runVoice(rest, {
      watchParentStdin: true,
      parentInput: process.stdin,
      installSignals: true,
    });
    if (result && result.refused === true) process.exitCode = 1;
    return;
  }
  if (cmd === "chat") {
    const { runConversationCli } = await import("./conversation.mjs");
    const code = await runConversationCli({
      argv: rest,
      input: process.stdin,
      output: process.stdout,
    });
    if (typeof code === "number" && code !== 0) process.exitCode = code;
    return;
  }
  if (cmd === "live") {
    const result = runLive(rest);
    if (result && result.refused === true) process.exitCode = 1;
    return;
  }
  if (cmd === "daemon") {
    const result = await runDaemon(rest, { installSignals: true });
    if (result && (result.refused === true || result.running === false)) {
      process.exitCode = 1;
    }
    return;
  }
  if (cmd === "executor") {
    if (rest[0] !== "plan") {
      throw new Error(
        "executor: usage is `executor plan --decision-json <json|@file>`",
      );
    }
    runExecutorPlan(rest.slice(1));
    return;
  }
  if (cmd === "bench") {
    runBench(rest);
    return;
  }
  if (cmd === "status") {
    runStatus(rest);
    return;
  }
  if (cmd === "config") {
    if (rest[0] !== "check") {
      throw new Error("config: usage is `config check [--config <path>]`");
    }
    runConfigCheck(rest.slice(1));
    return;
  }
  if (cmd === "probe") {
    await runProbe(rest);
    return;
  }
  throw new Error(`unknown command ${cmd}\n${USAGE}`);
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return entry.endsWith("cli.mjs");
  }
})();

if (invokedDirectly) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

// parseCliArgs stays exported for callers that share the perception flag
// grammar; keep the re-export so importing this entry exposes one CLI surface.
export { parseCliArgs };
