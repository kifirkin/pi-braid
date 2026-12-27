// Controller text input lane: one conversational router over the run
// supervisor, the confirmation mailbox and an optional chat model. Every text
// surface (daemon HTTP API, Desk chat, the standalone terminal loop) shares
// this module so routing, history and confirmation semantics stay identical.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  answerConfirm,
  isPendingExpired,
  readPending,
} from "./confirm-channel.mjs";
import {
  braidRoot,
  loadConfig,
  resolveAuditDir,
  resolveConfirmStateDir,
} from "./config.mjs";
import { chatCompletion, resolveApiKey } from "./vision-transport.mjs";

export const MAX_INPUT_CHARS = 4000;
export const DEFAULT_MAX_HISTORY = 40;
export const CHAT_MODES = [
  "auto",
  "new",
  "steer",
  "pause",
  "resume",
  "stop",
  "chat",
];

export const DEFAULT_CHAT_OPTIONS = {
  baseUrl: "https://llm.agent-zero.ai/v1",
  model: "qwen3-vl-235b-a22b",
  keyEnvs: ["AGENT_ZERO_API_KEY_P0"],
  maxTokens: 320,
  timeoutMs: 20000,
  temperature: 0.3,
};

const DEFAULT_SYSTEM_PROMPT =
  "You are the controller's text assistant. Answer concisely in plain text in the same language as the user's message. Do not claim that you performed desktop actions; the controller handles desktop tasks separately, and any live goal status is given to you as a separate system note.";

const YES_PHRASES = new Set([
  "да",
  "да да",
  "да конечно",
  "да подтверждаю",
  "yes",
  "yes yes",
  "yes do it",
  "yeah",
  "yep",
  "yup",
  "подтверждаю",
  "подтверди",
  "подтвердить",
  "подтверждаем",
  "confirm",
  "confirmed",
  "ok",
  "okay",
  "конечно",
  "конечно да",
  "ага",
  "угу",
  "sure",
  "go ahead",
  "делай",
  "давай делай",
]);

const NO_PHRASES = new Set([
  "нет",
  "нет спасибо",
  "no",
  "nope",
  "decline",
  "cancel",
  "отмена",
  "отменить",
  "не надо",
  "не нужно",
  "не сейчас",
  "не подтверждаю",
  "no thanks",
]);

const STOP_PHRASES = new Set([
  "stop",
  "стоп",
  "останови",
  "остановись",
  "остановить",
  "прекрати",
  "хватит",
]);

const PAUSE_PHRASES = new Set([
  "pause",
  "пауза",
  "паузу",
  "на паузе",
  "приостанови",
  "приостановись",
  "подожди",
]);

const RESUME_PHRASES = new Set([
  "resume",
  "continue",
  "продолжи",
  "продолжить",
  "продолжай",
  "дальше",
  "давай дальше",
  "продолжаем",
  "поехали",
]);

const STATUS_PHRASES = new Set([
  "status",
  "статус",
  "что сейчас делаешь",
  "что делаешь",
  "что происходит",
  "что там",
  "состояние",
  "progress",
  "what are you doing",
  "whats happening",
  "what is happening",
]);

// Imperative desktop verbs, Latin and Cyrillic, matched as whole words.
const DESKTOP_VERB_PATTERN =
  "открой|открыть|открывай|запусти|запустить|запускай|нажми|нажать|нажмите|кликни|кликнуть|введи|ввести|вводи|напиши\\s+в|выбери|выбрать|выбирай|создай(?:\\s+файл)?|создать|удали|удалить|перейди|перейти|покажи|показать|включи|включить|выключи|выключить|поставь|поставить|переключись|переключиться|переключи|сфокусируйся|прокрути|прокрутить|закрой|закрыть|сохрани|сохранить|скопируй|вставь|вырежь|перетащи|заполни|отправь|купи|оплати|установи|скачай|загрузи|выполни|посчитай|посчитать|вычисли|вычислить|прочитай|прочитать|проверь\\s+почту|сыграй|сыграть|перемести|переместить|read\\s+(?:(?:my|the|recent|new|latest|all)\\s+)*(?:e-?mails?|mail)|check\\s+(?:(?:my|the|recent|new)\\s+)*(?:e-?mails?|mail)|open|launch|start|click|double-click|type|press|run|play|turn\\s+on|turn\\s+off|switch\\s+on|switch\\s+off|enable|disable|close|quit|save|copy|paste|cut|select|scroll|drag|drop|fill|submit|send|install|uninstall|download|upload|delete|remove|buy|pay|set\\s+up|change|switch\\s+to|bring\\s+up|focus|activate|maximize|minimize|toggle|calculate|compute|walk|find|move";

