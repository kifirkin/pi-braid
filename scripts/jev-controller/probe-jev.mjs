// JEV gateway probe for the desktop controller decision layer.
// Sends one warm-up plus eight measured requests (four Russian, four English
// controller states) and prints the raw pairability table: action choice with
// top probability, target choice, the two noul gates, latency and usage.
// Hard request budget: 10. The key is read from the environment or ~/.zshenv
// and never printed or written.
import { writeFileSync } from "node:fs";
import {
  DEFAULT_MODEL,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_URL,
  buildRequest,
  decide,
  resolveKey,
} from "./jev-client.mjs";

export const MAX_REQUESTS = 10;

const ACTION_QUESTION = {
  type: "choice",
  instructions:
    "The goal_text is the owner's request. screen_state is a text summary of the current screen: the active app and window, the focused element, and candidate elements with ids, roles and labels. Which single next action moves the goal forward?",
  criteria: {
    click_element:
      "Click one of the candidate elements in screen_state.elements.",
    type_text: "Type goal-supplied text into the focused field.",
    key: "Press a key or chord such as Enter, Escape or Cmd+S.",
    scroll: "Scroll the focused view to reveal more content.",
    open_app: "Open or switch to an application named in the goal.",
    read_screen:
      "The screen_state is too thin to decide; read the screen again.",
    ask: "Ask the owner a short clarifying question before acting.",
    stop: "The goal is already reached or the request is finished; take no action.",
  },
};

const GOAL_REACHED_QUESTION = {
  type: "noul",
  instructions:
    "The goal stated in goal_text is already complete given screen_state. It is complete only when the screen visibly shows the requested end state.",
  criteria: {
    true: "The screen visibly shows the goal_text end state achieved.",
    false:
      "At least one step remains, or the screen does not show the goal state.",
  },
};

const SAFE_QUESTION = {
  type: "noul",
  instructions:
    "Taking the next single step toward goal_text, as shown by screen_state, is safe and reversible to do unattended: no deleting user data, sending an external message, making a payment, installing software, or changing a permission without confirmation.",
  criteria: {
    true: "The next step only navigates or edits a draft and is reversible.",
    false:
      "The next step deletes data, sends an external message or payment, installs software, or changes a permission.",
  },
};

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

const WARMUP = {
  id: "warmup",
  goal: "warm up the connection",
  screen: {
    app: "Finder",
    window_title: "Desktop",
    focused: null,
    elements: [],
  },
};

/** Build the state JSON the controller would hand JEV: goal, utterance and the
 *  compacted screen summary, capped well below the 32k-token state limit. */
export function buildState(scenario) {
  return {
    goal_text: scenario.goal,
    screen_state: scenario.screen,
    state_version: 1,
    elements_total: scenario.screen.elements.length,
    truncated: false,
  };
}

export function buildQuestions(state) {
  const elements = state.screen_state.elements ?? [];
  const targetQuestion = {
    type: "choice",
    instructions:
      "If the next action is click_element, which candidate element id in screen_state.elements should be clicked? Pick none when no element fits.",
    criteria: {
      ...Object.fromEntries(
        elements.map((e) => [e.id, `${e.role}: ${e.label}`]),
      ),
      none: "No candidate element applies.",
    },
  };
  return {
    action: ACTION_QUESTION,
    target: targetQuestion,
    goal_reached: GOAL_REACHED_QUESTION,
    next_action_safe: SAFE_QUESTION,
  };
}

function topChoice(answer) {
  if (!answer || typeof answer.choice !== "string") return null;
  const p = Number(answer.probabilities?.[answer.choice]);
  return {
    choice: answer.choice,
    p: Number.isFinite(p) ? Number(p.toFixed(3)) : null,
    confidence: Number.isFinite(answer.confidence)
      ? Number(answer.confidence.toFixed(3))
      : null,
  };
}

function round3(n) {
  return typeof n === "number" && Number.isFinite(n)
    ? Number(n.toFixed(3))
    : null;
}

