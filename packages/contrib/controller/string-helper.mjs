// Text-only string generation for the strings JEV's typed questions cannot
// emit: typed text, shell commands, clarifying questions and summaries. One
// compact JSON object per call; a failure on the primary model retries once on
// the first fallback model and then returns null, never throws.
import { chatCompletion, resolveApiKey } from "./vision-transport.mjs";

export const STRING_HELPER_DEFAULTS = Object.freeze({
  baseUrl: "https://llm.agent-zero.ai/v1",
  model: "deepseek-v4-1-flash-1214",
  fallbackModels: ["mistral-5-flash"],
  keyEnvs: ["AGENT_ZERO_API_KEY_P0"],
  maxTokens: 240,
  timeoutMs: 12000,
  temperature: 0,
});

const MAX_INLINE_LINES = 12;
const MAX_OBSERVATION_CHARS = 4000;

// The only keys a typed step may press after typing; anything else is dropped
// before it can become an action intent.
export const TYPED_AFTER_KEYS = Object.freeze(["enter", "tab", "escape"]);

export function normalizeAfterKey(value) {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase();
  return TYPED_AFTER_KEYS.includes(key) ? key : null;
}

function parseObjectText(text) {
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? value
      : null;
  } catch {
    return null;
  }
}

/** Extract one JSON object from model text: raw JSON, a fenced block, or the
 *  first balanced object inside prose. Never throws. */
export function extractJsonObject(text) {
  try {
    const source = String(text ?? "").trim();
    if (!source) return null;
    const direct = parseObjectText(source);
    if (direct) return direct;
    const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(source);
    if (fence) {
      const fenced = parseObjectText(fence[1].trim());
      if (fenced) return fenced;
    }
    const stripped = source
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    if (stripped !== source) {
      const parsed = parseObjectText(stripped);
      if (parsed) return parsed;
    }
    let cursor = 0;
    while (cursor < source.length) {
      const start = source.indexOf("{", cursor);
      if (start < 0) return null;
      let depth = 0;
      let inString = false;
      let escaped = false;
      let end = -1;
      for (let i = start; i < source.length; i += 1) {
        const ch = source[i];
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') {
          inString = true;
          continue;
        }
        if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      if (end < 0) return null;
      const parsed = parseObjectText(source.slice(start, end + 1));
      if (parsed) return parsed;
      cursor = start + 1;
    }
    return null;
  } catch {
    return null;
  }
}

function completionContent(response) {
  if (typeof response === "string") return response;
  if (
    response &&
    typeof response === "object" &&
    typeof response.content === "string"
  ) {
    return response.content;
  }
  return null;
}

function withTimeout(promise, timeoutMs) {
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 12000;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("string-helper: request timed out"));
    }, limit);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function cleanString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function elementLine(element) {
  if (!element || typeof element !== "object") return null;
  const role = typeof element.role === "string" ? element.role : "element";
  const label =
    typeof element.label === "string" && element.label.trim()
      ? element.label.trim()
      : "";
  const value =
    typeof element.value === "string" && element.value.trim()
      ? element.value.trim()
      : "";
  if (!label && !value) return null;
  if (label && value) return `${role}: ${label} = ${value}`;
  return `${role}: ${label || value}`;
}

function screenLines(context) {
  const state =
    context && context.state && typeof context.state === "object"
      ? context.state
      : {};
  const lines = [];
  if (typeof state.app === "string" && state.app.trim()) {
    lines.push(`app: ${state.app.trim()}`);
  }
  const title = state.window_title ?? state.windowTitle;
  if (typeof title === "string" && title.trim()) {
    lines.push(`window: ${title.trim()}`);
  }
  const elements = Array.isArray(state.elements) ? state.elements : [];
  const seen = new Set();
  const push = (line) => {
    if (!line || seen.has(line) || lines.length >= MAX_INLINE_LINES) return;
    seen.add(line);
    lines.push(line);
  };
  const focused = state.focused;
  if (focused && typeof focused === "object") {
    push(elementLine(focused));
  } else if (typeof focused === "string" && focused.trim()) {
    const match = elements.find(
      (el) => el && typeof el === "object" && el.id === focused,
    );
    if (match) push(elementLine(match));
    else push(`focused: ${focused.trim()}`);
  }
  for (const element of elements) {
    if (lines.length >= MAX_INLINE_LINES) break;
    push(elementLine(element));
  }
  return lines;
}

