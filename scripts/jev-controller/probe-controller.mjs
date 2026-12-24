// Live wiring probe for the JEV controller: sends a few probe-jev states
// through createJevController and its live transport, printing each decision's
// outcome, action, target, probabilities and latency. Hard budget: 6 requests.
// The key comes from the environment or ~/.zshenv and is never printed.
import { writeFileSync } from "node:fs";
import {
  DEFAULT_MODEL,
  DEFAULT_URL,
  decide,
  resolveKey,
} from "./jev-client.mjs";
import { createJevController, createLiveTransport } from "./controller.mjs";
import { SCENARIOS } from "./probe-jev.mjs";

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

function mdRow(cols) {
  return `| ${cols.join(" | ")} |`;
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

async function main() {
  const args = process.argv.slice(2);
  const jsonIdx = args.indexOf("--json");
  const jsonPath = jsonIdx !== -1 ? args[jsonIdx + 1] : null;
  const dryRun = args.includes("--dry-run");
  if (dryRun) {
    const seen = [];
    const res = await runControllerProbe({
      callGateway: (req, opts) => {
        seen.push({
          state_bytes: Buffer.byteLength(JSON.stringify(req.state), "utf8"),
          questions: Object.keys(req.questions).join(","),
          timeoutMs: opts.timeoutMs,
        });
        return Promise.resolve({
          answers: {
            action: {
              type: "choice",
              choice: "click_element",
              probabilities: { click_element: 0.9 },
            },
            target: {
              type: "choice",
              choice: "e1",
              probabilities: { e1: 0.9 },
            },
            goal_reached: { type: "noul", noul: 0.01 },
            next_action_safe: { type: "noul", noul: 0.95 },
          },
          latencyMs: 1,
          usage: null,
          model: "dry-run",
        });
      },
      env: { AGENT_ZERO_API_KEY_P0: "dry-run" },
      zshenvText: "",
    });
    console.error(
      `dry-run sent=${res.requests_sent} rows=${res.rows.length} payloads=${seen.length}`,
    );
    return;
  }
  await runControllerProbe({ jsonPath });
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  return Boolean(entry) && entry.endsWith("probe-controller.mjs");
})();

if (invokedDirectly) {
  main().catch((err) => {
    console.error(`probe-controller failed: ${err.message}`);
    process.exit(1);
  });
}