const DESKTOP_VERB_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:${DESKTOP_VERB_PATTERN})(?![\\p{L}\\p{N}_])`,
  "iu",
);

// A desktop verb turns a message into a directive only when it opens a clause
// (start of text or after punctuation), optionally behind one polite filler or
// a let's prefix. A verb inside a question ("How do I open Terminal?") is
// advice, not a task.
const CLAUSE_START_VERB_RE = new RegExp(
  `(?:^|[,;:.!?\\n]\\s*)(?:(?:пожалуйста|please|then|now|next|also|а|и|and|потом|затем|дальше|сначала|теперь|сейчас|давай|давайте|ок|okay|ok|alright|so|ну|так|хорошо|ладно)\\s*,?\\s*)*(?:let['’]?s\\s+)?${DESKTOP_VERB_RE.source}`,
  "iu",
);

const LEADING_INTERROGATIVE_RE =
  /^\s*(?:как|какой|какая|какие|какое|какую|зачем|почему|что|кто|где|когда|куда|откуда|сколько|чем|можно\s+ли|how|what|why|who|where|when|which|can\s+you|could\s+you|would\s+you|will\s+you|do\s+you|does|is\s+it|are\s+there)(?![\p{L}\p{N}_])/iu;

const CONVERSATIONAL_RE =
  /(?<![\p{L}\p{N}_])(?:расскажи|расскажите|привет|здравствуй|здравствуйте|добрый\s+день|доброе\s+утро|как\s+дела|как\s+ты|что\s+такое|кто\s+такой|кто\s+такая|почему|зачем|объясни|объясните|что\s+думаешь|как\s+считаешь|помоги\s+понять|what|how|why|who|when|where|which|tell\s+me|explain|hello|hi|hey|how\s+are\s+you|what's|whats|can\s+you|do\s+you|thoughts|opinion)(?![\p{L}\p{N}_])/iu;

// Machine/screen context names a computer surface; a bare app-name mention
// ("I use Telegram every day") is conversation and never launches a goal.
const MACHINE_CONTEXT_RE =
  /(?<![\p{L}\p{N}_])(?:на\s+этом\s+компьютере|на\s+экране|on\s+this\s+computer|on\s+screen|on\s+the\s+screen|in\s+the\s+window|в\s+окне)(?![\p{L}\p{N}_])/iu;

const APP_NAME_RE =
  /(?<![\p{L}\p{N}_])(?:safari|finder|calculator|калькулятор|terminal|терминал|settings|настройки|telegram|телеграм|chrome|firefox|vs\s*code|vscode|dustbox|steam|spotify|notes|заметки|mail|почта|calendar|календарь|slack|discord|word|excel)(?![\p{L}\p{N}_])/iu;

// Screen questions ask about the visible screen or window and stay in the chat
// lane; the phrases anchor on screen/window words so "what's on TV tonight"
// never matches.
const SCREEN_QUESTION_RE = new RegExp(
  [
    "(?<![\\p{L}\\p{N}_])что(?:\\s+(?:сейчас|там|у\\s+тебя|ты\\s+видишь|видишь))*\\s+(?:на\\s+экране|в\\s+окне|на\\s+мониторе)(?![\\p{L}\\p{N}_])",
    "(?<![\\p{L}\\p{N}_])что(?:\\s+(?:сейчас|там))*\\s+(?:открыто|видно)\\s+(?:на\\s+экране|в\\s+окне|на\\s+мониторе)(?![\\p{L}\\p{N}_])",
    "(?<![\\p{L}\\p{N}_])(?:какое|какая|какие|какой)\\s+(?:окно|окна|окон|программа|программы|приложение|приложения|приложений)\\s+(?:открыт[аоы]?|запущен[аоы]?)(?![\\p{L}\\p{N}_])",
    "(?<![\\p{L}\\p{N}_])что\\s+за\\s+окно(?![\\p{L}\\p{N}_])",
    "(?<![\\p{L}\\p{N}_])(?:прочитай|прочти|посмотри|глянь)\\s*,?\\s*(?:что\\s+)?(?:на\\s+экране|в\\s+окне|экран)(?![\\p{L}\\p{N}_])",
    "(?<![\\p{L}\\p{N}_])(?:what's|whats|what)(?:\\s+is)?\\s+(?:currently\\s+)?on\\s+(?:my\\s+|the\\s+)?screen(?![\\p{L}\\p{N}_])",
    "(?<![\\p{L}\\p{N}_])what\\s+do\\s+you\\s+see\\s+on\\s+(?:my\\s+|the\\s+)?screen(?![\\p{L}\\p{N}_])",
    "(?<![\\p{L}\\p{N}_])what\\s+(?:window|app|application|program)\\s+is\\s+open(?![\\p{L}\\p{N}_])",
    "(?<![\\p{L}\\p{N}_])which\\s+(?:windows|apps|app|applications|programs)\\s+are\\s+open(?![\\p{L}\\p{N}_])",
    "(?<![\\p{L}\\p{N}_])what\\s+is\\s+open\\s+on\\s+(?:my\\s+|the\\s+)?screen(?![\\p{L}\\p{N}_])",
    "(?<![\\p{L}\\p{N}_])(?:read|look\\s+at)\\s+(?:my\\s+|the\\s+)?screen(?![\\p{L}\\p{N}_])",
    `(?<![\\p{L}\\p{N}_])what(?:'s|\\s+is)\\s+(?:in|on)\\s+(?:the\\s+|my\\s+)?(?:${APP_NAME_RE.source}\\s+)?(?:window|screen)(?![\\p{L}\\p{N}_])`,
  ].join("|"),
  "iu",
);

const SHORT_FOLLOWUP_RE =
  /^\s*(?:(?:теперь|потом|затем|дальше|нажми|кликни|введи|выбери|переключи|прокрути|now|then|next|also|and|click|press|type|select)(?![\p{L}\p{N}_]))/iu;

const DEFAULT_PERCEIVE_SCREEN_TIMEOUT_MS = 4500;
const SCREEN_SUMMARY_MAX_CHARS = 1200;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const SAFE_SCREEN_REASON_RE = /^[a-z][a-z0-9_]{0,63}$/;

function cleanScreenText(value, maxChars = SCREEN_SUMMARY_MAX_CHARS) {
  return String(value ?? "")
    .replace(CONTROL_CHARS_RE, " ")
    .replace(/\r\n?/g, "\n")
    .replace(/Screen observation (?:BEGIN|END)/gi, "Screen observation")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim()
    .slice(0, maxChars);
}

function screenField(value, maxChars = 200) {
  return cleanScreenText(value, maxChars).replace(/\s+/g, " ").trim();
}

function safeScreenReason(reason) {
  const value = typeof reason === "string" ? reason.trim().toLowerCase() : "";
  return SAFE_SCREEN_REASON_RE.test(value) ? value : "perceive_unavailable";
}

function normalizeCapturedAt(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  const text = screenField(value, 40);
  return text || null;
}

function mapPerceiveError(err) {
  const code =
    typeof err?.code === "string" ? err.code.trim().toLowerCase() : "";
  const message = String(err?.message ?? "").toLowerCase();
  if (
    code.includes("not_granted") ||
    code.includes("permission") ||
    message.includes("not granted") ||
    message.includes("permission")
  ) {
    return "permission_missing";
  }
  if (
    code === "app_not_allowed" ||
    code === "no_frontmost_app" ||
    message.includes("loginwindow") ||
    message.includes("screensaver") ||
    message.includes("screen is locked") ||
    message.includes("locked screen")
  ) {
    return "screen_locked";
  }
  return "perceive_unavailable";
}

/**
 * Pure projection of a perception result into the compact screen context the
 * chat brain consumes. Accepts a raw { state, frame } from perceiveLive, a
 * bare buildState state, or an already-compact { ok, app, windowTitle,
 * capturedAt, summary } object. Never throws and never carries a raw error
 * message: only short safe reason codes leave this function.
 */
export function summarizeScreenState(raw) {
  if (!isObject(raw)) return { ok: false, reason: "perceive_unavailable" };
  if (raw.ok === false || raw.available === false) {
    return { ok: false, reason: safeScreenReason(raw.reason) };
  }
  const state = isObject(raw.state)
    ? raw.state
    : Array.isArray(raw.elements) || typeof raw.window_title === "string"
      ? raw
      : null;
  if (state) {
    const app = screenField(state.app, 200);
    const windowTitle = screenField(
      state.window_title ?? state.windowTitle,
      200,
    );
    const capturedAt = normalizeCapturedAt(
      raw.capturedAt ?? raw.frame?.capturedAt ?? state.capturedAt,
    );
    const lines = [
      `App: ${app || "unknown"}; Window: ${windowTitle || "unknown"}.`,
    ];
    const focused = isObject(state.focused) ? state.focused : null;
    if (focused) {
      const role = screenField(focused.role, 40);
      const label = screenField(focused.label, 160);
      const value =
        typeof focused.value === "string" && focused.value.trim()
          ? screenField(focused.value, 160)
          : "";
      lines.push(
        `Focused: ${role || "element"} "${label}"${value ? ` value="${value}"` : ""}.`,
      );
    }
    if (typeof state.status === "string" && state.status.trim()) {
      lines.push(`Status: ${screenField(state.status, 200)}.`);
    }
    const elements = Array.isArray(state.elements) ? state.elements : [];
    const totalNumber = Number(state.elements_total);
    const total = Number.isFinite(totalNumber)
      ? Math.trunc(totalNumber)
      : elements.length;
    lines.push(
      `Elements: ${total}${state.truncated === true ? " (truncated)" : ""}; showing ${elements.length}.`,
    );
    for (const el of elements) {
      if (!isObject(el)) continue;
      const id = screenField(el.id, 16) || "?";
      const role = screenField(el.role, 40) || "text";
      const label = screenField(el.label, 160);
      const flags = [];
      if (typeof el.value === "string" && el.value.trim()) {
        flags.push(`value="${screenField(el.value, 160)}"`);
      }
      if (el.checked === true) flags.push("checked");
      else if (el.checked === false) flags.push("unchecked");
      if (el.dangerous === true) flags.push("dangerous");
      lines.push(
        `- ${id}: ${role} "${label}"${flags.length ? ` ${flags.join(" ")}` : ""}`,
      );
    }
    return {
      ok: true,
      app,
      windowTitle,
      capturedAt,
      summary: cleanScreenText(lines.join("\n"), SCREEN_SUMMARY_MAX_CHARS),
    };
  }
  if (typeof raw.summary === "string") {
    return {
      ok: true,
      app: screenField(raw.app, 200),
      windowTitle: screenField(raw.windowTitle ?? raw.window, 200),
      capturedAt: normalizeCapturedAt(raw.capturedAt),
      summary: cleanScreenText(raw.summary, SCREEN_SUMMARY_MAX_CHARS),
    };
  }
  return { ok: false, reason: "perceive_unavailable" };
}

/**
 * True when the text asks what is currently visible on the screen or in a
 * window. Imperative desktop tasks ("Open Safari and read the screen") are
 * not screen questions: the task itself runs perception.
 */
export function needsScreenContext(text) {
  const body = String(text ?? "").trim();
  if (!body) return false;
  // A bare screen-reading imperative ("Прочитай экран") is a screen question,
  // not a desktop task, even though its verb also opens a task clause.
  if (
    /^(?:прочитай(?:те)?|прочти|посмотри(?:те)?|глянь)\s*,?\s*(?:что\s+)?(?:на\s+экране|в\s+окне|экран)\s*[?.!]*$/iu.test(
      body,
    )
  ) {
    return true;
  }
  if (CLAUSE_START_VERB_RE.test(body)) return false;
  return SCREEN_QUESTION_RE.test(body);
}

function isQuestionForm(body) {
  return /\?\s*$/u.test(body) || LEADING_INTERROGATIVE_RE.test(body);
}

/**
 * Pure text classifier. Precedence: empty; screen questions (chat); a desktop
 * verb opening a clause (desktop); questions and conversation (chat); machine
 * context fragments (desktop); everything else, including bare app-name
 * mentions, is chat.
 */
export function classifyTextInput(text) {
  const body = String(text ?? "").trim();
  if (!body) return "empty";
  if (needsScreenContext(body)) return "chat";
  if (CLAUSE_START_VERB_RE.test(body)) return "desktop";
  if (isQuestionForm(body) || CONVERSATIONAL_RE.test(body)) return "chat";
  if (MACHINE_CONTEXT_RE.test(body)) return "desktop";
  return "chat";
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizePhrase(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}\s+]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function resolveLocale(locale, text) {
  const value = String(locale ?? "auto").toLowerCase();
  if (value.startsWith("ru")) return "ru";
  if (value.startsWith("en")) return "en";
  return /[\u0400-\u04FF]/u.test(String(text ?? "")) ? "ru" : "en";
}

function talk(locale, en, ru) {
  return locale === "ru" ? ru : en;
}

function refusalText(reason, locale) {
  if (reason === "live_disabled") {
    return talk(
      locale,
      "Live desktop control is disabled. Enable live mode in the controller config before starting a goal.",
      "Живое управление рабочим столом отключено. Включите live-режим в конфигурации контроллера, чтобы запускать цели.",
    );
  }
  if (reason === "queue_full") {
    return talk(
      locale,
      "The goal queue is full. Wait for the running goal to finish or stop it first.",
      "Очередь целей переполнена. Дождитесь завершения текущей цели или остановите её.",
    );
  }
  if (reason === "no_active_run") {
    return talk(
      locale,
      "Nothing is running right now.",
      "Сейчас ничего не запущено.",
    );
  }
  if (reason === "text_required") {
    return talk(locale, "A goal needs some text.", "Для цели нужен текст.");
  }
  if (reason === "invalid_mode") {
    return talk(
      locale,
      "That control mode is not supported.",
      "Этот режим управления не поддерживается.",
    );
  }
  if (reason === "steer_unsupported") {
    return talk(
      locale,
      "The running session cannot accept steering.",
      "Текущая сессия не принимает уточнения.",
    );
  }
  if (reason === "session_start_failed") {
    return talk(
      locale,
      "The session failed to start.",
      "Не удалось запустить сессию.",
    );
  }
  return talk(
    locale,
    `The controller refused the request (${reason || "unknown"}).`,
    `Контроллер отклонил запрос (${reason || "неизвестно"}).`,
  );
}

function confirmRefusalText(reason, locale) {
  if (reason === "no_pending_confirmation") {
    return talk(
      locale,
      "There is no pending confirmation.",
      "Сейчас нет ожидающего подтверждения.",
    );
  }
  if (reason === "confirmation_expired") {
    return talk(
      locale,
      "The confirmation has expired.",
      "Подтверждение истекло.",
    );
  }
  if (reason === "already_answered") {
    return talk(
      locale,
      "That confirmation was already answered.",
      "На это подтверждение уже ответили.",
    );
  }
  if (reason === "confirmation_mismatch") {
    return talk(
      locale,
      "The confirmation does not match the pending request.",
      "Подтверждение не совпадает с текущим запросом.",
    );
  }
  return talk(
    locale,
    "The confirmation could not be accepted.",
    "Подтверждение не принято.",
  );
}

function deepLinkHint() {
  try {
    return join(dirname(fileURLToPath(import.meta.url)), "cli.mjs");
  } catch {
    return "packages/contrib/controller/cli.mjs";
  }
}

/** Build a route result from the supervisor's { status, body } answer. */
function goalReply(result, text, locale) {
  const body = isObject(result?.body) ? result.body : {};
  const status = Number.isInteger(result?.status) ? result.status : 409;
  const accepted = body.accepted === true;
  const queued = body.queued === true;
  if (accepted && queued) {
    const position = Number.isInteger(body.position) ? body.position : null;
    return {
      ok: true,
      kind: "goal",
      status,
      text:
        position !== null
          ? talk(
              locale,
              `Queued at position ${position}: ${text}`,
              `В очереди (позиция ${position}): ${text}`,
            )
          : talk(locale, `Queued: ${text}`, `В очереди: ${text}`),
      goal: { accepted: true, queued: true, position, runId: null },
    };
  }
  if (accepted) {
    const runId = typeof body.runId === "string" ? body.runId : null;
    return {
      ok: true,
      kind: "goal",
      status,
      text: talk(locale, `Starting: ${text}`, `Запускаю: ${text}`),
      goal: { accepted: true, queued: false, runId },
    };
  }
  const reason = typeof body.reason === "string" ? body.reason : null;
  return {
    ok: false,
    kind: "goal",
    status,
    text: refusalText(reason, locale),
    goal: { accepted: false, queued: false, reason },
  };
}

function steerReply(result, text, locale) {
  const body = isObject(result?.body) ? result.body : {};
  const status = Number.isInteger(result?.status) ? result.status : 409;
  if (body.accepted === true) {
    return {
      ok: true,
      kind: "steer",
      status,
      text: talk(locale, `Steered: ${text}`, `Уточнение принято: ${text}`),
      goal: {
        mode: "steer",
        accepted: true,
        runId: typeof body.runId === "string" ? body.runId : null,
      },
    };
  }
  const reason = typeof body.reason === "string" ? body.reason : null;
  return {
    ok: false,
    kind: "steer",
    status,
    text: refusalText(reason, locale),
    goal: { mode: "steer", accepted: false, reason },
  };
}

function controlReply(mode, result, locale) {
  const body = isObject(result?.body) ? result.body : {};
  const status = Number.isInteger(result?.status) ? result.status : 409;
  if (body.accepted === true) {
    const text =
      mode === "stop"
        ? talk(
            locale,
            "Stopping the current run.",
            "Останавливаю текущий запуск.",
          )
        : mode === "pause"
          ? talk(locale, "Paused.", "Пауза.")
          : talk(locale, "Resumed.", "Продолжаю.");
    return { ok: true, kind: "control", status, text };
  }
  const reason = typeof body.reason === "string" ? body.reason : null;
  return {
    ok: false,
    kind: "control",
    status,
    text: refusalText(reason, locale),
  };
}

function describeGoalStatus(goalStatus) {
  if (!isObject(goalStatus)) return "no active goal.";
  const active = goalStatus.activeRun ?? goalStatus.active ?? null;
  const queue = Array.isArray(goalStatus.queue) ? goalStatus.queue : [];
  if (!isObject(active)) {
    return queue.length > 0
      ? `no active run; ${queue.length} goal(s) queued.`
      : "no active run.";
  }
  const parts = [
    `active goal "${String(active.goal ?? "")}"`,
    `status ${String(active.status ?? "running")}`,
  ];
  if (active.paused === true) parts.push("paused");
  if (Number.isInteger(active.steps)) parts.push(`steps ${active.steps}`);
  if (active.lastAction) parts.push(`last action ${active.lastAction}`);
  if (queue.length > 0) parts.push(`queue ${queue.length}`);
  return `${parts.join(", ")}.`;
}

function statusText(supervisor, locale) {
  let active = null;
  let queue = [];
  try {
    active =
      typeof supervisor?.activeRunSnapshot === "function"
        ? supervisor.activeRunSnapshot()
        : null;
  } catch {
    active = null;
  }
  try {
    queue =
      typeof supervisor?.queueSnapshot === "function"
        ? supervisor.queueSnapshot()
        : [];
  } catch {
    queue = [];
  }
  if (!isObject(active)) {
    if (Array.isArray(queue) && queue.length > 0) {
      return talk(
        locale,
        `Nothing is running right now. Queue: ${queue.length} goal(s).`,
        `Сейчас ничего не запущено. В очереди: ${queue.length}.`,
      );
    }
    return talk(
      locale,
      "Nothing is running right now.",
      "Сейчас ничего не запущено.",
    );
  }
  const bits = [];
  bits.push(
    talk(
      locale,
      `Running: ${String(active.goal ?? "")}`,
      `Выполняется: ${String(active.goal ?? "")}`,
    ),
  );
  bits.push(
    active.paused === true
      ? talk(locale, "paused", "на паузе")
      : String(active.status ?? "running"),
  );
  if (Number.isInteger(active.steps)) {
    bits.push(talk(locale, `steps ${active.steps}`, `шагов ${active.steps}`));
  }
  if (active.lastAction) {
    bits.push(
      talk(
        locale,
        `last action ${active.lastAction}`,
        `последнее действие ${active.lastAction}`,
      ),
    );
  }
  if (Array.isArray(queue) && queue.length > 0) {
    bits.push(
      talk(locale, `queue ${queue.length}`, `в очереди ${queue.length}`),
    );
  }
  return `${bits.join(", ")}.`;
}

function fallbackScreenNote(screenContext) {
  if (!isObject(screenContext)) return "";
  if (screenContext.ok === false || screenContext.available === false) {
    return `Screen observation: unavailable (reason: ${safeScreenReason(screenContext.reason)}).`;
  }
  const summary = cleanScreenText(
    screenContext.summary,
    SCREEN_SUMMARY_MAX_CHARS,
  );
  if (!summary) return "";
  return `Screen observation (read-only snapshot):\n${summary}`;
}

function buildChatMessages({
  systemPrompt,
  goalStatus,
  history,
  text,
  pendingConfirm = false,
  screenContext = null,
}) {
  const messages = [{ role: "system", content: systemPrompt }];
  const statusLine = describeGoalStatus(goalStatus);
  const statusParts = [`Controller goal status: ${statusLine}`];
  if (pendingConfirm === true) statusParts.push("Pending confirmation: true.");
  const screenNote = fallbackScreenNote(screenContext);
  if (screenNote) statusParts.push(screenNote);
  messages.push({
    role: "system",
    content: statusParts.join("\n"),
  });
  const turns = Array.isArray(history) ? history.slice(-16) : [];
  for (const turn of turns) {
    if (!isObject(turn)) continue;
    if (turn.role !== "user" && turn.role !== "assistant") continue;
    const content = String(turn.content ?? "").trim();
    if (!content) continue;
    messages.push({ role: turn.role, content: content.slice(0, 2000) });
  }
  messages.push({ role: "user", content: String(text ?? "") });
  return messages;
}

function createFallbackChatAnswerer({
  env = process.env,
  fetchImpl = globalThis.fetch,
  callChat = null,
  baseUrl,
  model,
  keyEnvs,
  maxTokens,
  timeoutMs,
  temperature,
  systemPrompt,
  zshenvText,
} = {}) {
  const options = {
    baseUrl: baseUrl ?? DEFAULT_CHAT_OPTIONS.baseUrl,
    model: model ?? DEFAULT_CHAT_OPTIONS.model,
    keyEnvs: keyEnvs ?? DEFAULT_CHAT_OPTIONS.keyEnvs,
    maxTokens: maxTokens ?? DEFAULT_CHAT_OPTIONS.maxTokens,
    timeoutMs: timeoutMs ?? DEFAULT_CHAT_OPTIONS.timeoutMs,
    temperature: temperature ?? DEFAULT_CHAT_OPTIONS.temperature,
  };
  const prompt = systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
  return async ({
    text,
    history = [],
    goalStatus = null,
    pendingConfirm = false,
    screenContext = null,
  } = {}) => {
    const locale = resolveLocale("auto", text);
    try {
      const resolved = resolveApiKey({
        names: options.keyEnvs,
        env,
        ...(zshenvText !== undefined ? { zshenvText } : {}),
      });
      const key = resolved?.key ?? null;
      if (!key) {
        return {
          ok: false,
          reason: "no_key",
          text: talk(
            locale,
            "I cannot reach the chat model: no API key is configured.",
            "Не могу обратиться к модели чата: не настроен API-ключ.",
          ),
        };
      }
      const messages = buildChatMessages({
        systemPrompt: prompt,
        goalStatus,
        history,
        text,
        pendingConfirm,
        screenContext,
      });
      const params = {
        model: options.model,
        messages,
        temperature: options.temperature,
        maxTokens: options.maxTokens,
      };
      const transport = {
        baseUrl: options.baseUrl,
        key,
        timeoutMs: options.timeoutMs,
        fetchImpl,
      };
      let content = "";
      if (typeof callChat === "function") {
        const result = await callChat(params, transport);
        content = result?.content ?? result?.reply ?? result?.text ?? "";
      } else {
        const result = await chatCompletion(params, transport);
        content = result?.content ?? "";
      }
      const reply = String(content ?? "").trim();
      if (!reply) {
        return {
          ok: false,
          reason: "empty_reply",
          text: talk(
            locale,
            "The chat model returned an empty reply.",
            "Модель чата вернула пустой ответ.",
          ),
        };
      }
      return { ok: true, text: reply };
    } catch (err) {
      if (String(env?.JEV_CONTROLLER_DEBUG_CHAT ?? "") === "1") {
        console.error(err);
      }
      return {
        ok: false,
        reason: "error",
        text: talk(
          locale,
          "The chat model is unavailable right now.",
          "Модель чата сейчас недоступна.",
        ),
      };
    }
  };
}

async function createDefaultChatAnswerer(rawOptions = {}) {
  const options = isObject(rawOptions) ? { ...rawOptions } : {};
  try {
    const mod = await import("./chat-brain.mjs");
    if (mod && typeof mod.createChatBrain === "function") {
      const defined = {};
      for (const key of Object.keys(options)) {
        if (options[key] !== undefined && options[key] !== null) {
          defined[key] = options[key];
        }
      }
      return mod.createChatBrain(defined);
    }
  } catch {
    // chat-brain.mjs is an optional sibling; the direct chatCompletion path
    // below keeps text chat working when it is absent.
  }
  return createFallbackChatAnswerer(options);
}

/**
 * Create one controller-side conversational router. `handle` serializes turns
 * on a promise chain so history order matches arrival order; `history` and
 * `snapshot` read the bounded transcript without mutating it.
 */
export function createConversation({
  supervisor,
  chatAnswer = null,
  chatDecider = null,
  answerConfirmFn = null,
  stateDir,
  now = Date.now,
  maxHistory = DEFAULT_MAX_HISTORY,
  locale = "auto",
  maxChars = MAX_INPUT_CHARS,
  onMessage = null,
  env = process.env,
  fetchImpl = null,
  callChat = null,
  baseUrl,
  model,
  keyEnvs,
  maxTokens,
  timeoutMs,
  temperature,
  systemPrompt,
  zshenvText,
  chatOptions = null,
  perceiveScreen = null,
  perceiveScreenTimeoutMs = null,
  config = null,
  configPath = null,
} = {}) {
  const clock = typeof now === "function" ? () => now() : () => Date.now();
  const historyLimit =
    Number.isInteger(maxHistory) && maxHistory > 0
      ? maxHistory
      : DEFAULT_MAX_HISTORY;
  const inputLimit =
    Number.isInteger(maxChars) && maxChars > 0 ? maxChars : MAX_INPUT_CHARS;
  const defaultLocale = locale;
  const stateDirectory =
    typeof stateDir === "string" && stateDir.trim() ? resolve(stateDir) : null;
  const messages = [];
  let nextMessageId = 1;
  let chain = Promise.resolve();
  let defaultAnswererPromise = null;
  let defaultDeciderPromise = null;
  const hasInjectedChatAnswer =
    typeof chatAnswer === "function" && chatAnswer.__braidChatBrain !== true;

  const defaultChatOptions = {
    env,
    ...(typeof fetchImpl === "function" ? { fetchImpl } : {}),
    ...(typeof callChat === "function" ? { callChat } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(keyEnvs !== undefined ? { keyEnvs } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    ...(zshenvText !== undefined ? { zshenvText } : {}),
    ...(isObject(chatOptions) ? chatOptions : {}),
  };

  const screenTimeoutMs =
    Number.isFinite(Number(perceiveScreenTimeoutMs)) &&
    Number(perceiveScreenTimeoutMs) > 0
      ? Math.trunc(Number(perceiveScreenTimeoutMs))
      : DEFAULT_PERCEIVE_SCREEN_TIMEOUT_MS;
  const SCREEN_TIMEOUT = Symbol("perceive-screen-timeout");
  const injectedScreenSource =
    typeof perceiveScreen === "function"
      ? perceiveScreen
      : isObject(perceiveScreen)
        ? () => perceiveScreen
        : null;

  function resolveScreenConfig() {
    if (isObject(config)) return config;
    try {
      const loaded = loadConfig({
        env,
        ...(typeof configPath === "string" && configPath.trim()
          ? { configPath }
          : {}),
      });
      return isObject(loaded?.config) ? loaded.config : null;
    } catch {
      return null;
    }
  }

  // Read-only screen observation: the default path checks the live config
  // before importing adapters, so a non-live config spawns no helper process.
  async function defaultPerceiveScreen() {
    const resolvedConfig = resolveScreenConfig();
    if (!isObject(resolvedConfig) || resolvedConfig.live?.enabled !== true) {
      return { ok: false, reason: "live_disabled" };
    }
    try {
      const adapters = await import("./adapters.mjs");
      if (typeof adapters?.perceiveLive !== "function") {
        return { ok: false, reason: "perceive_unavailable" };
      }
      const live = resolvedConfig.live ?? {};
      const capture = adapters.createCaptureAdapter({
        maxEdge: live.captureMaxEdge,
        jpegQuality: live.jpegQuality,
      });
      const captureStatus = capture.status();
      if (!captureStatus?.screenRecording) {
        return { ok: false, reason: "permission_missing" };
      }
      const ax = adapters.createAxAdapter({
        maxDepth: live.axMaxDepth,
        maxNodes: live.axMaxNodes,
      });
      const axStatus = ax.status();
      if (!axStatus?.accessibilityTrusted) {
        return { ok: false, reason: "permission_missing" };
      }
      const capturedAt = clock();
      const raw = await Promise.resolve(
        adapters.perceiveLive({
          capture,
          ax,
          ocrFallbackBelow: live.ocrFallbackBelow,
          caps: resolvedConfig.caps,
          languages: resolvedConfig.ocr?.languages,
          fast: true,
          seq: 0,
        }),
      );
      return summarizeScreenState({
        ...(isObject(raw) ? raw : {}),
        capturedAt,
      });
    } catch (err) {
      return { ok: false, reason: mapPerceiveError(err) };
    }
  }

  async function runScreenPerceive() {
    const producer = injectedScreenSource ?? defaultPerceiveScreen;
    let timer = null;
    try {
      const work = Promise.resolve().then(() => producer());
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(SCREEN_TIMEOUT), screenTimeoutMs);
      });
      const value = await Promise.race([work, timeout]);
      if (value === SCREEN_TIMEOUT) {
        return { ok: false, reason: "perceive_timeout" };
      }
      if (!isObject(value)) {
        return { ok: false, reason: "perceive_unavailable" };
      }
      if (value.ok === false) {
        return { ok: false, reason: safeScreenReason(value.reason) };
      }
      if (value.available === false) {
        return { ok: false, reason: "perceive_unavailable" };
      }
      return summarizeScreenState(value);
    } catch {
      return {
        ok: false,
        reason:
          producer === defaultPerceiveScreen
            ? "perceive_unavailable"
            : "perceive_failed",
      };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  function appendMessage({ role, kind, text, mode }) {
    const record = {
      id: `m${nextMessageId++}`,
      role,
      kind,
      text: String(text ?? ""),
      at: clock(),
    };
    if (mode !== undefined) record.mode = mode;
    messages.push(record);
    while (messages.length > historyLimit) messages.shift();
    if (typeof onMessage === "function") {
      try {
        onMessage({ ...record });
      } catch {
        // A listener failure must not break the conversation turn.
      }
    }
    return { ...record };
  }

  function history({ limit } = {}) {
    const list = Array.isArray(messages) ? messages : [];
    const count =
      Number.isInteger(limit) && limit > 0
        ? Math.min(limit, list.length)
        : list.length;
    return list.slice(list.length - count).map((message) => ({ ...message }));
  }

  function activeRunSnapshot() {
    try {
      return typeof supervisor?.activeRunSnapshot === "function"
        ? supervisor.activeRunSnapshot()
        : null;
    } catch {
      return null;
    }
  }

  function queueSnapshot() {
    try {
      const value =
        typeof supervisor?.queueSnapshot === "function"
          ? supervisor.queueSnapshot()
          : [];
      return Array.isArray(value) ? value : [];
    } catch {
      return [];
    }
  }

  function lastRunSnapshot() {
    try {
      return typeof supervisor?.lastRunSnapshot === "function"
        ? supervisor.lastRunSnapshot()
        : null;
    } catch {
      return null;
    }
  }

  function goalStatus() {
    return {
      activeRun: activeRunSnapshot(),
      queue: queueSnapshot(),
      lastRun: lastRunSnapshot(),
    };
  }

  function snapshot() {
    return {
      messages: history({ limit: 20 }),
      activeSession: { activeRun: activeRunSnapshot(), queue: queueSnapshot() },
    };
  }

  async function callSupervisor(body) {
    const submit =
      typeof supervisor?.submitGoal === "function"
        ? supervisor.submitGoal.bind(supervisor)
        : typeof supervisor?.submit === "function"
          ? supervisor.submit.bind(supervisor)
          : null;
    if (!submit) {
      return {
        status: 500,
        body: { accepted: false, reason: "no_supervisor" },
      };
    }
    try {
      const result = await submit({ ...body, source: body.source ?? "chat" });
      if (!isObject(result)) {
        return {
          status: 500,
          body: { accepted: false, reason: "session_start_failed" },
        };
      }
      return result;
    } catch (err) {
      return {
        status: 409,
        body: {
          accepted: false,
          reason:
            typeof err?.reason === "string" && err.reason
              ? err.reason
              : "session_start_failed",
        },
      };
    }
  }

  async function submitNew(text, activeLocale) {
    const result = await callSupervisor({ text, mode: "new" });
    return goalReply(result, text, activeLocale);
  }

  async function submitSteer(text, activeLocale) {
    const result = await callSupervisor({ text, mode: "steer" });
    return steerReply(result, text, activeLocale);
  }

  async function submitControl(mode, activeLocale) {
    const result = await callSupervisor({ mode });
    return controlReply(mode, result, activeLocale);
  }

  async function handleConfirm(ok, activeLocale) {
    let pending = null;
    if (stateDirectory) {
      try {
        pending = readPending(stateDirectory);
      } catch {
        pending = null;
      }
    }
    if (!isObject(pending)) {
      return {
        ok: false,
        kind: "confirm",
        status: 409,
        text: confirmRefusalText("no_pending_confirmation", activeLocale),
      };
    }
    let result;
    try {
      const confirmId = pending.confirmId;
      result =
        typeof answerConfirmFn === "function"
          ? await answerConfirmFn(stateDirectory, {
              confirmId,
              ok,
              now: clock(),
            })
          : answerConfirm(stateDirectory, {
              confirmId,
              ok,
              now: clock(),
            });
    } catch {
      result = null;
    }
    const confirmId =
      typeof pending.confirmId === "string" ? pending.confirmId : undefined;
    if (result && result.refused === true) {
      return {
        ok: false,
        kind: "confirm",
        status: 409,
        confirmId,
        text: confirmRefusalText(result.reason, activeLocale),
      };
    }
    const written =
      isObject(result) &&
      result.refused !== true &&
      typeof result.confirmId === "string";
    if (!written) {
      return {
        ok: false,
        kind: "confirm",
        status: 409,
        confirmId,
        text: confirmRefusalText("invalid_answer", activeLocale),
      };
    }
    return {
      ok: true,
      kind: "confirm",
      confirmId,
      text: ok
        ? talk(activeLocale, "Confirmed.", "Подтверждено.")
        : talk(activeLocale, "Declined.", "Отклонено."),
    };
  }

  function pendingConfirmation() {
    if (!stateDirectory) return null;
    try {
      const pending = readPending(stateDirectory);
      if (!isObject(pending)) return null;
      if (isPendingExpired(pending, clock())) return null;
      return pending;
    } catch {
      return null;
    }
  }

  async function resolveAnswerer() {
    if (typeof chatAnswer === "function") return chatAnswer;
    if (!defaultAnswererPromise) {
      defaultAnswererPromise = createDefaultChatAnswerer(defaultChatOptions);
    }
    return await defaultAnswererPromise;
  }

  async function resolveDecider() {
    if (typeof chatDecider === "function") return chatDecider;
    if (!defaultDeciderPromise) {
      defaultDeciderPromise = (async () => {
        try {
          const mod = await import("./chat-brain.mjs");
          if (mod && typeof mod.createChatDecider === "function") {
            const options = {
              env,
              ...(typeof fetchImpl === "function" ? { fetchImpl } : {}),
              ...(typeof callChat === "function" ? { callChat } : {}),
              ...(baseUrl !== undefined ? { baseUrl } : {}),
              ...(model !== undefined ? { model } : {}),
              ...(keyEnvs !== undefined ? { keyEnvs } : {}),
              ...(maxTokens !== undefined ? { maxTokens } : {}),
              ...(timeoutMs !== undefined ? { timeoutMs } : {}),
              ...(temperature !== undefined ? { temperature } : {}),
            };
            return mod.createChatDecider(options);
          }
        } catch {
          // chat-brain.mjs is an optional sibling; the legacy chat path below
          // stays available when the structured decider cannot load.
        }
        return null;
      })();
    }
    return await defaultDeciderPromise;
  }

  function priorChatHistory() {
    return messages
      .filter(
        (message) => message.role === "user" || message.role === "assistant",
      )
      .slice(-20)
      .map((message) => ({ role: message.role, content: message.text }));
  }

  async function runChat(text, activeLocale, { readScreen = true } = {}) {
    const prior = priorChatHistory();
    // Screen context is read-only perception for screen questions only; the
    // key is omitted when unused so chat answers keep their original shape.
    const screenContext =
      readScreen && needsScreenContext(text) ? await runScreenPerceive() : null;
    let answer = null;
    try {
      const answerer = await resolveAnswerer();
      answer = await answerer({
        text,
        history: prior,
        goalStatus: goalStatus(),
        locale: activeLocale,
        pendingConfirm: Boolean(pendingConfirmation()),
        ...(screenContext !== null ? { screenContext } : {}),
      });
    } catch (err) {
      if (String(env?.JEV_CONTROLLER_DEBUG_CHAT ?? "") === "1") {
        console.error(err);
      }
      answer = null;
    }
    let replyText =
      isObject(answer) && typeof answer.text === "string"
        ? answer.text.trim()
        : "";
    if (
      typeof chatAnswer !== "function" &&
      isObject(answer) &&
      answer.ok === false &&
      answer.reason === "missing_key"
    ) {
      replyText = talk(
        activeLocale,
        "I cannot reach the chat model: no API key is configured.",
        "Не могу обратиться к модели чата: не настроен API-ключ.",
      );
    }
    if (!replyText) {
      replyText = talk(
        activeLocale,
        "I could not get an answer from the model right now.",
        "Сейчас не удалось получить ответ от модели.",
      );
    }
    return { ok: true, kind: "reply", text: replyText };
  }

  function deciderFailureReply(activeLocale) {
    return {
      ok: true,
      kind: "reply",
      text: talk(
        activeLocale,
        "I could not safely classify that request. Please rephrase it.",
        "Не удалось безопасно разобрать запрос. Переформулируйте его.",
      ),
    };
  }

  async function runDecider(text, activeLocale) {
    const decider = await resolveDecider();
    if (typeof decider !== "function") return null;
    const screenContext = needsScreenContext(text)
      ? await runScreenPerceive()
      : null;
    const pending = pendingConfirmation();
    let decision = null;
    try {
      decision = await decider({
        text,
        history: priorChatHistory(),
        goalStatus: { ...goalStatus(), pendingConfirm: Boolean(pending) },
        pendingConfirm: Boolean(pending),
        locale: activeLocale,
        ...(screenContext !== null ? { screenContext } : {}),
      });
    } catch (err) {
      if (String(env?.JEV_CONTROLLER_DEBUG_CHAT ?? "") === "1") {
        console.error(err);
      }
      decision = null;
    }
    if (!isObject(decision) || decision.ok === false) {
      return deciderFailureReply(activeLocale);
    }
    const action =
      typeof decision.action === "string"
        ? decision.action.trim().toLowerCase()
        : "";
    if (action === "chat") {
      const replyText =
        typeof decision.text === "string" ? decision.text.trim() : "";
      return {
        ok: true,
        kind: "reply",
        text:
          replyText ||
          talk(
            activeLocale,
            "I could not get an answer from the model right now.",
            "Сейчас не удалось получить ответ от модели.",
          ),
      };
    }
    if (action === "goal.new" || action === "goal.steer") {
      const goalText = String(decision.goal || text)
        .trim()
        .slice(0, inputLimit);
      if (!goalText) return deciderFailureReply(activeLocale);
      if (action === "goal.new") {
        const result = await callSupervisor({ text: goalText, mode: "new" });
        return goalReply(result, goalText, activeLocale);
      }
      const result = await callSupervisor({ text: goalText, mode: "steer" });
      return steerReply(result, goalText, activeLocale);
    }
    if (
      action === "goal.stop" ||
      action === "goal.pause" ||
      action === "goal.resume"
    ) {
      const mode = action.slice("goal.".length);
      return await submitControl(mode, activeLocale);
    }
    if (action === "confirm.yes" || action === "confirm.no") {
      return await handleConfirm(action === "confirm.yes", activeLocale);
    }
    return deciderFailureReply(activeLocale);
  }

  function isShortFollowUp(text) {
    return SHORT_FOLLOWUP_RE.test(String(text ?? ""));
  }

  function recordTurn(text, userKind, reply, mode) {
    if (text) appendMessage({ role: "user", kind: userKind, text, mode });
    appendMessage({
      role: "assistant",
      kind: reply.kind,
      text: reply.text,
      mode,
    });
    return reply;
  }

  async function handleInternal(input = {}) {
    const requestedMode =
      typeof input?.mode === "string" && input.mode.trim()
        ? input.mode.trim()
        : "auto";
    const rawText = typeof input?.text === "string" ? input.text : "";
    const text = rawText.trim();
    const activeLocale = resolveLocale(defaultLocale, text);
    const modeValue =
      requestedMode.toLowerCase() === "task"
        ? "new"
        : requestedMode.toLowerCase();

    if (!text) {
      if (
        modeValue === "auto" ||
        modeValue === "chat" ||
        modeValue === "new" ||
        modeValue === "steer"
      ) {
        return {
          ok: false,
          kind: "reply",
          text: talk(activeLocale, "Empty message.", "Пустое сообщение."),
        };
      }
    }
    if (text.length > inputLimit) {
      return {
        ok: false,
        kind: "reply",
        text: talk(
          activeLocale,
          `Message is too long (max ${inputLimit} characters).`,
          `Сообщение слишком длинное (максимум ${inputLimit} символов).`,
        ),
      };
    }

    if (modeValue === "confirm_yes" || modeValue === "confirm_no") {
      const reply = await handleConfirm(
        modeValue === "confirm_yes",
        activeLocale,
      );
      return recordTurn(text, "confirm", reply, requestedMode);
    }
    if (modeValue === "new") {
      const reply = await submitNew(text, activeLocale);
      return recordTurn(text, "goal", reply, requestedMode);
    }
    if (modeValue === "steer") {
      const reply = await submitSteer(text, activeLocale);
      return recordTurn(text, "steer", reply, requestedMode);
    }
    if (
      modeValue === "pause" ||
      modeValue === "resume" ||
      modeValue === "stop"
    ) {
      const reply = await submitControl(modeValue, activeLocale);
      return recordTurn(text, "control", reply, requestedMode);
    }
    if (modeValue === "chat") {
      const reply = await runChat(text, activeLocale, { readScreen: false });
      return recordTurn(text, "chat", reply, requestedMode);
    }
    if (modeValue !== "auto") {
      return {
        ok: false,
        kind: "reply",
        text: talk(activeLocale, "Unknown mode.", "Неизвестный режим."),
      };
    }

    const phrase = normalizePhrase(text);
    const pending = pendingConfirmation();
    if (pending && phrase) {
      if (YES_PHRASES.has(phrase)) {
        const reply = await handleConfirm(true, activeLocale);
        return recordTurn(text, "confirm", reply, "auto");
      }
      if (NO_PHRASES.has(phrase)) {
        const reply = await handleConfirm(false, activeLocale);
        return recordTurn(text, "confirm", reply, "auto");
      }
    }
    if (STOP_PHRASES.has(phrase)) {
      const reply = await submitControl("stop", activeLocale);
      return recordTurn(text, "control", reply, "auto");
    }
    if (PAUSE_PHRASES.has(phrase)) {
      const reply = await submitControl("pause", activeLocale);
      return recordTurn(text, "control", reply, "auto");
    }
    if (RESUME_PHRASES.has(phrase)) {
      const reply = await submitControl("resume", activeLocale);
      return recordTurn(text, "control", reply, "auto");
    }
    if (STATUS_PHRASES.has(phrase)) {
      const reply = {
        ok: true,
        kind: "control",
        text: statusText(supervisor, activeLocale),
      };
      return recordTurn(text, "control", reply, "auto");
    }

    const lane = classifyTextInput(text);
    if (lane === "desktop") {
      const active = activeRunSnapshot();
      if (active && isShortFollowUp(text)) {
        let reply = await submitSteer(text, activeLocale);
        if (!reply.ok && reply.goal?.reason === "no_active_run") {
          reply = await submitNew(text, activeLocale);
        }
        return recordTurn(text, "steer", reply, "auto");
      }
      const reply = await submitNew(text, activeLocale);
      return recordTurn(text, "goal", reply, "auto");
    }
    if (typeof chatDecider === "function" || !hasInjectedChatAnswer) {
      const decided = await runDecider(text, activeLocale);
      if (decided !== null) {
        const userKind =
          decided.kind === "reply"
            ? "chat"
            : typeof decided.kind === "string"
              ? decided.kind
              : "chat";
        return recordTurn(text, userKind, decided, "auto");
      }
    }
    const reply = await runChat(text, activeLocale);
    return recordTurn(text, "chat", reply, "auto");
  }

  function handle(input = {}) {
    const task = async () => {
      try {
        return await handleInternal(input);
      } catch (err) {
        if (String(env?.JEV_CONTROLLER_DEBUG_CHAT ?? "") === "1") {
          console.error(err);
        }
        const activeLocale = resolveLocale(defaultLocale, input?.text);
        return {
          ok: false,
          kind: "reply",
          text: talk(
            activeLocale,
            "The controller could not process that message.",
            "Не удалось обработать сообщение.",
          ),
        };
      }
    };
    const run = chain.then(task, task);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  return {
    handle,
    history,
    snapshot,
    get messages() {
      return history();
    },
  };
}

// ── Standalone terminal client ──────────────────────────────────────────────

const CLI_HELP = [
  "Usage: node conversation.mjs [options]",
  "  --daemon                 talk to the loopback daemon (default)",
  "  --standalone             run a local supervisor + conversation in-process",
  "  --live                   with --standalone, allow the live desktop session",
  "  --url <url>              daemon base URL (default from daemon.lock or http://127.0.0.1:8792)",
  "  --token <token>          bearer token (default: <stateDir>/daemon.token)",
  "  --token-file <path>      file holding the bearer token",
  "  --state-dir <dir>        controller state directory",
  "  --no-events              do not subscribe to /v1/events in daemon mode",
  "  --help                   show this text",
  "In the prompt: /quit, /new <goal>, /steer <text>, /mode <mode> [text].",
].join("\n");

function parseConversationArgs(argv) {
  const out = {
    help: false,
    standalone: false,
    live: false,
    url: null,
    token: null,
    tokenFile: null,
    stateDir: null,
    noEvents: false,
    mode: "auto",
  };
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i++) {
    const raw = String(list[i] ?? "");
    const eq = raw.startsWith("--") ? raw.indexOf("=") : -1;
    const flag = eq > 0 ? raw.slice(0, eq) : raw;
    const inline = eq > 0 ? raw.slice(eq + 1) : null;
    const take = () => {
      if (inline !== null) return inline;
      if (i + 1 < list.length) {
        i += 1;
        return String(list[i]);
      }
      return null;
    };
    if (flag === "--help" || flag === "-h") out.help = true;
    else if (flag === "--standalone") out.standalone = true;
    else if (flag === "--live") out.live = true;
    else if (flag === "--daemon") out.standalone = false;
    else if (flag === "--no-events") out.noEvents = true;
    else if (flag === "--url") out.url = take();
    else if (flag === "--token") out.token = take();
    else if (flag === "--token-file") out.tokenFile = take();
    else if (flag === "--state-dir") out.stateDir = take();
  }
  return out;
}

function resolveCliStateDir({ env = process.env, explicit = null } = {}) {
  if (typeof explicit === "string" && explicit.trim()) return resolve(explicit);
  try {
    const { config } = loadConfig({ env });
    const fromConfig = resolveConfirmStateDir(config, { env });
    if (fromConfig) return resolve(fromConfig);
  } catch {
    // Fall back to the braid home layout below.
  }
  const root = braidRoot({ env });
  if (root) return join(root, "controller");
  try {
    return join(env?.HOME || homedir(), ".pi", "agent", "braid", "controller");
  } catch {
    return null;
  }
}

function resolveCliDaemonUrl({ args, stateDir }) {
  if (typeof args.url === "string" && args.url.trim()) {
    return args.url.trim().replace(/\/+$/, "");
  }
  if (stateDir) {
    try {
      const lock = JSON.parse(
        readFileSync(join(stateDir, "daemon.lock"), "utf8"),
      );
      if (Number.isInteger(lock?.port) && lock.port > 0) {
        return `http://127.0.0.1:${lock.port}`;
      }
    } catch {
      // No lock file; use the default daemon port.
    }
  }
  return "http://127.0.0.1:8792";
}

function resolveCliDaemonToken({ args, stateDir }) {
  if (typeof args.token === "string" && args.token.trim()) {
    return args.token.trim();
  }
  const candidates = [];
  if (typeof args.tokenFile === "string" && args.tokenFile.trim()) {
    candidates.push(resolve(args.tokenFile.trim()));
  }
  if (stateDir) candidates.push(join(stateDir, "daemon.token"));
  for (const path of candidates) {
    try {
      const value = readFileSync(path, "utf8").trim();
      if (value) return value;
    } catch {
      // Try the next token location.
    }
  }
  return null;
}

function formatResultLine(result) {
  if (!isObject(result)) return "assistant> ";
  const text = typeof result.text === "string" ? result.text : "";
  if (result.kind === "goal") return `[goal] ${text}`;
  if (result.kind === "steer") return `[steer] ${text}`;
  if (result.kind === "control") return `[control] ${text}`;
  if (result.kind === "confirm") return `[confirm] ${text}`;
  return `assistant> ${text}`;
}

function formatDaemonEvent(envelope) {
  if (!isObject(envelope)) return null;
  const payload = isObject(envelope.payload) ? envelope.payload : {};
  const type = String(envelope.type ?? "");
  if (type === "chat.message") return null;
  if (type === "run.started") {
    return `[run] started: ${String(payload.goal ?? "")}`;
  }
  if (type === "run.queued") {
    return `[run] queued #${payload.position ?? "?"}: ${String(payload.goal ?? "")}`;
  }
  if (type === "run.settled") {
    const reason = payload.reason ? ` (${payload.reason})` : "";
    return `[run] settled: ${String(payload.status ?? "done")}${reason}`;
  }
  if (type === "run.paused") return "[run] paused";
  if (type === "run.resumed") return "[run] resumed";
  if (type === "run.stopped") {
    return `[run] stopped: ${String(payload.reason ?? "owner_stop")}`;
  }
  if (type === "run.interrupted") {
    return `[run] interrupted: ${String(payload.reason ?? "daemon_restart")}`;
  }
  if (type === "confirm.requested") {
    const proposed = isObject(payload.proposed) ? payload.proposed : {};
    const action = String(proposed.action ?? "action");
    const target = proposed.target != null ? ` on ${proposed.target}` : "";
    return `[confirm] requested: ${action}${target}${payload.label ? ` (${payload.label})` : ""}. Reply yes or no.`;
  }
  if (type === "confirm.resolved") {
    return `[confirm] ${payload.ok === true ? "allowed" : "denied"}`;
  }
  if (type === "confirm.expired") {
    return `[confirm] expired (${String(payload.reason ?? "expired")})`;
  }
  if (type === "resync") {
    return `[events] resync: ${String(payload.reason ?? "replay_gap")}`;
  }
  return null;
}

function parseChatLine(line, currentMode) {
  const trimmed = String(line ?? "").trim();
  if (!trimmed) return { action: "skip" };
  if (trimmed === "/quit" || trimmed === "/exit" || trimmed === "/q") {
    return { action: "quit" };
  }
  if (trimmed === "/help") return { action: "help" };
  const newMatch = /^\/new(?:\s+([\s\S]+))?$/.exec(trimmed);
  if (newMatch) {
    const text = String(newMatch[1] ?? "").trim();
    if (!text) return { action: "error", message: "Usage: /new <goal text>" };
    return { action: "send", text, mode: "new" };
  }
  const steerMatch = /^\/steer\s+([\s\S]+)$/.exec(trimmed);
  if (steerMatch) {
    return { action: "send", text: steerMatch[1].trim(), mode: "steer" };
  }
  const modeMatch = /^\/mode\s+(\S+)(?:\s+([\s\S]+))?$/.exec(trimmed);
  if (modeMatch) {
    const mode = modeMatch[1].toLowerCase();
    if (!CHAT_MODES.includes(mode)) {
      return {
        action: "error",
        message: `Unknown mode: ${mode}. Use one of ${CHAT_MODES.join(", ")}.`,
      };
    }
    const text = String(modeMatch[2] ?? "").trim();
    if (!text) return { action: "set-mode", mode };
    return { action: "send", text, mode };
  }
  return { action: "send", text: trimmed, mode: currentMode };
}

function startDaemonSse({ baseUrl, token, fetchImpl, output }) {
  const controller = new AbortController();
  let stopped = false;
  const task = (async () => {
    try {
      const response = await fetchImpl(`${baseUrl}/v1/events`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "text/event-stream",
        },
        signal: controller.signal,
      });
      if (!response || response.ok !== true || !response.body) return;
      const reader = response.body.getReader?.();
      if (!reader) return;
      const decoder = new TextDecoder();
      let buffer = "";
      while (!stopped) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index;
        while ((index = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          for (const rawLine of block.split("\n")) {
            if (!rawLine.startsWith("data:")) continue;
            let envelope;
            try {
              envelope = JSON.parse(rawLine.slice(5).trim());
            } catch {
              continue;
            }
            const lineText = formatDaemonEvent(envelope);
            if (lineText) output.write(`\n${lineText}\n`);
          }
        }
      }
    } catch {
      // SSE is best-effort; the chat POST path stays the source of replies.
    }
  })();
  return () => {
    stopped = true;
    try {
      controller.abort();
    } catch {
      // Already aborted.
    }
    return task.catch(() => undefined);
  };
}

async function runLineLoop({ input, output, initialMode, handleSend }) {
  const { createInterface } = await import("node:readline");
  const rl = createInterface({ input, terminal: false });
  const out = (line) => output.write(`${line}\n`);
  let mode = initialMode || "auto";
  let exitCode = 0;
  const onSigint = () => {
    try {
      rl.close();
    } catch {
      // Already closing.
    }
  };
  const watchSignals = input === process.stdin;
  if (watchSignals) process.once("SIGINT", onSigint);
  out("Type /quit to exit, /new <goal>, /steer <text>, /mode <mode> [text].");
  output.write("you> ");
  try {
    for await (const rawLine of rl) {
      const parsed = parseChatLine(rawLine, mode);
      if (parsed.action === "quit") break;
      if (parsed.action === "skip") {
        output.write("you> ");
        continue;
      }
      if (parsed.action === "help") {
        out(CLI_HELP);
        output.write("you> ");
        continue;
      }
      if (parsed.action === "error") {
        out(parsed.message);
        output.write("you> ");
        continue;
      }
      if (parsed.action === "set-mode") {
        mode = parsed.mode;
        out(`mode set to ${mode}`);
        output.write("you> ");
        continue;
      }
      const sendResult = await handleSend({
        text: parsed.text,
        mode: parsed.mode,
      });
      if (sendResult?.fatal) {
        out(sendResult.message);
        exitCode = Number.isInteger(sendResult.code) ? sendResult.code : 1;
        break;
      }
      if (sendResult?.error) out(sendResult.error);
      else if (sendResult?.line) out(sendResult.line);
      output.write("you> ");
    }
  } finally {
    if (watchSignals) process.off("SIGINT", onSigint);
    rl.close();
  }
  return exitCode;
}

async function runDaemonChatLoop({
  baseUrl,
  token,
  args,
  input,
  output,
  fetchImpl,
  subscribeEvents,
}) {
  const out = (line) => output.write(`${line}\n`);
  if (typeof fetchImpl !== "function") {
    out("No fetch implementation is available.");
    return 1;
  }
  let stopSse = null;
  if (subscribeEvents !== false && args.noEvents !== true) {
    stopSse = startDaemonSse({ baseUrl, token, fetchImpl, output });
  }
  const hint = `Start it with: node ${deepLinkHint()} daemon start (or run with --standalone).`;
  let exitCode = 0;
  try {
    exitCode = await runLineLoop({
      input,
      output,
      initialMode: args.mode,
      handleSend: async ({ text, mode }) => {
        let response;
        try {
          response = await fetchImpl(`${baseUrl}/v1/chat`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ text, mode }),
          });
        } catch {
          return {
            fatal: true,
            code: 1,
            message: `Daemon unreachable at ${baseUrl}. ${hint}`,
          };
        }
        let payload = {};
        try {
          payload = await response.json();
        } catch {
          payload = {};
        }
        if (response.status === 401) {
          return {
            fatal: true,
            code: 1,
            message:
              "Authentication failed (401): check the daemon token (--token, --token-file or daemon.token).",
          };
        }
        if (!response.ok) {
          const reason = payload.reason
            ? String(payload.reason)
            : `HTTP ${response.status}`;
          return { error: `[error] ${reason}` };
        }
        const result = payload.result;
        if (isObject(result)) return { line: formatResultLine(result) };
        const last = Array.isArray(payload.messages)
          ? payload.messages[payload.messages.length - 1]
          : null;
        if (isObject(last) && typeof last.text === "string") {
          return { line: formatResultLine(last) };
        }
        return { line: "assistant> " };
      },
    });
  } finally {
    if (stopSse) await stopSse();
  }
  return exitCode;
}

