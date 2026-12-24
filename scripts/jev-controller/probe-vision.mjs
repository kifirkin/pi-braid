// Live probe for the vision transports. Three legs, each with its own request
// budget and its own skip condition:
//   - agent-zero vision chat (qwen3-vl-235b-a22b): at most 2 requests when
//     AGENT_ZERO_API_KEY_P0 is present; skips otherwise;
//   - NeuralDeep vision chat (qwen4-35b-a3b-noreason): at most 3 requests when
//     NEURALDEEP_API_KEY or NEURALDEEP_API_KEY_P0 is present; skips otherwise;
//   - llama-server System One (/v1/systemone, d1-3b): at most 3 requests when
//     the endpoint answers a GET; skips when unreachable.
// The frames are the synthetic vision-goal fixture; the key is never printed.
import { writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createJevController } from "./controller.mjs";
import { readTrace } from "./harness.mjs";
import {
  SYSTEMONE_DEFAULT_MODEL,
  SYSTEMONE_DEFAULT_URL,
  VISION_CHAT_PRESETS,
  chatCompletion,
  createSystemOneVisionTransport,
  createVisionChatTransport,
  systemOneDecide,
} from "./vision-transport.mjs";

export const MAX_AGENT_ZERO_REQUESTS = 2;
export const MAX_NEURALDEEP_REQUESTS = 3;
export const MAX_SYSTEMONE_REQUESTS = 3;

export const PROBE_FAILURE_GRACE_MS = 1500;

const CONTROLLER_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURE_TRACE = "fixtures/vision-goal.jsonl";

const AGENT_ZERO = {
  label: "agent-zero",
  ...VISION_CHAT_PRESETS["agent-zero"],
};
const NEURALDEEP = {
  label: "NeuralDeep",
  ...VISION_CHAT_PRESETS.neuraldeep,
};

function fmt(value) {
  return typeof value === "number" && Number.isFinite(value)
    ? value.toFixed(3)
    : "n/a";
}

/** Read the synthetic vision trace and return its meta, frames and the goal. */
export function loadVisionFrames({ baseDir = CONTROLLER_DIR } = {}) {
  const trace = readTrace(`${baseDir}/${FIXTURE_TRACE}`);
  const meta = trace.events[0];
  const frames = trace.events.filter((e) => e.type === "frame");
  return { meta, frames, trace };
}

function rowLine(leg, model, frame, decision, rawError) {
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
  ];
  if (decision.reason) parts.push(`reason=${decision.reason}`);
  if (rawError) parts.push(`error=${rawError}`);
  return parts.join(" ");
}

async function runChatLeg({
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
    const row = {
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
    };
    rows.push(row);
    log(rowLine(label, model, frame, decision, rawError));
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
    log(rowLine("systemone", model, frame, decision, rawError));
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
 * Run the three vision probe legs. Returns per-leg summaries; each leg carries
 * its own request count and budget. Injected fetchImpl/callChat keep tests off
 * the network; the CLI passes none.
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
  agentZeroModel = AGENT_ZERO.model,
  hosted = true,
} = {}) {
  const { meta, frames } = loadVisionFrames({ baseDir });
  const goal = meta.goal ?? "";
  const results = {};

  results.agentZero = await runChatLeg({
    label: AGENT_ZERO.label,
    preset: AGENT_ZERO,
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
    results.neuraldeep = await runChatLeg({
      label: NEURALDEEP.label,
      preset: NEURALDEEP,
      maxRequests: MAX_NEURALDEEP_REQUESTS,
      frames: frames.slice(0, MAX_NEURALDEEP_REQUESTS),
      goal,
      model: NEURALDEEP.model,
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

function parseArgs(argv) {
  const args = [...argv];
  let systemOne = null;
  const sysIdx = args.indexOf("--systemone");
  if (sysIdx !== -1) {
    const url = args[sysIdx + 1];
    const model = args[sysIdx + 2];
    if (!url || !model) {
      throw new Error(
        "usage: probe-vision.mjs [--systemone <url> <model>] [--json <path>]",
      );
    }
    systemOne = { url, model };
  }
  const jsonIdx = args.indexOf("--json");
  const jsonPath = jsonIdx !== -1 ? (args[jsonIdx + 1] ?? null) : null;
  return { systemOne, jsonPath };
}

async function main() {
  const { systemOne, jsonPath } = parseArgs(process.argv.slice(2));
  await runVisionProbe({
    jsonPath,
    systemOne: systemOne ?? {
      url: SYSTEMONE_DEFAULT_URL,
      model: SYSTEMONE_DEFAULT_MODEL,
    },
  });
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  return Boolean(entry) && entry.endsWith("probe-vision.mjs");
})();

if (invokedDirectly) {
  main().catch((err) => {
    console.error(`probe-vision failed: ${err.message}`);
    process.exit(1);
  });
}