function recentActionLines(context) {
  const state =
    context && context.state && typeof context.state === "object"
      ? context.state
      : {};
  const source = Array.isArray(context?.recentActions)
    ? context.recentActions
    : Array.isArray(state.recentActions)
      ? state.recentActions
      : [];
  return source
    .slice(-5)
    .map((entry) => {
      if (!entry || typeof entry !== "object") return null;
      const action = entry.action ?? entry.kind ?? "action";
      const status = entry.status != null ? String(entry.status) : "";
      const label =
        (typeof entry.text === "string" && entry.text !== ""
          ? `typed ${JSON.stringify(String(entry.text).slice(0, 80))}`
          : null) ??
        entry.label ??
        entry.name ??
        entry.title ??
        entry.target ??
        "";
      const reason = entry.reason
        ? `, ${String(entry.reason).slice(0, 40)}`
        : "";
      return `${action}${status ? ` (${status}${reason})` : reason ? ` (${reason})` : ""}${label ? `: ${String(label).slice(0, 80)}` : ""}`;
    })
    .filter(Boolean);
}

function contextLines(context) {
  const lines = [];
  const goal = cleanString(context?.goal);
  if (goal) lines.push(`Goal: ${goal}`);
  const guidance = cleanString(context?.guidance);
  if (guidance) lines.push(`Guidance: ${guidance}`);
  const notes = Array.isArray(context?.ownerNotes)
    ? context.ownerNotes.filter((note) => typeof note === "string" && note)
    : [];
  if (notes.length > 0) lines.push(`Owner notes: ${notes.join(" | ")}`);
  const shell = context?.state?.lastShellResult ?? context?.lastShellResult;
  if (
    shell &&
    typeof shell === "object" &&
    typeof shell.stdout === "string" &&
    shell.stdout.trim()
  ) {
    lines.push(`Last shell stdout (tail): ${shell.stdout.trim().slice(-600)}`);
  }
  const ocrText = context?.state?.ocrText;
  if (typeof ocrText === "string" && ocrText.trim()) {
    const tail = ocrText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-10)
      .join("\n")
      .slice(-900);
    lines.push("Current screen OCR text (latest lines):", tail);
  }
  const screen = screenLines(context);
  if (screen.length > 0) {
    lines.push("Current screen:");
    for (const line of screen) lines.push(`- ${line}`);
  }
  const recent = recentActionLines(context);
  if (recent.length > 0) {
    lines.push("Recent actions:");
    for (const line of recent) lines.push(`- ${line}`);
  }
  return lines;
}

function hostToolLines(context) {
  const tools = Array.isArray(context?.hostTools) ? context.hostTools : [];
  if (tools.length === 0) return [];
  const lines = ["Host tools found for this goal:"];
  for (const tool of tools.slice(0, 4)) {
    if (!tool || typeof tool !== "object") continue;
    if (tool.kind === "cli" && typeof tool.path === "string") {
      lines.push(`- cli executable: ${tool.path}`);
    } else if (tool.kind === "app" && typeof tool.name === "string") {
      lines.push(`- app bundle: ${tool.name}`);
    }
  }
  return lines;
}

function goalLanguageHint(goal) {
  const text = String(goal ?? "");
  return /[\u0400-\u04ff]/u.test(text)
    ? "Write the answer in Russian, the language of the goal."
    : "Write the answer in the language of the goal.";
}

/**
 * Create the text-only string helper. Every method resolves to a string or
 * null and never throws; when no API key resolves every method returns null
 * without a network call.
 */