async function runStandaloneChatLoop({
  args,
  env,
  stateDir,
  input,
  output,
  chatAnswer,
  chatOptions,
  sessionRunner,
}) {
  const { createRunSupervisor } = await import("./runner.mjs");
  const effectiveStateDir =
    resolveCliStateDir({ env, explicit: args.stateDir ?? stateDir }) ?? ".";
  let runner = sessionRunner;
  if (!runner) {
    if (args.live === true) {
      const { createLiveSession } = await import("./voice.mjs");
      const { config } = loadConfig({ env });
      const runsDir =
        resolveAuditDir(config, { env }) ?? join(effectiveStateDir, "runs");
      runner = {
        async start(goalText, ctx = {}) {
          if (config.live?.enabled !== true) {
            const err = new Error("live_disabled");
            err.reason = "live_disabled";
            throw err;
          }
          return createLiveSession({
            goal: goalText,
            config,
            env,
            runsDir,
            stateDir: effectiveStateDir,
            runId: ctx.runId,
          });
        },
      };
    } else {
      runner = {
        async start() {
          const err = new Error("live_disabled");
          err.reason = "live_disabled";
          throw err;
        },
      };
    }
  }
  const supervisor = createRunSupervisor({
    runner,
    emit: () => {},
    clock: () => Date.now(),
  });
  const conversation = createConversation({
    supervisor,
    chatAnswer,
    stateDir: effectiveStateDir,
    now: Date.now,
    ...(isObject(chatOptions) ? chatOptions : {}),
  });
  return await runLineLoop({
    input,
    output,
    initialMode: args.mode,
    handleSend: async ({ text, mode }) => {
      try {
        const result = await conversation.handle({ text, mode });
        return { line: formatResultLine(result) };
      } catch {
        return {
          error: "[error] the controller could not process that message",
        };
      }
    },
  });
}