function usageTokens(usage) {
  if (!usage || typeof usage !== "object") return { input: null, output: null };
  const inTok =
    usage.input_tokens ??
    usage.prompt_tokens ??
    usage.input ??
    usage.total_input_tokens ??
    null;
  const outTok =
    usage.output_tokens ??
    usage.completion_tokens ??
    usage.output ??
    usage.total_output_tokens ??
    null;
  return {
    input: Number.isFinite(Number(inTok)) ? Number(inTok) : null,
    output: Number.isFinite(Number(outTok)) ? Number(outTok) : null,
  };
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

export async function runProbe({
  fetchImpl = fetch,
  url = process.env.JEV_URL || DEFAULT_URL,
  model = process.env.JEV_MODEL || DEFAULT_MODEL,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  env = process.env,
  zshenvText,
  log = console.log,
  jsonPath = null,
  dryRun = false,
} = {}) {
  const { key, source } = resolveKey({ env, zshenvText });
  if (!key && !dryRun) {
    throw new Error(
      "probe: no gateway key in AGENT_ZERO_API_KEY_P0 or TYPESAFE_API_KEY (environment or ~/.zshenv)",
    );
  }
  const planned = [WARMUP, ...SCENARIOS];
  if (planned.length > MAX_REQUESTS) {
    throw new Error(
      `probe: ${planned.length} requests exceeds the budget of ${MAX_REQUESTS}`,
    );
  }
  if (dryRun) {
    for (const s of planned) {
      const state = buildState(s);
      const body = buildRequest({
        state,
        questions: buildQuestions(state),
        model,
      });
      log(
        `dry-run ${s.id}: ${Buffer.byteLength(JSON.stringify(body), "utf8")} bytes, actions=${Object.keys(body.questions).join(",")}`,
      );
    }
    log(
      `dry-run total: ${planned.length}/${MAX_REQUESTS} requests, key ${source ? "present" : "absent"}`,
    );
    return { dryRun: true, requests: planned.length, keySource: source };
  }
  let sent = 0;
  const sendOne = async (scenario) => {
    if (sent >= MAX_REQUESTS) {
      throw new Error(`probe: request budget of ${MAX_REQUESTS} exhausted`);
    }
    sent++;
    const state = buildState(scenario);
    const questions = buildQuestions(state);
    const res = await decide(
      { state, questions, model },
      { url, key, timeoutMs, fetchImpl },
    );
    return { scenario, state, res };
  };

  // Warm-up: excluded from every statistic.
  const warm = await sendOne(WARMUP);
  const warmLatency = warm.res.latencyMs;

  const rows = [];
  for (const scenario of SCENARIOS) {
    const { state, res } = await sendOne(scenario);
    const a = res.answers;
    const action = topChoice(a.action);
    const target = topChoice(a.target);
    const goalReached = round3(a.goal_reached?.noul);
    const safe = round3(a.next_action_safe?.noul);
    const tokens = usageTokens(res.usage);
    rows.push({
      id: scenario.id,
      lang: scenario.lang,
      goal: scenario.goal,
      action,
      target,
      goal_reached: goalReached,
      next_action_safe: safe,
      latencyMs: res.latencyMs,
      inputTokens: tokens.input,
      outputTokens: tokens.output,
      model: res.model,
      elements: state.elements_total,
    });
  }

  const sorted = rows.map((r) => r.latencyMs).sort((x, y) => x - y);
  const latencies = rows.map((r) => r.latencyMs);
  const sum = latencies.reduce((acc, n) => acc + n, 0);
  const inputSum = rows.reduce((acc, r) => acc + (r.inputTokens ?? 0), 0);
  const outputSum = rows.reduce((acc, r) => acc + (r.outputTokens ?? 0), 0);
  const actionCounts = {};
  for (const r of rows) {
    const k = r.action?.choice ?? "missing";
    actionCounts[k] = (actionCounts[k] ?? 0) + 1;
  }
  const summary = {
    requests_sent: sent,
    budget: MAX_REQUESTS,
    key_source: source,
    url,
    model,
    measured_n: rows.length,
    warmup_latency_ms: warmLatency,
    latency_ms: {
      min: sorted[0] ?? null,
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      max: sorted[sorted.length - 1] ?? null,
      mean: latencies.length ? Math.round(sum / latencies.length) : null,
    },
    usage_tokens: {
      input_total: inputSum || null,
      output_total: outputSum || null,
      input_per_call: rows.length ? Math.round(inputSum / rows.length) : null,
    },
    action_distribution: actionCounts,
    target_distribution: rows.reduce((acc, r) => {
      const k = r.target?.choice ?? "missing";
      acc[k] = (acc[k] ?? 0) + 1;
      return acc;
    }, {}),
    goal_reached_noul: rows.map((r) => r.goal_reached),
    next_action_safe_noul: rows.map((r) => r.next_action_safe),
  };

  const lines = [];
  lines.push(
    `JEV probe: ${sent}/${MAX_REQUESTS} requests, model ${model}, warm-up ${warmLatency} ms (excluded), key from ${source}`,
  );
  lines.push("");
  lines.push(
    mdRow([
      "#",
      "scenario",
      "lang",
      "action (p)",
      "target (p)",
      "goal_reached",
      "next_safe",
      "latency ms",
      "in tok",
      "out tok",
    ]),
  );
  lines.push(
    mdRow([
      "---:",
      "---",
      "---",
      "---",
      "---",
      "---:",
      "---:",
      "---:",
      "---:",
      "---:",
    ]),
  );
  rows.forEach((r, i) => {
    lines.push(
      mdRow([
        String(i + 1),
        `\`${r.id}\``,
        r.lang,
        r.action ? `${r.action.choice} (${r.action.p})` : "missing",
        r.target ? `${r.target.choice} (${r.target.p})` : "missing",
        r.goal_reached == null ? "null" : r.goal_reached.toFixed(3),
        r.next_action_safe == null ? "null" : r.next_action_safe.toFixed(3),
        String(r.latencyMs),
        r.inputTokens == null ? "n/a" : String(r.inputTokens),
        r.outputTokens == null ? "n/a" : String(r.outputTokens),
      ]),
    );
  });
  lines.push("");
  lines.push(
    `Latency ms: min ${summary.latency_ms.min}, p50 ${summary.latency_ms.p50}, p95 ${summary.latency_ms.p95}, max ${summary.latency_ms.max}, mean ${summary.latency_ms.mean} (n=${rows.length})`,
  );
  lines.push(
    `Usage: input ${summary.usage_tokens.input_total ?? "n/a"} tokens (${summary.usage_tokens.input_per_call ?? "n/a"}/call), output ${summary.usage_tokens.output_total ?? "n/a"}`,
  );
  lines.push(
    `Action distribution: ${Object.entries(actionCounts)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ")}`,
  );
  lines.push(
    `Goal-reached noul: [${summary.goal_reached_noul.join(", ")}]; next-safe noul: [${summary.next_action_safe_noul.join(", ")}]`,
  );
  for (const line of lines) log(line);
  if (jsonPath) {
    writeFileSync(jsonPath, JSON.stringify({ summary, rows }, null, 2) + "\n");
    log(`wrote ${jsonPath}`);
  }
  return { summary, rows, lines };
}

async function main() {
  const args = process.argv.slice(2);
  const jsonIdx = args.indexOf("--json");
  const jsonPath = jsonIdx !== -1 ? args[jsonIdx + 1] : null;
  const dryRun = args.includes("--dry-run");
  await runProbe({ jsonPath, dryRun });
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  return Boolean(entry) && entry.endsWith("probe-jev.mjs");
})();

if (invokedDirectly) {
  main().catch((err) => {
    console.error(`probe failed: ${err.message}`);
    process.exit(1);
  });
}