export function createStringHelper(options = {}) {
  const baseUrl = options.baseUrl ?? STRING_HELPER_DEFAULTS.baseUrl;
  const model = options.model ?? STRING_HELPER_DEFAULTS.model;
  const fallbackModels = Array.isArray(options.fallbackModels)
    ? options.fallbackModels
    : options.fallbackModels != null
      ? [options.fallbackModels]
      : STRING_HELPER_DEFAULTS.fallbackModels;
  const keyEnvs = options.keyEnvs ?? STRING_HELPER_DEFAULTS.keyEnvs;
  const maxTokens = options.maxTokens ?? STRING_HELPER_DEFAULTS.maxTokens;
  const timeoutMs = options.timeoutMs ?? STRING_HELPER_DEFAULTS.timeoutMs;
  const temperature = options.temperature ?? STRING_HELPER_DEFAULTS.temperature;
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl;
  const chatFn =
    typeof options.chat === "function"
      ? options.chat
      : (request, clientOptions) => chatCompletion(request, clientOptions);
  const resolveKeyFn =
    typeof options.resolveKey === "function"
      ? options.resolveKey
      : (names, envArg) => {
          const resolved = resolveApiKey({
            names,
            env: envArg,
            ...(options.zshenvText !== undefined
              ? { zshenvText: options.zshenvText }
              : {}),
          });
          return resolved?.key ?? null;
        };
  const keyNames = Array.isArray(keyEnvs) ? keyEnvs : [keyEnvs];
  let apiKey = null;
  try {
    const resolved = resolveKeyFn(keyNames, env);
    if (typeof resolved === "string" && resolved.trim()) {
      apiKey = resolved.trim();
    } else if (
      resolved &&
      typeof resolved === "object" &&
      typeof resolved.key === "string" &&
      resolved.key.trim()
    ) {
      apiKey = resolved.key.trim();
    }
  } catch {
    apiKey = null;
  }

  async function generate({ system, user, extract }) {
    if (!apiKey) return null;
    const models = [];
    if (typeof model === "string" && model.trim()) models.push(model.trim());
    const fallback = fallbackModels.find(
      (name) => typeof name === "string" && name.trim() && name !== model,
    );
    if (typeof fallback === "string") models.push(fallback.trim());
    for (const modelName of models) {
      try {
        const request = {
          model: modelName,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          temperature,
          maxTokens,
        };
        const clientOptions = {
          baseUrl,
          key: apiKey,
          timeoutMs,
          ...(typeof fetchImpl === "function" ? { fetchImpl } : {}),
        };
        const response = await withTimeout(
          chatFn(request, clientOptions),
          timeoutMs,
        );
        const content = completionContent(response);
        if (!content || !content.trim()) continue;
        const parsed = extractJsonObject(content);
        if (!parsed) continue;
        const value = extract(parsed);
        if (typeof value === "string") {
          if (value.trim() !== "") return value.trim();
        } else if (value != null) {
          return value;
        }
      } catch {
        // Try the fallback model, then give up with null.
      }
    }
    return null;
  }

  function typedRequestLines(context) {
    const lines = contextLines(context);
    lines.push(
      'Produce the exact literal string to type into the focused app or field to advance the goal. Output only the characters to type (digits and operators for arithmetic, the command itself for a DOS or shell prompt), never instructions like "type" or "press". Check Recent actions and the prompt on screen: do not type a string that was just typed on an earlier step (after "cd DUNE2" advanced the DOS prompt to C:\\DUNE2>, type the program name such as "DUNE2", not "cd DUNE2" again), and when the goal requires entering a folder before running a program and the prompt is not in that folder yet (C:\\> for folder DUNE2), type the folder-change command first ("cd DUNE2"), not the program name. Reply with one compact JSON object {"text": "<exact string>", "after_key": "<key or null>"} and nothing else. Set "after_key" to "enter" when submitting or applying the typed string is part of the step: a DOS or shell command line, a search box, or a calculator expression the goal asks to evaluate (for a DOS command cd FOLDER or a game name, always use "enter"). Use "tab" when the next step is the next field of a multi-field form and "escape" to dismiss a completion or picker. Otherwise use null. Allowed values are "enter", "tab", "escape", or null. Never invent enter on a multi-field form that needs tab.',
    );
    return lines;
  }

  const TYPED_SYSTEM =
    'You write one exact string to type into a desktop application. Reply with a single compact JSON object of the form {"text": "...", "after_key": "enter"|"tab"|"escape"|null} and no markdown fences or prose. The text is the literal to type, not an explanation; do not wrap it in quotes. Choose after_key "enter" only when submitting or applying the text is clearly part of this step, "tab" to move to the next field of a multi-field form, "escape" to dismiss a completion or picker, otherwise null. Never invent enter on a multi-field form. If no sensible literal exists reply {"text": ""}.';

  function extractTypedText(obj) {
    if (typeof obj.text === "string") return obj.text;
    if (typeof obj.value === "string") return obj.value;
    return null;
  }

  async function typedText(context = {}) {
    return generate({
      system: TYPED_SYSTEM,
      user: typedRequestLines(context).join("\n"),
      extract: extractTypedText,
    });
  }

  async function typedInput(context = {}) {
    return generate({
      system: TYPED_SYSTEM,
      user: typedRequestLines(context).join("\n"),
      extract: (obj) => {
        const raw = extractTypedText(obj);
        const text = typeof raw === "string" ? raw.trim() : "";
        if (!text) return null;
        return { text, afterKey: normalizeAfterKey(obj.after_key) };
      },
    });
  }

  async function shellCommand(context = {}) {
    const lines = contextLines(context);
    const tools = hostToolLines(context);
    if (tools.length > 0) lines.push(...tools);
    lines.push(
      'Produce one non-interactive shell command that advances the goal. Use exact executable paths from host tools for cli entries. Reply with one compact JSON object {"command": "<shell command>"} and nothing else.',
    );
    return generate({
      system:
        'You produce one shell command for a desktop automation run. Reply with a single compact JSON object of the form {"command": "..."} and no markdown fences or prose. Rules: non-interactive only; never use sudo; never rely on password prompts; never start an interactive editor; never chain destructive cleanup; "cd dir && cmd" and "nohup cmd &" to launch a GUI process are allowed. open_app only opens .app bundles, so a CLI-only binary uses its exact path from host tools with run_shell. Keep the command under 1000 characters.',
      user: lines.join("\n"),
      extract: (obj) => {
        const raw =
          typeof obj.command === "string"
            ? obj.command
            : typeof obj.text === "string"
              ? obj.text
              : null;
        const trimmed = cleanString(raw);
        if (!trimmed || trimmed.length > 1000) return null;
        return trimmed;
      },
    });
  }

  async function question(context = {}) {
    const lines = contextLines(context);
    lines.push(
      `Ask one short specific question to the owner that unblocks the goal. ${goalLanguageHint(context?.goal)} Reply with one compact JSON object {"question": "<question>"} and nothing else.`,
    );
    return generate({
      system:
        'You ask the owner one short specific clarifying question. Reply with a single compact JSON object of the form {"question": "..."} and no markdown fences or prose. Write the question in the language of the goal: Russian for a Russian goal, English for an English goal.',
      user: lines.join("\n"),
      extract: (obj) => cleanString(obj.question),
    });
  }

  async function summarize(context = {}) {
    const lines = [];
    const goal = cleanString(context?.goal);
    if (goal) lines.push(`Goal: ${goal}`);
    const observation =
      typeof context?.observation === "string"
        ? context.observation.trim().slice(0, MAX_OBSERVATION_CHARS)
        : "";
    if (observation) lines.push(`Observation:\n${observation}`);
    const screen = screenLines(context);
    if (screen.length > 0) {
      lines.push("Visible screen:");
      for (const line of screen) lines.push(`- ${line}`);
    }
    lines.push(
      `Write a concise factual summary in the language of the goal. ${goalLanguageHint(context?.goal)} Reply with one compact JSON object {"summary": "<summary>"} and nothing else.`,
    );
    return generate({
      system:
        'You write a concise factual summary of the observed content. Reply with a single compact JSON object of the form {"summary": "..."} and no markdown fences or prose. State only what the observation or visible screen shows; do not invent.',
      user: lines.join("\n"),
      extract: (obj) => cleanString(obj.summary),
    });
  }

  return { typedText, typedInput, shellCommand, question, summarize };
}