/**
 * Run the interactive text CLI over injected streams. `input` and `output`
 * default to the process standard streams; tests pass in-memory streams and a
 * fake `fetchImpl`. Returns the process exit code (0 on a clean exit).
 */
export async function runConversationCli({
  argv = [],
  env = process.env,
  input = process.stdin,
  output = process.stdout,
  fetchImpl = globalThis.fetch,
  chatAnswer = null,
  chatOptions = null,
  sessionRunner = null,
  subscribeEvents = true,
  stateDir = null,
} = {}) {
  const args = parseConversationArgs(argv);
  if (args.help) {
    output.write(`${CLI_HELP}\n`);
    return 0;
  }
  if (args.standalone) {
    return await runStandaloneChatLoop({
      args,
      env,
      stateDir,
      input,
      output,
      chatAnswer,
      chatOptions,
      sessionRunner,
    });
  }
  const effectiveStateDir = resolveCliStateDir({
    env,
    explicit: args.stateDir ?? stateDir,
  });
  const baseUrl = resolveCliDaemonUrl({ args, stateDir: effectiveStateDir });
  const token = resolveCliDaemonToken({ args, stateDir: effectiveStateDir });
  if (!token) {
    output.write(
      `No daemon token found. Start the daemon first: node ${deepLinkHint()} daemon start (or run with --standalone).\n`,
    );
    return 1;
  }
  return await runDaemonChatLoop({
    baseUrl,
    token,
    args,
    input,
    output,
    fetchImpl,
    subscribeEvents,
  });
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(entry).href === import.meta.url;
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  runConversationCli({
    argv: process.argv.slice(2),
    env: process.env,
    input: process.stdin,
    output: process.stdout,
    fetchImpl: globalThis.fetch,
  })
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err?.message ?? err);
      process.exitCode = 1;
    });
}
