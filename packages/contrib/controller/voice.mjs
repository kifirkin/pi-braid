// Voice driver for the JEV computer controller: it spawns the existing Fish
// Realtime voice client as a child process, answers its spoken asks from a
// deterministic EN/RU intent router, steers or runs one live controller
// session, answers the on-disk confirmation mailbox, and writes the bounded
// voice-status.json feed the Desk reads. No audio or network code lives here:
// the child owns the voice link and the controller session owns the desktop
// boundaries, both injectable for tests.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import {
  createAxAdapter,
  createCaptureAdapter,
  createInputAdapter,
  createLiveSender,
  perceiveLive,
} from "./adapters.mjs";
import { createAuditLog } from "./audit.mjs";
import {
  answerConfirm,
  isPendingExpired,
  readPending,
} from "./confirm-channel.mjs";
import {
  braidRoot,
  compileSafety,
  loadConfig,
  resolveAuditDir,
  resolveConfirmStateDir,
} from "./config.mjs";
import {
  GAME_ALLOWED_ACTIONS,
  GAME_APP_NAME,
  GAME_THRESHOLDS,
  buildGameGoal,
  createGameScopedSender,
  createJevController,
  createLiveTransport,
} from "./controller.mjs";
import {
  DEFAULT_GAMES_DIR,
  discoverGames,
  launchGame,
  matchGame,
  stopGame,
} from "./games.mjs";
import { CHAT_HISTORY_TURNS, createChatBrain } from "./chat-brain.mjs";
import { createExecutor, plan as planExecutor } from "./executor.mjs";
import { createControllerLoop, DEFAULT_LOOP_LIMITS } from "./loop.mjs";
import { createPersistentOcrRunner } from "./perception/ocr-helper.mjs";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

export const VOICE_STATUS_FILE = "voice-status.json";
export const VOICE_DRIVER_LOG = "voice-driver.log";
export const DEFAULT_POLL_MS = 250;
export const STATUS_HEARTBEAT_MS = 2000;
export const VOICE_IDLE_DISCONNECT_DEFAULT_MS = 45000;
export const VOICE_SPEAKER_MIN_DURATION_DEFAULT_SEC = 0.8;
export const CHILD_LISTENING_STALE_MS = 10000;
export const STATUS_TEXT_MAX = 200;
export const DEFAULT_SETTLE_TIMEOUT_MS = 15000;
export const DEFAULT_CHILD_STOP_TIMEOUT_MS = 1500;
export const DEFAULT_CHILD_KILL_TIMEOUT_MS = 500;

export const HELP_TEXT =
  "I drive the computer by voice. Say a goal like open Calculator or play Dune 2 to start a session. While a session runs, say stop, pause, continue, status, help, or yes and no for a confirmation; anything else steers the current goal.";

// ── Paths and key resolution ────────────────────────────────────────────────

function homeOf(env = process.env) {
  const home = env?.HOME || homedir();
  return home;
}

/** Voice client directory: --voice-dir, then FISH_VOICE_DIR, then
 *  <braid home>/voice (default ~/.pi/agent/braid/voice). */
export function resolveVoiceDir({ env = process.env, voiceDir = null } = {}) {
  if (typeof voiceDir === "string" && voiceDir.trim()) return resolve(voiceDir);
  const fromEnv = String(env?.FISH_VOICE_DIR ?? "").trim();
  if (fromEnv) return resolve(fromEnv);
  const root = braidRoot({ env });
  return root
    ? join(root, "voice")
    : join(homeOf(env), ".pi", "agent", "braid", "voice");
}

/** Controller state dir (confirmation mailbox, runs default, voice-status):
 *  --state-dir, then the config confirm state dir (default
 *  ~/.pi/agent/braid/controller). */
export function resolveVoiceStateDir({
  env = process.env,
  stateDir = null,
  config = null,
} = {}) {
  if (typeof stateDir === "string" && stateDir.trim()) return resolve(stateDir);
  if (config) {
    const fromConfig = resolveConfirmStateDir(config, { env });
    if (fromConfig) return fromConfig;
  }
  const root = braidRoot({ env });
  return root
    ? join(root, "controller")
    : join(homeOf(env), ".pi", "agent", "braid", "controller");
}

/** Runs dir: --runs-dir, then the config audit dir, then <stateDir>/runs. */
export function resolveVoiceRunsDir({
  env = process.env,
  runsDir = null,
  config = null,
  stateDir = null,
} = {}) {
  if (typeof runsDir === "string" && runsDir.trim()) return resolve(runsDir);
  if (config) {
    const fromConfig = resolveAuditDir(config, { env });
    if (fromConfig) return fromConfig;
  }
  const state = stateDir || resolveVoiceStateDir({ env, config });
  return join(state, "runs");
}

/** Default voice client script: FISH_VOICE_CLIENT or the sibling voice module. */
export function defaultVoiceClientPath({ env = process.env } = {}) {
  const fromEnv = String(env?.FISH_VOICE_CLIENT ?? "").trim();
  if (fromEnv) return resolve(fromEnv);
  return resolve(MODULE_DIR, "..", "voice", "fish-realtime-voice.mjs");
}

export const FISH_VOICE_CLIENT_NAME = "fish-realtime-voice.mjs";

/**
 * Whether a resolved client path is the Fish Realtime child, the one client
 * that needs FISH_API_KEY. A path set through FISH_VOICE_CLIENT that is not the
 * Fish client is a local backend and starts without a key; an empty path means
 * the default Fish client.
 */
export function requiresFishKey(clientPath) {
  if (typeof clientPath !== "string" || !clientPath.trim()) return true;
  return basename(resolve(clientPath)) === FISH_VOICE_CLIENT_NAME;
}

/**
 * Resolve FISH_API_KEY from the environment or $HOME/.zshenv with the same
 * `export FISH_API_KEY=...` pattern the voice client uses. Returns
 * { key, source } where source is "env", "zshenv" or null; the key value is
 * never logged or returned in any status/plan output.
 */
export function resolveFishKey({
  env = process.env,
  zshenvText = undefined,
  home = null,
} = {}) {
  const fromEnv =
    typeof env?.FISH_API_KEY === "string" ? env.FISH_API_KEY.trim() : "";
  if (fromEnv) return { key: fromEnv, source: "env" };
  let text = zshenvText;
  if (text === undefined) {
    try {
      text = readFileSync(join(home || homeOf(env), ".zshenv"), "utf8");
    } catch {
      text = "";
    }
  }
  if (typeof text === "string") {
    const match = /^\s*export\s+FISH_API_KEY=(.*)$/m.exec(text);
    if (match) {
      const value = match[1].trim().replace(/^(['"])(.*)\1$/, "$2");
      if (value) return { key: value, source: "zshenv" };
    }
  }
  return { key: null, source: null };
}

// ── Spoken intent router ────────────────────────────────────────────────────

const WAKE_PREFIX =
  /^(?:(?:бри|брей|bri|bree)(?=[\s,:;.!?-]|$)[\s,:;.!?-]*)+/iu;

const STOP_PHRASES = new Set([
  "stop",
  "stop it",
  "stop now",
  "stop everything",
  "stop the loop",
  "quit",
  "halt",
  "abort",
  "стоп",
  "хватит",
  "хватит уже",
  "остановись",
  "остановись уже",
  "останови",
  "остановить",
  "останови работу",
  "прекрати",
  "прекратить",
]);

const PAUSE_PHRASES = new Set([
  "pause",
  "hold",
  "hold on",
  "wait",
  "wait a second",
  "wait a moment",
  "one moment",
  "пауза",
  "паузу",
  "на паузе",
  "подожди",
  "подождать",
  "приостанови",
  "приостановись",
]);

const RESUME_PHRASES = new Set([
  "resume",
  "continue",
  "go on",
  "keep going",
  "carry on",
  "продолжай",
  "продолжаем",
  "продолжить",
  "дальше",
  "давай дальше",
]);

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
  "ок",
  "окей",
  "ok",
  "okay",
  "конечно",
  "конечно да",
  "ага",
  "угу",
  "разрешаю",
  "согласен",
  "согласна",
  "верно",
  "точно",
  "do it",
  "go ahead",
  "делай",
  "давай делай",
]);

const NO_PHRASES = new Set([
  "нет",
  "нет спасибо",
  "no",
  "nope",
  "no thanks",
  "no thank you",
  "отмена",
  "отмени",
  "отменить",
  "отказ",
  "отказываюсь",
  "не надо",
  "не нужно",
  "не сейчас",
  "не подтверждаю",
  "decline",
  "cancel",
]);

const STATUS_PHRASES = new Set([
  "status",
  "status please",
  "what is the status",
  "what are you doing",
  "what are you doing now",
  "what is happening",
  "whats happening",
  "what is going on",
  "whats going on",
  "where are you",
  "progress",
  "report",
  "что делаешь",
  "что ты делаешь",
  "что сейчас делаешь",
  "где ты",
  "где ты сейчас",
  "статус",
  "что происходит",
  "как статус",
  "доклад",
]);

const HELP_PHRASES = new Set([
  "help",
  "commands",
  "what can you do",
  "what can i say",
  "what are your commands",
  "помощь",
  "что умеешь",
  "что ты умеешь",
  "справка",
  "команды",
  "что можно сказать",
]);

// The prefix boundaries use an explicit separator class rather than \b:
// JavaScript's \b is ASCII-word based and does not split Cyrillic words.
const PLAY_RE = /^(?:play|let['’]?s\s+play)[\s:,-]+(.+)$/iu;
const RU_PLAY_RE =
  /^(?:поиграй(?:\s+в)?|позапускай|запусти\s+игру)[\s:,-]+(.+)$/iu;
const NEW_GOAL_RE =
  /^(?:new\s+goal|change\s+goal|change\s+the\s+goal|set\s+goal|switch\s+(?:to\s+)?goal)[\s:,-]+(.+)$/iu;
const RU_NEW_GOAL_RE =
  /^(?:другая\s+цель|новая\s+цель|смени\s+цель|измени\s+цель|поменяй\s+цель|сменить\s+цель)[\s:,-]+(?:на\s+)?(.+)$/iu;
const CHANGE_GAME_RE =
  /^(?:change|switch)\s+(?:the\s+)?game(?:\s+to)?[\s:,-]+(.+)$/iu;
const RU_CHANGE_GAME_RE =
  /^(?:смени\s+игру|поменяй\s+игру|другая\s+игра)[\s:,-]+(?:на\s+)?(.+)$/iu;

function trimGoalText(text) {
  return String(text ?? "")
    .replace(/^[\s"'«»“”]+|[\s"'«»“”]+$/gu, "")
    .replace(/[.!?]+$/u, "")
    .trim();
}

function normalizePhrase(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/['’`]/g, "")
    .replace(/[^\p{L}\p{N}\s-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripPolite(norm) {
  return norm
    .replace(/^(?:please|pls|пожалуйста)\s+/u, "")
    .replace(/\s+(?:please|pls|пожалуйста)$/u, "")
    .trim();
}

function cleanBody(text) {
  const raw = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return raw
    .replace(WAKE_PREFIX, "")
    .replace(/^[\s"'«»“”]+|[\s"'«»“”]+$/gu, "")
    .trim();
}

/** Classify a goal into the controller's generic session kind. A `Play X`
 *  goal (or Russian `поиграй в X`) is a game-kind session whose game name is
 *  the play target; every other goal is a computer session. */
export function classifyGoal(goal) {
  const text = String(goal ?? "").trim();
  for (const pattern of [PLAY_RE, RU_PLAY_RE]) {
    const match = pattern.exec(text);
    if (match) {
      const game = trimGoalText(match[1]);
      if (game) return { kind: "game", game };
    }
  }
  return { kind: "computer", game: null };
}

/**
 * Deterministic EN/RU spoken intent router for the computer controller.
 * Returns one of:
 *   { intent: "none" }
 *   { intent: "stop" | "pause" | "resume" | "status" | "help", text }
 *   { intent: "confirm", ok: true | false, text }
 *   { intent: "new_goal", goal, kind, game, via, text }
 *   { intent: "free", text }
 * Phrase intents match the whole normalized utterance (case, punctuation and
 * ё/е tolerant, optional wake word and polite word stripped), so a word that
 * merely contains a keyword ("stopwatch", "не останавливайся") stays free.
 */
export function routeUtterance(text) {
  const body = cleanBody(text);
  if (!body) return { intent: "none" };
  const phrase = stripPolite(normalizePhrase(body));
  if (!phrase) return { intent: "none" };
  if (STOP_PHRASES.has(phrase)) return { intent: "stop", text: body };
  if (PAUSE_PHRASES.has(phrase)) return { intent: "pause", text: body };
  if (RESUME_PHRASES.has(phrase)) return { intent: "resume", text: body };
  if (YES_PHRASES.has(phrase))
    return { intent: "confirm", ok: true, text: body };
  if (NO_PHRASES.has(phrase))
    return { intent: "confirm", ok: false, text: body };
  if (STATUS_PHRASES.has(phrase)) return { intent: "status", text: body };
  if (HELP_PHRASES.has(phrase)) return { intent: "help", text: body };

  for (const pattern of [PLAY_RE, RU_PLAY_RE]) {
    const match = pattern.exec(body);
    if (match) {
      const rest = trimGoalText(match[1]);
      if (!rest) continue;
      const goal = `Play ${rest}`;
      return {
        intent: "new_goal",
        goal,
        kind: "game",
        game: rest,
        via: "play",
        text: body,
      };
    }
  }
  for (const pattern of [CHANGE_GAME_RE, RU_CHANGE_GAME_RE]) {
    const match = pattern.exec(body);
    if (match) {
      const rest = trimGoalText(match[1]);
      if (!rest) continue;
      const goal = `Play ${rest}`;
      return {
        intent: "new_goal",
        goal,
        kind: "game",
        game: rest,
        via: "change_game",
        text: body,
      };
    }
  }
  for (const pattern of [NEW_GOAL_RE, RU_NEW_GOAL_RE]) {
    const match = pattern.exec(body);
    if (match) {
      const goal = trimGoalText(match[1]);
      if (!goal) continue;
      return {
        intent: "new_goal",
        goal,
        ...classifyGoal(goal),
        via: "goal",
        text: body,
      };
    }
  }
  return { intent: "free", text: body };
}

// Conversational questions and remarks: a local clock question answered
// without a model call, and pure questions/small talk that never become a
// desktop goal unless an explicit desktop action verb is present.
const TIME_QUESTION_RE =
  /^(?:which\s+time(?:\s+is\s+it)?|what(?:'s|\s+is)?\s+the\s+time|what\s+time\s+is\s+it|tell\s+me\s+the\s+time|который\s+(?:сейчас\s+)?час|сколько\s+(?:сейчас\s+)?времени|какое\s+(?:сейчас\s+)?время)$/iu;

const DESKTOP_ACTION_RE =
  /(?<![\p{L}\p{N}])(?:открой(?:те)?|закрой(?:те)?|нажми(?:те)?|запусти(?:те)?|введи(?:те)?|выбери(?:те)?|переключись(?:те)?|сфокусируйся(?:те)?|покажи(?:те)?|посмотри(?:те)?|сделай(?:те)?|найди(?:\s+файл)?|набери(?:те)?|кликни(?:те)?|open|close|click|type|launch|run|press|play|select|choose|look\s+at|show\s+me|find\s+(?:the\s+)?file|switch\s+to|focus\s+on|go\s+to|take\s+a\s+screenshot)(?![\p{L}\p{N}])/iu;

const CHAT_STEM_RE =
  /^(?:расскажи(?:те)?|скажи(?:те)?|привет(?:ствую)?|здравствуй(?:те)?|доброе\s+утро|добрый\s+(?:день|вечер)|почему|зачем|кто\s+такой|кто\s+такая|что\s+ты\s+(?:думаешь|умеешь)|как\s+(?:дела|ты|жизнь)|спасибо|благодарю|молодец|tell\s+me|hello|hi\b|hey\b|how\s+are\s+you|how\s+is\s+it\s+going|how\s+is\s+braid|who\s+is|why\b|thanks|thank\s+you|good\s+morning|good\s+evening)(?![\p{L}\p{N}])/iu;

/** A short follow-up directive that may steer an active session rather than
 *  replace it; anything longer or clearly a new objective starts a new goal. */
export const STEERING_MAX_CHARS = 60;
const STEERING_START_RE =
  /^(?:теперь|нажми(?:те)?|потом|дальше|сделай(?:те)?|продолжай|иди|двигайся|поверни|прыгни|убей|возьми|используй|стреляй|жми|кликни|введи|напечатай|напиши|встань|подойди|now|then|press|click|type|go|use|jump|move|turn|take|hit|hold|continue|next|left|right|up|down|forward|back)(?![\p{L}\p{N}])/iu;

export function isSteeringDirective(text) {
  const body = String(text ?? "").trim();
  if (!body || body.length > STEERING_MAX_CHARS) return false;
  if (/[?？]/.test(body)) return false;
  return STEERING_START_RE.test(body);
}

function languageOf(text) {
  return /[\u0400-\u04FF]/u.test(String(text ?? "")) ? "ru" : "en";
}

function localTimeAnswer(nowValue, lang) {
  const ms = typeof nowValue === "function" ? nowValue() : nowValue;
  const date = new Date(Number.isFinite(ms) ? ms : Date.now());
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return lang === "ru"
    ? `Сейчас ${hours}:${minutes}.`
    : `It is ${hours}:${minutes}.`;
}

/**
 * Classify one spoken utterance for the voice driver: control phrases and
 * play/new-goal forms pass through `routeUtterance`; free speech becomes
 * `chat` (a pure question, conversational remark, or local clock question
 * that is never steered into a desktop session) or `goal` (an explicit
 * desktop action verb or an otherwise unclassified directive). `active` is
 * accepted for callers that route with session context; whether a goal
 * steers or replaces an active session is decided by `isSteeringDirective`
 * in the driver.
 */
export function classifyVoiceRequest(
  text,
  { active = null, now = Date.now } = {},
) {
  void active;
  const base = routeUtterance(text);
  if (base.intent === "none" || base.intent !== "free") return base;
  const body = base.text;
  const lang = languageOf(body);
  const spoken = stripPolite(normalizePhrase(body));
  if (TIME_QUESTION_RE.test(spoken)) {
    const nowMs = typeof now === "function" ? now() : now;
    return {
      intent: "chat",
      chatKind: "time",
      text: body,
      language: lang,
      answer: localTimeAnswer(nowMs, lang),
    };
  }
  const trimmed = body.trim();
  if (DESKTOP_ACTION_RE.test(trimmed)) {
    return {
      intent: "goal",
      goal: body,
      ...classifyGoal(body),
      via: "directive",
      steering: isSteeringDirective(body),
      text: body,
      language: lang,
    };
  }
  if (/[?？]/.test(trimmed) || CHAT_STEM_RE.test(trimmed)) {
    return { intent: "chat", text: body, language: lang };
  }
  return {
    intent: "goal",
    goal: body,
    ...classifyGoal(body),
    via: "directive",
    steering: isSteeringDirective(body),
    text: body,
    language: lang,
  };
}

function startingAck(goal) {
  return languageOf(goal) === "ru"
    ? `Запускаю: ${goal}.`
    : `Starting: ${goal}.`;
}

function steeringAck(text) {
  const clipped = clipText(text, 160);
  return languageOf(text) === "ru"
    ? `Уточняю цель: ${clipped}.`
    : `Steering: ${clipped}.`;
}

function pendingReminderText(pending, lang) {
  const action = describeProposal(pending?.proposed);
  const label =
    typeof pending?.label === "string" && pending.label
      ? ` "${clipText(pending.label)}"`
      : "";
  return lang === "ru"
    ? `Жду подтверждения: ${action}${label}. Скажите да или нет.`
    : `Waiting for confirmation: ${action}${label}. Say yes or no.`;
}

const CHAT_FAILURE_TEXT = Object.freeze({
  en: "I cannot reach the language model right now.",
  ru: "Сейчас не могу ответить, нет связи с моделью.",
});

// ── Confirmation and status speech ─────────────────────────────────────────

export function describeProposal(proposed) {
  if (!proposed || typeof proposed !== "object") return "an action";
  const action =
    typeof proposed.action === "string" && proposed.action
      ? proposed.action
      : "action";
  if (typeof proposed.name === "string" && proposed.name)
    return `${action} ${proposed.name}`;
  if (typeof proposed.title === "string" && proposed.title)
    return `${action} ${proposed.title}`;
  if (typeof proposed.text === "string" && proposed.text)
    return `${action} ${proposed.text}`;
  if (typeof proposed.key === "string" && proposed.key)
    return `${action} ${proposed.key}`;
  if (proposed.target != null) return `${action} ${proposed.target}`;
  return action;
}

/** Spoken form of one pending confirmation mailbox entry: the action, any
 *  element label, the goal and the remaining TTL in seconds. */
export function describePending(pending, now = Date.now()) {
  if (!pending || typeof pending !== "object") return "";
  const seconds =
    Number.isFinite(pending.expiresAt) && Number.isFinite(now)
      ? Math.max(0, Math.ceil((pending.expiresAt - now) / 1000))
      : 0;
  const action = describeProposal(pending.proposed);
  const label =
    typeof pending.label === "string" && pending.label
      ? ` "${clipText(pending.label)}"`
      : "";
  const goal =
    typeof pending.goal === "string" && pending.goal.trim()
      ? ` for goal "${clipText(pending.goal, 120)}"`
      : "";
  return `Confirmation needed: ${action}${label}${goal}. Say yes or no within ${seconds} seconds.`;
}

export function confirmRefusalText(reason) {
  switch (reason) {
    case "no_pending_confirmation":
      return "There is no pending confirmation.";
    case "confirmation_expired":
      return "That confirmation expired.";
    case "already_answered":
      return "That confirmation was already answered.";
    case "confirmation_mismatch":
      return "That confirmation no longer matches the pending question.";
    default:
      return "That confirmation could not be answered.";
  }
}

/** One spoken status sentence: the current goal, status, step count, last
 *  action and any pending mailbox question. */
export function formatStatusText({ session = null, pending = null } = {}) {
  const parts = [];
  if (session) {
    parts.push(`Goal: ${session.goal}.`);
    parts.push(`Status: ${session.paused ? "paused" : session.status}.`);
    parts.push(`Steps: ${session.steps}.`);
    parts.push(`Last action: ${session.lastAction ?? "none"}.`);
    if (session.pending?.question) {
      parts.push(`Question: ${session.pending.question}`);
    }
  } else {
    parts.push("No session is running.");
  }
  if (pending && typeof pending === "object") {
    const action = describeProposal(pending.proposed);
    const label =
      typeof pending.label === "string" && pending.label
        ? ` "${clipText(pending.label)}"`
        : "";
    parts.push(`Pending confirmation: ${action}${label}. Say yes or no.`);
  }
  return parts.join(" ");
}

/** Spoken summary for a session that ended on its own. `lang` defaults to
 *  English so existing callers keep the exact strings; `ru` returns the
 *  Russian equivalents. */
export function sessionSettledSpeech(goal, result, lang = "en") {
  const status = typeof result?.status === "string" ? result.status : null;
  const reason = typeof result?.reason === "string" ? result.reason : null;
  const name = clipText(goal, 120);
  const ru = lang === "ru";
  if (status === "done") {
    if (ru) {
      return reason === "goal_reached"
        ? `Готово: ${name}.`
        : `Завершено: ${name}.`;
    }
    return reason === "goal_reached" ? `Done: ${name}.` : `Finished: ${name}.`;
  }
  if (status === "stopped_by_owner") {
    return ru ? `Остановлено: ${name}.` : `Stopped: ${name}.`;
  }
  if (status === "max_steps") {
    return ru
      ? `Остановлено по лимиту шагов: ${name}.`
      : `Stopped at the step limit: ${name}.`;
  }
  if (status === "escalated") {
    const question = result?.question
      ? ` ${clipText(result.question, 160)}`
      : "";
    return ru
      ? `Нужно ваше подтверждение: ${name}.${question}`
      : `The controller needs your input for ${name}.${question}`;
  }
  if (status === "error") {
    return ru
      ? `Контроллер остановился с ошибкой: ${reason ?? "неизвестно"}.`
      : `The controller stopped with an error: ${reason ?? "unknown"}.`;
  }
  return null;
}

// ── voice-status.json (Desk feed) ──────────────────────────────────────────

export function clipText(text, max = STATUS_TEXT_MAX) {
  const value =
    typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  if (!value) return "";
  return value.length > max ? value.slice(0, max) : value;
}

function toIso(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

function normalizeEntry(entry, fallbackAt) {
  if (!entry || typeof entry !== "object") return null;
  const text = clipText(entry.text);
  if (!text) return null;
  return { text, at: toIso(entry.at) ?? fallbackAt };
}

function normalizeActiveSession(session) {
  if (!session || typeof session !== "object") return null;
  const goal = clipText(session.goal);
  if (!goal) return null;
  const stepsNumber = Number(session.steps);
  return {
    goal,
    steps:
      Number.isFinite(stepsNumber) && stepsNumber > 0
        ? Math.trunc(stepsNumber)
        : 0,
    startedAt: toIso(session.startedAt) ?? new Date().toISOString(),
  };
}

/**
 * Normalize a driver status object to the exact Desk feed shape and return a
 * plain object with stable key order:
 * { running, listening, pid, startedAt, updatedAt, lastAsk, lastReply,
 *   activeSession, pendingConfirmId }.
 */
export function normalizeVoiceStatus(status, fallbackNow = Date.now()) {
  const updatedAt =
    toIso(status?.updatedAt) ?? toIso(fallbackNow) ?? new Date().toISOString();
  return {
    running: status?.running === true,
    listening: status?.listening === true,
    pid: Number.isInteger(status?.pid) ? status.pid : null,
    startedAt: toIso(status?.startedAt),
    updatedAt,
    lastAsk: normalizeEntry(status?.lastAsk, updatedAt),
    lastReply: normalizeEntry(status?.lastReply, updatedAt),
    activeSession: normalizeActiveSession(status?.activeSession),
    pendingConfirmId:
      typeof status?.pendingConfirmId === "string" && status.pendingConfirmId
        ? status.pendingConfirmId
        : null,
  };
}

/** Write voice-status.json atomically (temp file + rename, dir 0700, file
 *  0600) into the controller state dir. */
export function writeVoiceStatus(dir, status) {
  if (typeof dir !== "string" || !dir.trim()) {
    throw new Error("voice status: dir must be a non-empty string");
  }
  const record = normalizeVoiceStatus(status);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const target = join(dir, VOICE_STATUS_FILE);
  const tmp = join(
    dir,
    `.${VOICE_STATUS_FILE}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, {
      mode: 0o600,
    });
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  chmodSync(target, 0o600);
  chmodSync(dir, 0o700);
  return { path: target, status: record };
}

/** Read voice-status.json tolerantly; missing or malformed yields null. */
export function readVoiceStatus(dir) {
  if (typeof dir !== "string" || !dir.trim()) return null;
  try {
    const raw = JSON.parse(readFileSync(join(dir, VOICE_STATUS_FILE), "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    return normalizeVoiceStatus(raw);
  } catch {
    return null;
  }
}

// ── Live controller session ─────────────────────────────────────────────────

function sanitizeRunId(name) {
  const base = String(name ?? "voice")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+/, "")
    .slice(0, 80);
  return base || "voice";
}

function voiceSessionError(reason, status = null) {
  const err = new Error(`voice session refused: ${reason}`);
  err.reason = reason;
  if (status) err.status = status;
  return err;
}

function sleepSyncMs(ms) {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

/**
 * Create one live controller session over the same boundaries `cli.mjs run
 * --live` uses: live capture/AX/input adapters, the routed decision client,
 * the live sender, the executor, an audit log and the controller loop with
 * the on-disk confirmation mailbox armed. `perceive`, `decide` and `sender`
 * may be injected together (tests), which skips every adapter.
 * Returns a session handle: { goal, kind, game, startedAt, steer, pause,
 * resume, abort, status, release, settled, loop, auditPath }.
 */
export function createLiveSession({
  goal = "",
  kind = "computer",
  game = null,
  config,
  env = process.env,
  runsDir,
  stateDir,
  maxSteps = null,
  keep = true,
  log = () => {},
  clock = null,
  now = Date.now,
  perceive = null,
  decide = null,
  sender = null,
  run = null,
  capture = null,
  ax = null,
  input = null,
  runOcr = null,
  createRunner = null,
  fetchImpl = null,
  baseDir = MODULE_DIR,
  runId = null,
  pollMs = DEFAULT_POLL_MS,
  launchGameFn = null,
  stopGameFn = null,
  gameSpec = null,
} = {}) {
  if (!config || typeof config !== "object") {
    throw new Error("voice session: config is required");
  }
  if (typeof stateDir !== "string" || !stateDir.trim()) {
    throw new Error("voice session: stateDir is required");
  }
  if (typeof runsDir !== "string" || !runsDir.trim()) {
    throw new Error("voice session: runsDir is required");
  }
  const safety = compileSafety(config.safety);
  let persistentRunner = null;
  let activeGameHandle = null;
  let gameStopped = false;
  let loopGoal = goal;
  let boundaries;
  if (
    typeof perceive === "function" &&
    typeof decide === "function" &&
    typeof sender === "function"
  ) {
    boundaries = { perceive, decide, sender };
  } else {
    const captureAdapter =
      capture ??
      createCaptureAdapter({
        run,
        maxEdge:
          kind === "game"
            ? (config.games?.captureMaxEdge ?? 640)
            : config.live.captureMaxEdge,
        jpegQuality: config.live.jpegQuality,
      });
    const captureStatus = captureAdapter.status();
    if (!captureStatus?.screenRecording) {
      throw voiceSessionError("screen_recording_not_granted", captureStatus);
    }
    const axAdapter =
      ax ??
      createAxAdapter({
        run,
        maxDepth: config.live.axMaxDepth,
        maxNodes: config.live.axMaxNodes,
      });
    const axStatus = axAdapter.status();
    if (!axStatus?.accessibilityTrusted) {
      throw voiceSessionError("accessibility_not_granted", axStatus);
    }
    const inputAdapter = input ?? createInputAdapter({ run });
    const inputStatus = inputAdapter.status();
    if (!(inputStatus?.accessibilityTrusted && inputStatus?.postEventAccess)) {
      throw voiceSessionError("accessibility_not_granted", inputStatus);
    }
    if (config.ocr?.persistent === true) {
      persistentRunner =
        typeof createRunner === "function"
          ? createRunner({})
          : createPersistentOcrRunner({});
    }
    let seq = 0;
    let gamePerceiveScope = { app: "", pid: null };
    if (kind === "game") {
      const gamesDir = config.games?.dir ?? DEFAULT_GAMES_DIR;
      const discovered = gameSpec
        ? []
        : discoverGames({ rootDir: gamesDir, env });
      const spec =
        gameSpec ??
        matchGame(game || goal, discovered) ??
        matchGame(`play from ${game || goal}`, discovered);
      if (!spec) {
        if (persistentRunner) {
          try {
            void persistentRunner.close();
          } catch {
            // best-effort close
          }
        }
        throw voiceSessionError("game_not_found", {
          game: game || goal,
          gamesDir,
        });
      }
      try {
        activeGameHandle = (launchGameFn ?? launchGame)(spec, {
          binary: config.games?.dosboxBinary ?? undefined,
          cycles: config.games?.cycles ?? null,
          sound: config.games?.sound !== false,
          windowWidth: config.games?.windowWidth ?? 960,
          windowHeight: config.games?.windowHeight ?? 600,
          baseWorkRoot: config.games?.baseWorkRoot || undefined,
          env,
        });
        const deadline = Date.now() + (config.games?.launchTimeoutMs ?? 15000);
        let sawWindow = false;
        while (Date.now() < deadline) {
          try {
            const d = axAdapter.dump({ pid: activeGameHandle.pid });
            const wb = d?.windowBounds;
            const wbOk =
              wb &&
              ((Number(wb.w) > 0 && Number(wb.h) > 0) ||
                (Array.isArray(wb) && Number(wb[2]) > 0 && Number(wb[3]) > 0));
            if (
              wbOk ||
              (Array.isArray(d?.nodes) && d.nodes.length > 0) ||
              (Array.isArray(d?.axNodes) && d.axNodes.length > 0)
            ) {
              sawWindow = true;
              break;
            }
          } catch {
            // Window not registered yet; retry until deadline.
          }
          sleepSyncMs(200);
        }
        if (!sawWindow) {
          throw voiceSessionError("game_window_timeout", {
            pid: activeGameHandle.pid,
          });
        }
        gamePerceiveScope = { app: GAME_APP_NAME, pid: activeGameHandle.pid };
        loopGoal = buildGameGoal(spec, game && game !== spec.title ? game : "");
      } catch (err) {
        if (activeGameHandle) {
          try {
            void Promise.resolve(
              (stopGameFn ?? stopGame)(activeGameHandle, { timeoutMs: 3000 }),
            ).catch(() => {});
          } catch {
            // best-effort cleanup
          }
        }
        if (persistentRunner) {
          try {
            void persistentRunner.close();
          } catch {
            // best-effort close
          }
        }
        throw err;
      }
    }
    const livePerceive = () =>
      perceiveLive({
        capture: captureAdapter,
        ax: axAdapter,
        ocr: typeof runOcr === "function" ? runOcr : undefined,
        ocrRunner: persistentRunner ?? undefined,
        ...(activeGameHandle
          ? { app: gamePerceiveScope.app, pid: gamePerceiveScope.pid }
          : {}),
        ocrFallbackBelow: config.live.ocrFallbackBelow,
        caps: config.caps,
        languages: config.ocr.languages,
        fast: config.ocr.mode === "fast",
        seq: seq++,
      });
    const controller = createJevController({
      transport: createLiveTransport({
        providers: config.providers,
        provider: config.provider,
        defaultTimeoutMs: config.timeouts.interactiveMs,
        env,
        fetchImpl: fetchImpl ?? undefined,
        baseDir,
      }),
      thresholds: activeGameHandle
        ? {
            ...GAME_THRESHOLDS,
            minActionProb:
              config.games?.minActionProb ?? GAME_THRESHOLDS.minActionProb,
          }
        : config.thresholds,
      safety,
      textQuestion: activeGameHandle ? false : config.textQuestion === true,
      autopilot: Boolean(activeGameHandle),
      allowedActions: GAME_ALLOWED_ACTIONS,
    });
    const liveDecide = ({ goal: goalText, state, frame, ownerNotes }) =>
      controller({
        goal: goalText,
        state,
        frameSeq: frame.seq,
        frame,
        ownerNotes,
      });
    const liveSender = createLiveSender({ run, enabled: true, safety });
    if (activeGameHandle) {
      try {
        liveSender({
          kind: "focus_window",
          params: {
            title: "",
            pid: activeGameHandle.pid,
            app: GAME_APP_NAME,
          },
        });
      } catch {
        // Loop can refocus on later steps.
      }
    }
    boundaries = {
      perceive: livePerceive,
      decide: liveDecide,
      sender: activeGameHandle
        ? createGameScopedSender(liveSender, {
            pid: activeGameHandle.pid,
            app: GAME_APP_NAME,
          })
        : liveSender,
    };
  }
  const executor = createExecutor({
    sender: boundaries.sender,
    safety,
    clock,
    goal: loopGoal,
    confirmationTtlMs: config.executor?.confirmationTtlMs,
    auditTypedText: config.executor?.auditTypedText,
  });
  const startedAt = now();
  const effectiveRunId =
    typeof runId === "string" && runId.trim()
      ? sanitizeRunId(runId)
      : sanitizeRunId(`voice-${kind}-${startedAt}`);
  const audit = createAuditLog({
    dir: runsDir,
    runId: effectiveRunId,
    auditTypedText: config.executor?.auditTypedText === true,
    clock,
  });

  let paused = false;
  const pauseWaiters = [];
  function pause() {
    paused = true;
  }
  function resume() {
    paused = false;
    while (pauseWaiters.length > 0) pauseWaiters.shift()();
  }
  function waitWhilePaused() {
    if (!paused) return Promise.resolve();
    return new Promise((resolve) => pauseWaiters.push(resolve));
  }

  let aborted = false;
  const wrappedPerceive = async () => {
    await waitWhilePaused();
    if (aborted) return null;
    return boundaries.perceive();
  };
  const wrappedDecide = (input) => {
    if (aborted) throw new Error("aborted");
    return boundaries.decide(input);
  };

  const loop = createControllerLoop({
    goal: loopGoal,
    runId: effectiveRunId,
    perceive: wrappedPerceive,
    decide: wrappedDecide,
    executor,
    audit,
    clock,
    auditTypedText: config.executor?.auditTypedText === true,
    limits: {
      maxSteps:
        Number.isInteger(maxSteps) && maxSteps >= 1
          ? maxSteps
          : activeGameHandle
            ? (config.games?.maxSteps ?? 120)
            : (config.loop?.maxSteps ?? DEFAULT_LOOP_LIMITS.maxSteps),
      maxConsecutiveRefusals: activeGameHandle
        ? (config.games?.maxConsecutiveRefusals ?? 5)
        : (config.loop?.maxConsecutiveRefusals ??
          DEFAULT_LOOP_LIMITS.maxConsecutiveRefusals),
      ...(activeGameHandle
        ? {
            stepIntervalMs: config.games?.stepIntervalMs ?? 250,
            maxDurationMs: config.games?.maxDurationMs ?? 300000,
          }
        : {}),
    },
    confirmationChannel: {
      dir: stateDir,
      pollMs: Number.isFinite(pollMs) && pollMs > 0 ? pollMs : DEFAULT_POLL_MS,
    },
  });

  function abort(reason = "owner_stop") {
    aborted = true;
    resume();
    return loop.abort(reason);
  }

  async function closeGameOnSettle() {
    if (activeGameHandle && keep === false && !gameStopped) {
      gameStopped = true;
      try {
        await (stopGameFn ?? stopGame)(activeGameHandle, { timeoutMs: 5000 });
      } catch {
        // best-effort cleanup on settle
      }
    }
  }

  const settled = Promise.resolve()
    .then(() => loop.run())
    .then(
      async (result) => {
        if (persistentRunner) {
          try {
            await persistentRunner.close();
          } catch {
            /* helper shutdown is best-effort on session settle */
          }
        }
        await closeGameOnSettle();
        return {
          ...result,
          auditPath: audit.path,
          runId: effectiveRunId,
        };
      },
      async (err) => {
        if (persistentRunner) {
          try {
            await persistentRunner.close();
          } catch {
            /* helper shutdown is best-effort on session settle */
          }
        }
        await closeGameOnSettle();
        return {
          goal,
          status: "error",
          reason: "session_error",
          error: {
            reason: "session_error",
            message: String(err?.message ?? err),
          },
          steps: [],
          summary: { steps: 0 },
          pending: null,
          auditPath: audit.path,
          runId: effectiveRunId,
        };
      },
    );

  function status() {
    const snap = loop.result();
    const last =
      snap.steps.length > 0 ? snap.steps[snap.steps.length - 1] : null;
    return {
      status: snap.status,
      reason: snap.reason ?? null,
      paused,
      steps: snap.steps.length,
      lastAction: last
        ? last.target != null
          ? `${last.action} ${last.target}`
          : last.action
        : null,
      pending: snap.pending ?? null,
      question: snap.question ?? null,
    };
  }

  // Close the game window on a stop or shutdown only when the caller passed
  // --no-keep and the session was a game-kind session; the default leaves
  // launched windows open.
  async function release({ keep: keepOpen = true } = {}) {
    if (keepOpen !== false) return { ok: true, skipped: true };
    if (kind !== "game") return { ok: true, skipped: true };
    if (!aborted) return { ok: true, skipped: true };
    if (activeGameHandle) {
      if (gameStopped) return { ok: true, alreadyStopped: true };
      gameStopped = true;
      try {
        const result = await (stopGameFn ?? stopGame)(activeGameHandle, {
          timeoutMs: 5000,
        });
        const ok = result?.ok !== false;
        log("voice_game_release", { goal: clipText(goal), ok });
        return { ok, result };
      } catch (err) {
        return { ok: false, error: String(err?.message ?? err) };
      }
    }
    try {
      const intent = planExecutor(
        { action: "key", key: "cmd+q", outcome: "act", reason: "no_keep" },
        { goal },
      );
      if (!intent?.ok) {
        return { ok: false, reason: intent?.reason ?? "invalid_intent" };
      }
      const result = await boundaries.sender(intent);
      const ok = result?.ok !== false;
      log("voice_session_release", { goal: clipText(goal), ok });
      return { ok, result };
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err) };
    }
  }

  return {
    goal,
    kind,
    game,
    keep,
    startedAt,
    runId: effectiveRunId,
    auditPath: audit.path,
    loop,
    settled,
    steer: (text) => loop.steer(text),
    pause,
    resume,
    abort,
    status,
    release,
  };
}

// ── Voice child spawn and IPC ───────────────────────────────────────────────

/** Default voice child factory: `node <clientPath>` with the bridged env.
 *  Kept as a named export so tests can inject a fake node script or a fake
 *  child object instead of starting audio or a network connection. */
export function defaultSpawnVoiceChild({ env, clientPath, nodePath } = {}) {
  const node = nodePath || process.execPath;
  return spawn(node, [clientPath], {
    env: { FISH_VOICE_UI: "off", ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function appendDriverLog(file, kind, data) {
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const line = `${new Date().toISOString()} ${kind}${
      data && typeof data === "object" && Object.keys(data).length > 0
        ? ` ${JSON.stringify(data)}`
        : ""
    }\n`;
    appendFileSync(file, line, { mode: 0o600 });
  } catch {
    /* a log write failure never takes the voice driver down */
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function withTimeout(promise, ms) {
  if (!Number.isFinite(ms) || ms <= 0) {
    return Promise.resolve(promise).then(
      (value) => ({ ok: true, value }),
      (error) => ({ ok: false, error }),
    );
  }
  let timer = null;
  return Promise.race([
    Promise.resolve(promise).then(
      (value) => ({ ok: true, value }),
      (error) => ({ ok: false, error }),
    ),
    new Promise((resolveDone) => {
      timer = setTimeout(() => resolveDone({ ok: false, timeout: true }), ms);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Create the controller voice driver: spawn the voice child, read its JSON
 * IPC lines, route each ask, manage the single active controller session and
 * keep voice-status.json fresh. Returns a handle exposing `done` (resolves
 * when the child exits or the driver stops), `shutdown`, `tick`, `handleLine`,
 * `status`, `child` and `send`.
 */
export function createVoiceDriver({
  voiceDir,
  runsDir,
  stateDir,
  env = process.env,
  config = null,
  log = () => {},
  childFactory = defaultSpawnVoiceChild,
  voiceClientPath = null,
  sessionRunner = null,
  sessionDeps = null,
  chatAnswer = null,
  now = Date.now,
  pollMs = DEFAULT_POLL_MS,
  statusHeartbeatMs = STATUS_HEARTBEAT_MS,
  childListeningStaleMs = CHILD_LISTENING_STALE_MS,
  maxSteps = null,
  keep = true,
  pid = process.pid,
  zshenvText = undefined,
  home = null,
  fishKey = null,
  logFile = null,
  settleTimeoutMs = DEFAULT_SETTLE_TIMEOUT_MS,
  childStopTimeoutMs = DEFAULT_CHILD_STOP_TIMEOUT_MS,
  childKillTimeoutMs = DEFAULT_CHILD_KILL_TIMEOUT_MS,
  installSignals = false,
  watchParentStdin = false,
  parentInput = null,
} = {}) {
  if (typeof voiceDir !== "string" || !voiceDir.trim()) {
    throw new Error("voice driver: voiceDir is required");
  }
  if (typeof stateDir !== "string" || !stateDir.trim()) {
    throw new Error("voice driver: stateDir is required");
  }
  if (typeof runsDir !== "string" || !runsDir.trim()) {
    throw new Error("voice driver: runsDir is required");
  }
  const cfg = config ?? loadConfig({ env }).config;
  const clientPath = voiceClientPath || defaultVoiceClientPath({ env });
  const keyRequired = requiresFishKey(clientPath);
  const resolvedKey =
    typeof fishKey === "string" && fishKey.trim()
      ? { key: fishKey.trim(), source: "provided" }
      : resolveFishKey({ env, zshenvText, home });
  if (keyRequired && !resolvedKey.key) {
    const err = new Error(
      "FISH_API_KEY not found in the environment or ~/.zshenv",
    );
    err.code = "missing_fish_api_key";
    throw err;
  }
  const effectiveLogFile =
    logFile === null ? join(voiceDir, VOICE_DRIVER_LOG) : logFile;
  const emitLog = (kind, data) => {
    appendDriverLog(effectiveLogFile, kind, data);
    try {
      log(kind, data);
    } catch {
      /* a log consumer error never stops the driver */
    }
  };

  const runner =
    typeof sessionRunner === "function"
      ? sessionRunner
      : (ctx) =>
          createLiveSession({
            ...ctx,
            config: cfg,
            env,
            runsDir,
            stateDir,
            maxSteps,
            keep,
            log: emitLog,
            ...(sessionDeps ?? {}),
          });

  const idleEnv = env.FISH_VOICE_IDLE_DISCONNECT_MS;
  const idleValue =
    idleEnv !== undefined && String(idleEnv).trim() !== ""
      ? Number(idleEnv)
      : VOICE_IDLE_DISCONNECT_DEFAULT_MS;
  const childEnv = {
    ...env,
    FISH_VOICE_DIR: voiceDir,
    FISH_VOICE_CONTROLLER_MODE: "1",
    FISH_VOICE_IDLE_DISCONNECT_MS: String(
      Number.isFinite(idleValue) && idleValue >= 0
        ? idleValue
        : VOICE_IDLE_DISCONNECT_DEFAULT_MS,
    ),
    FISH_VOICE_SPK_MIN_DURATION_SEC:
      env.FISH_VOICE_SPK_MIN_DURATION_SEC !== undefined &&
      String(env.FISH_VOICE_SPK_MIN_DURATION_SEC).trim() !== ""
        ? String(env.FISH_VOICE_SPK_MIN_DURATION_SEC)
        : String(VOICE_SPEAKER_MIN_DURATION_DEFAULT_SEC),
  };
  // Controller mode never cuts an open answer off at a 180 s session cap; the
  // credit floor and daily spend guards stay on. An explicit user value wins.
  const creditGuardDefaults = {
    FISH_VOICE_CREDIT_GUARD: "on",
    FISH_VOICE_MIN_CREDIT_USD: "0.50",
    FISH_VOICE_MAX_SESSION_SEC: "0",
    FISH_VOICE_DAILY_MAX_SPEND_USD: "1.00",
  };
  for (const [name, fallback] of Object.entries(creditGuardDefaults)) {
    if (env[name] === undefined || String(env[name]).trim() === "") {
      childEnv[name] = fallback;
    }
  }
  if (!childEnv.FISH_API_KEY && resolvedKey.key) {
    childEnv.FISH_API_KEY = resolvedKey.key;
  }
  const child = childFactory({
    env: childEnv,
    clientPath,
    nodePath: process.execPath,
    args: [clientPath],
  });

  const startedAtIso = new Date(now()).toISOString();
  const status = {
    running: true,
    listening: false,
    pid: Number.isInteger(pid) ? pid : null,
    startedAt: startedAtIso,
    updatedAt: startedAtIso,
    lastAsk: null,
    lastReply: null,
    activeSession: null,
    pendingConfirmId: null,
  };

  let active = null;
  let shuttingDown = false;
  let doneResolved = false;
  let lastUtteranceText = "";
  const chatHistory = [];
  let defaultChatAnswer = null;
  let resolveDone = null;
  const done = new Promise((resolveP) => {
    resolveDone = resolveP;
  });
  let tickTimer = null;
  let lastStatusWriteAt = Date.now();
  let lastChildListeningAt = null;
  const childListeningLimitMs =
    Number.isFinite(childListeningStaleMs) && childListeningStaleMs > 0
      ? childListeningStaleMs
      : CHILD_LISTENING_STALE_MS;
  let lines = null;
  let stderrLines = null;
  let parentLines = null;
  let shutdownPromise = null;
  let fatalSeen = false;
  let stopEpoch = 0;
  let lifecycle = Promise.resolve();
  let announcedConfirmId = null;
  let expiredConfirmId = null;
  const signalHandlers = [];

  function writeStatus() {
    status.updatedAt = new Date(now()).toISOString();
    try {
      writeVoiceStatus(stateDir, status);
      lastStatusWriteAt = Date.now();
    } catch (err) {
      emitLog("voice_status_error", {
        error: clipText(String(err?.message ?? err)),
      });
    }
  }

  function sendChild(message) {
    try {
      const stdin = child?.stdin;
      if (!stdin || stdin.destroyed || stdin.writable === false) return false;
      stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch (err) {
      emitLog("voice_ipc_write_error", {
        error: clipText(String(err?.message ?? err)),
      });
      return false;
    }
  }

  function reply(id, text) {
    const value = String(text ?? "");
    sendChild({ type: "answer", id, text: value });
    status.lastReply = {
      text: clipText(value),
      at: new Date(now()).toISOString(),
    };
    writeStatus();
    emitLog("voice_reply", {
      id: typeof id === "string" ? id : null,
      chars: value.length,
    });
  }

  function say(text) {
    const value = String(text ?? "").trim();
    if (!value) return false;
    const sent = sendChild({ type: "say", text: value });
    emitLog("voice_say", { chars: value.length, sent });
    return sent;
  }

  function finish(result) {
    if (doneResolved) return;
    doneResolved = true;
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    try {
      lines?.close?.();
    } catch {
      /* stream already closed */
    }
    try {
      stderrLines?.close?.();
    } catch {
      /* stream already closed */
    }
    try {
      parentLines?.close?.();
    } catch {
      /* stream already closed */
    }
    for (const [name, handler] of signalHandlers.splice(0)) {
      try {
        process.removeListener(name, handler);
      } catch {
        /* signal listener cleanup is best-effort */
      }
    }
    resolveDone(result);
  }

  function setActiveSession(session) {
    if (!session) {
      status.activeSession = null;
    } else {
      status.activeSession = {
        goal: clipText(session.goal),
        steps: 0,
        startedAt: new Date(
          Number.isFinite(session.startedAt) ? session.startedAt : now(),
        ).toISOString(),
      };
    }
    writeStatus();
  }

  function readSessionState(session) {
    try {
      const snapshot = session?.status?.();
      if (snapshot && typeof snapshot === "object") return snapshot;
    } catch {
      /* a status read failure leaves the last known value */
    }
    return null;
  }

  function refreshSteps() {
    if (!active || !status.activeSession) return;
    const snapshot = readSessionState(active);
    if (!snapshot) return;
    const stepsNumber = Number(snapshot.steps);
    const steps =
      Number.isFinite(stepsNumber) && stepsNumber > 0
        ? Math.trunc(stepsNumber)
        : 0;
    if (steps !== status.activeSession.steps) {
      status.activeSession.steps = steps;
      writeStatus();
    }
  }

  function safeReadPending() {
    try {
      return readPending(stateDir);
    } catch {
      return null;
    }
  }

  function buildStatusText() {
    const sessionSnapshot = active ? readSessionState(active) : null;
    const session = active
      ? {
          goal: active.goal,
          status: sessionSnapshot?.status ?? "running",
          paused: sessionSnapshot?.paused === true,
          steps: Number.isFinite(Number(sessionSnapshot?.steps))
            ? Number(sessionSnapshot.steps)
            : 0,
          lastAction: sessionSnapshot?.lastAction ?? null,
          pending: sessionSnapshot?.pending ?? null,
        }
      : null;
    return formatStatusText({ session, pending: safeReadPending() });
  }

  function unexpiredPending() {
    const pending = safeReadPending();
    if (!pending || typeof pending !== "object") return null;
    if (isPendingExpired(pending, now())) return null;
    return pending;
  }

  function chatGoalStatus() {
    const pending = unexpiredPending();
    const sessionSnapshot = active ? readSessionState(active) : null;
    if (!active && !pending) return null;
    if (!active) {
      return {
        running: false,
        goal: null,
        status: "idle",
        steps: 0,
        lastAction: null,
        pendingConfirm: true,
      };
    }
    return {
      running: true,
      goal: active.goal,
      status: sessionSnapshot?.status ?? "running",
      steps: Number.isFinite(Number(sessionSnapshot?.steps))
        ? Number(sessionSnapshot.steps)
        : 0,
      lastAction: sessionSnapshot?.lastAction ?? null,
      pendingConfirm: Boolean(pending),
    };
  }

  function appendChatHistory(role, content) {
    const text = String(content ?? "")
      .trim()
      .slice(0, 4000);
    if (!text) return;
    chatHistory.push({ role, content: text });
    while (chatHistory.length > CHAT_HISTORY_TURNS) chatHistory.shift();
  }

  function resolveChatAnswer() {
    if (typeof chatAnswer === "function") return chatAnswer;
    if (!defaultChatAnswer) defaultChatAnswer = createChatBrain({ env });
    return defaultChatAnswer;
  }

  async function handleChatAsk(id, route) {
    const question =
      typeof route.text === "string" && route.text.trim()
        ? route.text.trim()
        : String(route.text ?? "").trim();
    const lang = route.language === "ru" ? "ru" : languageOf(question);
    if (route.chatKind === "time" && typeof route.answer === "string") {
      const startedAt = Date.now();
      reply(id, route.answer);
      appendChatHistory("user", question);
      appendChatHistory("assistant", route.answer);
      emitLog("voice_chat_answer", {
        id,
        ok: true,
        reason: "local_time",
        chars: route.answer.length,
        latency_ms: Date.now() - startedAt,
      });
      return;
    }
    const startedAt = Date.now();
    let result = null;
    try {
      const answer = resolveChatAnswer();
      result = await answer({
        text: question,
        history: chatHistory.slice(-CHAT_HISTORY_TURNS),
        goalStatus: chatGoalStatus(),
      });
    } catch (err) {
      result = {
        ok: false,
        reason: "driver_error",
        text: CHAT_FAILURE_TEXT[lang] ?? CHAT_FAILURE_TEXT.en,
      };
    }
    if (
      !result ||
      typeof result !== "object" ||
      typeof result.text !== "string" ||
      !result.text.trim()
    ) {
      result = {
        ok: false,
        reason: "invalid_result",
        text: CHAT_FAILURE_TEXT[lang] ?? CHAT_FAILURE_TEXT.en,
      };
    }
    const answerText = result.text.trim();
    reply(id, answerText);
    appendChatHistory("user", question);
    appendChatHistory("assistant", answerText);
    emitLog("voice_chat_answer", {
      id,
      ok: result.ok === true,
      reason: typeof result.reason === "string" ? result.reason : null,
      chars: answerText.length,
      latency_ms: Date.now() - startedAt,
    });
  }

  function checkMailbox() {
    if (shuttingDown) return;
    const pending = safeReadPending();
    const at = now();
    if (pending && isPendingExpired(pending, at)) {
      if (status.pendingConfirmId !== pending.confirmId) {
        status.pendingConfirmId = pending.confirmId;
        writeStatus();
      }
      if (expiredConfirmId !== pending.confirmId) {
        expiredConfirmId = pending.confirmId;
        emitLog("voice_confirm_expired", { confirmId: pending.confirmId });
        say(`Confirmation expired: ${clipText(pending.confirmId, 80)}.`);
      }
      return;
    }
    if (!pending) {
      if (status.pendingConfirmId !== null) {
        status.pendingConfirmId = null;
        writeStatus();
      }
      if (!active) {
        announcedConfirmId = null;
        expiredConfirmId = null;
      }
      return;
    }
    if (status.pendingConfirmId !== pending.confirmId) {
      status.pendingConfirmId = pending.confirmId;
      writeStatus();
    }
    if (announcedConfirmId !== pending.confirmId) {
      announcedConfirmId = pending.confirmId;
      expiredConfirmId = null;
      emitLog("voice_confirm_pending", { confirmId: pending.confirmId });
      say(describePending(pending, at));
    }
  }

  const statusHeartbeat =
    typeof statusHeartbeatMs === "number" && statusHeartbeatMs > 0
      ? statusHeartbeatMs
      : STATUS_HEARTBEAT_MS;
  function tick() {
    if (
      !shuttingDown &&
      status.listening === true &&
      (lastChildListeningAt === null ||
        Date.now() - lastChildListeningAt > childListeningLimitMs)
    ) {
      status.listening = false;
      emitLog("listening", {
        listening: false,
        reason: "child_liveness_stale",
      });
      writeStatus();
    }
    refreshSteps();
    checkMailbox();
    if (!shuttingDown && Date.now() - lastStatusWriteAt >= statusHeartbeat) {
      writeStatus();
      lastStatusWriteAt = Date.now();
    }
  }

  async function abortAndSettle(session, { close = false } = {}) {
    if (!session) return null;
    if (active === session) {
      active = null;
      status.activeSession = null;
      status.pendingConfirmId = null;
      writeStatus();
    }
    session.abortedByDriver = true;
    try {
      session.abort?.("owner_stop");
    } catch (err) {
      emitLog("voice_session_abort_error", {
        error: clipText(String(err?.message ?? err)),
      });
    }
    const waited = await withTimeout(
      Promise.resolve(session.settled),
      settleTimeoutMs,
    );
    if (waited && waited.timeout === true) {
      emitLog("voice_session_settle_timeout", {
        goal: clipText(session.goal),
        timeout_ms: settleTimeoutMs,
      });
    } else if (waited && waited.ok === false) {
      emitLog("voice_session_settle_error", {
        error: clipText(String(waited.error?.message ?? waited.error)),
      });
    }
    if (close) {
      try {
        await session.release?.({ keep });
      } catch (err) {
        emitLog("voice_session_release_error", {
          error: clipText(String(err?.message ?? err)),
        });
      }
    }
    return session;
  }

  function onSessionSettled(session, result) {
    if (active === session) {
      active = null;
      status.activeSession = null;
      status.pendingConfirmId = null;
      writeStatus();
    }
    emitLog("voice_session_settled", {
      goal: clipText(session.goal),
      status: typeof result?.status === "string" ? result.status : null,
      reason: typeof result?.reason === "string" ? result.reason : null,
      steps: Array.isArray(result?.steps) ? result.steps.length : null,
    });
    if (session.abortedByDriver || shuttingDown) return;
    const lang =
      session.voiceLang ??
      (languageOf(lastUtteranceText) === "ru" ||
      languageOf(session.goal) === "ru"
        ? "ru"
        : "en");
    const speech = sessionSettledSpeech(session.goal, result, lang);
    if (speech) say(speech);
  }

  async function startSession({ goal, kind = null, game = null }) {
    const classified = kind ? { kind, game: game ?? null } : classifyGoal(goal);
    const ctx = {
      goal,
      kind: classified.kind,
      game: classified.game,
      runsDir,
      stateDir,
      voiceDir,
      config: cfg,
      env,
      startedAt: now(),
    };
    const session = await runner(ctx);
    if (!session || typeof session !== "object") {
      throw new Error("session runner returned no session handle");
    }
    if (typeof session.goal !== "string" || !session.goal) session.goal = goal;
    if (typeof session.kind !== "string") session.kind = classified.kind;
    if (session.game === undefined) session.game = classified.game;
    if (!Number.isFinite(session.startedAt)) session.startedAt = now();
    if (typeof session.voiceLang !== "string") {
      session.voiceLang =
        languageOf(lastUtteranceText) === "ru" || languageOf(goal) === "ru"
          ? "ru"
          : "en";
    }
    active = session;
    announcedConfirmId = null;
    expiredConfirmId = null;
    setActiveSession(session);
    emitLog("voice_session_started", {
      goal: clipText(session.goal),
      kind: session.kind,
      steps: 0,
    });
    Promise.resolve(session.settled).then(
      (result) => onSessionSettled(session, result),
      (err) =>
        onSessionSettled(session, {
          status: "error",
          reason: "session_rejected",
          error: String(err?.message ?? err),
        }),
    );
    return session;
  }

  function enqueueLifecycle(fn) {
    const next = lifecycle.then(
      () => fn(),
      () => fn(),
    );
    lifecycle = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  function requestSessionStart({ goal, kind = null, game = null }) {
    const epoch = stopEpoch;
    return enqueueLifecycle(async () => {
      if (epoch !== stopEpoch || shuttingDown) {
        return { ok: false, reason: "superseded" };
      }
      const previous = active;
      if (previous) {
        await abortAndSettle(previous, { close: false });
        if (epoch !== stopEpoch || shuttingDown) {
          return { ok: false, reason: "superseded" };
        }
      }
      try {
        const session = await startSession({ goal, kind, game });
        return { ok: true, session };
      } catch (err) {
        const message = String(err?.message ?? err);
        emitLog("voice_session_start_error", {
          goal: clipText(goal),
          error: clipText(message),
        });
        return { ok: false, reason: "start_failed", error: message };
      }
    });
  }

  async function stopCommand(id) {
    stopEpoch += 1;
    const session = active;
    if (!session) {
      status.pendingConfirmId = null;
      writeStatus();
      reply(id, "Nothing is running.");
      return;
    }
    const settling = abortAndSettle(session, { close: !keep });
    reply(id, "Stopped.");
    await settling;
  }

  function handleConfirmAnswer(id, ok) {
    const pending = safeReadPending();
    if (!pending) {
      reply(id, "There is no pending confirmation.");
      return;
    }
    const result = answerConfirm(stateDir, {
      confirmId: pending.confirmId,
      ok,
      now: now(),
    });
    if (result?.refused === true) {
      emitLog("voice_confirm_refused", {
        id,
        reason: result.reason ?? "unknown",
      });
      reply(id, confirmRefusalText(result.reason));
      return;
    }
    emitLog("voice_confirm_answer", {
      id,
      confirmId: pending.confirmId,
      ok,
    });
    if (status.pendingConfirmId === pending.confirmId) {
      status.pendingConfirmId = null;
      writeStatus();
    }
    reply(id, ok ? "Confirmed." : "Declined.");
  }

  async function startFromAsk(id, goal, kind = null, game = null) {
    const started = await requestSessionStart({ goal, kind, game });
    if (started.ok) {
      reply(id, startingAck(goal));
      return started;
    }
    if (started.reason === "superseded") {
      reply(id, "Cancelled.");
      return started;
    }
    reply(id, `I could not start that: ${started.error}`);
    return started;
  }

  async function dispatchGoalAsk(id, route) {
    const pending = unexpiredPending();
    if (pending) {
      reply(id, pendingReminderText(pending, route.language));
      return;
    }
    const directiveText =
      typeof route.text === "string" ? route.text : String(route.goal ?? "");
    if (active) {
      if (isSteeringDirective(directiveText)) {
        let steerResult = null;
        try {
          steerResult = active.steer?.(route.text);
        } catch (err) {
          emitLog("voice_steer_error", {
            error: clipText(String(err?.message ?? err)),
          });
        }
        if (
          steerResult &&
          typeof steerResult === "object" &&
          steerResult.ok === false &&
          steerResult.reason === "loop_finished"
        ) {
          active = null;
          status.activeSession = null;
          status.pendingConfirmId = null;
          writeStatus();
        } else {
          reply(id, steeringAck(directiveText));
          return;
        }
      }
    }
    const goal =
      typeof route.goal === "string" && route.goal ? route.goal : directiveText;
    const classified = route.kind
      ? { kind: route.kind, game: route.game ?? null }
      : classifyGoal(goal);
    await startFromAsk(id, goal, classified.kind, classified.game);
  }

  async function dispatchAsk(id, request, route) {
    switch (route.intent) {
      case "none":
        reply(id, "I did not catch that.");
        return;
      case "stop":
        await stopCommand(id);
        return;
      case "pause": {
        if (!active) {
          reply(id, "Nothing is running.");
          return;
        }
        try {
          active.pause?.();
        } catch (err) {
          emitLog("voice_pause_error", {
            error: clipText(String(err?.message ?? err)),
          });
        }
        reply(id, "Paused.");
        return;
      }
      case "resume": {
        if (!active) {
          reply(id, "Nothing is running.");
          return;
        }
        try {
          active.resume?.();
        } catch (err) {
          emitLog("voice_resume_error", {
            error: clipText(String(err?.message ?? err)),
          });
        }
        reply(id, "Resumed.");
        return;
      }
      case "confirm":
        handleConfirmAnswer(id, route.ok);
        return;
      case "status":
        reply(id, buildStatusText());
        return;
      case "help":
        reply(id, HELP_TEXT);
        return;
      case "chat":
        await handleChatAsk(id, route);
        return;
      case "new_goal":
        await startFromAsk(id, route.goal, route.kind, route.game);
        return;
      case "goal":
      case "free":
        await dispatchGoalAsk(id, route);
        return;
      default:
        reply(id, "I did not catch that.");
    }
  }

  async function handleAsk(msg) {
    const id = typeof msg?.id === "string" && msg.id ? msg.id : null;
    if (!id) {
      emitLog("voice_ask_ignored", { reason: "missing_id" });
      return;
    }
    if (shuttingDown) {
      reply(id, "Shutting down.");
      return;
    }
    const request = typeof msg.request === "string" ? msg.request.trim() : "";
    status.lastAsk = {
      text: clipText(request),
      at: new Date(now()).toISOString(),
    };
    writeStatus();
    emitLog("voice_ask", {
      id,
      chars: request.length,
      speaker:
        msg.speaker && typeof msg.speaker === "object"
          ? (msg.speaker.personId ?? null)
          : null,
    });
    const route = classifyVoiceRequest(request, { active });
    lastUtteranceText = request;
    try {
      await dispatchAsk(id, request, route);
    } catch (err) {
      const message = `Voice controller error: ${String(err?.message ?? err)}`;
      emitLog("voice_ask_error", { id, error: clipText(message) });
      reply(id, message);
    }
  }

  function handleLine(line) {
    const trimmed = String(line ?? "").trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      emitLog("voice_ipc_bad_line", { chars: trimmed.length });
      return;
    }
    if (!isObject(msg)) return;
    if (msg.type === "ask") {
      void handleAsk(msg);
      return;
    }
    if (msg.type === "listening") {
      lastChildListeningAt = Date.now();
      const nextListening = msg.listening === true && !shuttingDown;
      if (status.listening !== nextListening) {
        status.listening = nextListening;
        emitLog("listening", {
          listening: nextListening,
          reason: msg.reason ? clipText(String(msg.reason), 80) : null,
          connection: msg.connection
            ? clipText(String(msg.connection), 40)
            : null,
        });
        writeStatus();
      }
      return;
    }
    if (msg.type === "guard") {
      const phase = msg.phase === "resumed" ? "resumed" : "blocked";
      const reason = msg.reason ? clipText(String(msg.reason), 80) : null;
      const message = clipText(String(msg.message ?? ""), STATUS_TEXT_MAX);
      emitLog("voice_guard", { phase, reason, message });
      const currentText = status.lastReply?.text ?? "";
      const writeGuardReply =
        phase === "blocked"
          ? currentText !== message
          : currentText.startsWith("Voice paused:") && currentText !== message;
      if (writeGuardReply) {
        status.lastReply = {
          text: message,
          at: new Date(now()).toISOString(),
        };
        writeStatus();
      }
      return;
    }
    if (msg.type === "fatal") {
      fatalSeen = true;
      const message = clipText(String(msg.message ?? ""), STATUS_TEXT_MAX);
      status.listening = false;
      status.lastReply = {
        text: clipText(`Voice error: ${message}`),
        at: new Date(now()).toISOString(),
      };
      writeStatus();
      emitLog("voice_error", { message });
      return;
    }
    if (msg.type === "closed" || msg.type === "state") {
      emitLog("voice_child_event", { type: String(msg.type) });
    }
  }

  function waitForChildExit(ms) {
    if (!child || child.exitCode != null) return Promise.resolve(true);
    if (typeof child.once !== "function") return Promise.resolve(false);
    return new Promise((resolveExit) => {
      let timer = null;
      const onExit = () => {
        if (timer) clearTimeout(timer);
        resolveExit(true);
      };
      child.once("exit", onExit);
      timer = setTimeout(() => {
        timer = null;
        try {
          child.removeListener?.("exit", onExit);
        } catch {
          /* listener already gone */
        }
        resolveExit(child.exitCode != null);
      }, ms);
      timer.unref?.();
    });
  }

  function onChildExit(code, signal) {
    emitLog("voice_child_exit", {
      code: code ?? null,
      signal: signal ?? null,
      shuttingDown,
    });
    if (shuttingDown) return;
    if (status.listening) {
      status.listening = false;
      emitLog("listening", { listening: false, reason: "child_exit" });
    }
    if (!fatalSeen) {
      const message = clipText(
        `voice child exited (${code ?? signal ?? "unknown"})`,
      );
      status.lastReply = {
        text: `Voice error: ${message}`,
        at: new Date(now()).toISOString(),
      };
      emitLog("voice_error", { message });
    }
    shuttingDown = true;
    void (async () => {
      const session = active;
      active = null;
      status.activeSession = null;
      status.pendingConfirmId = null;
      status.listening = false;
      status.running = false;
      writeStatus();
      if (session) await abortAndSettle(session, { close: !keep });
      finish({
        ok: false,
        reason: "voice_child_exited",
        code: code ?? null,
        signal: signal ?? null,
      });
    })();
  }

  function shutdown(reason = "shutdown") {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      shuttingDown = true;
      emitLog("voice_shutdown", { reason });
      stopEpoch += 1;
      const session = active;
      active = null;
      status.activeSession = null;
      status.pendingConfirmId = null;
      status.listening = false;
      status.running = false;
      writeStatus();
      if (session) await abortAndSettle(session, { close: !keep });
      if (child && child.exitCode == null) {
        sendChild({ type: "stop" });
        const exited = await waitForChildExit(childStopTimeoutMs);
        if (!exited && child.exitCode == null) {
          try {
            child.kill("SIGTERM");
          } catch {
            /* child already gone */
          }
          const exitedTerm = await waitForChildExit(childKillTimeoutMs);
          if (!exitedTerm && child.exitCode == null) {
            try {
              child.kill("SIGKILL");
            } catch {
              /* child already gone */
            }
          }
        }
      }
      const result = {
        ok: true,
        reason,
        code: child?.exitCode ?? null,
        signal: child?.signalCode ?? null,
      };
      finish(result);
      return result;
    })();
    return shutdownPromise;
  }

  if (child?.stdout && typeof child.stdout.on === "function") {
    lines = readline.createInterface({ input: child.stdout });
    lines.on("line", handleLine);
  }
  if (child?.stderr && typeof child.stderr.on === "function") {
    stderrLines = readline.createInterface({ input: child.stderr });
    stderrLines.on("line", (line) => {
      const text = clipText(String(line ?? "").trim());
      if (text) emitLog("voice_stderr", { text });
    });
  }
  if (child?.on) {
    child.on("exit", (code, signal) => onChildExit(code, signal));
    child.on("error", (err) => {
      emitLog("voice_child_error", {
        error: clipText(String(err?.message ?? err)),
      });
      if (!shuttingDown) void shutdown("voice_child_error");
    });
  }
  if (child?.stdin && typeof child.stdin.on === "function") {
    child.stdin.on("error", () => {
      /* broken pipe is reported by the child exit */
    });
  }
  if (watchParentStdin && parentInput) {
    parentLines = readline.createInterface({ input: parentInput });
    parentLines.on("line", (line) => {
      const trimmed = String(line ?? "").trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed);
        if (isObject(msg) && msg.type === "stop") {
          void shutdown("parent_stop");
        }
      } catch {
        /* parent lines that are not stop commands are ignored */
      }
    });
    parentLines.on("close", () => {
      void shutdown("parent_eof");
    });
  }
  if (installSignals) {
    for (const [name, reason] of [
      ["SIGINT", "sigint"],
      ["SIGTERM", "sigterm"],
    ]) {
      const handler = () => {
        void shutdown(reason);
      };
      process.on(name, handler);
      signalHandlers.push([name, handler]);
    }
  }
  if (Number.isFinite(pollMs) && pollMs > 0) {
    tickTimer = setInterval(tick, pollMs);
    tickTimer.unref?.();
  }
  writeStatus();

  return {
    done,
    child,
    status: () => normalizeVoiceStatus(status),
    handleLine,
    handleAsk,
    tick,
    shutdown,
    send: sendChild,
    say,
    reply,
    activeSession: () => active,
    checkMailbox,
    refreshSteps,
    log: emitLog,
  };
}

// ── Plan and top-level runner ──────────────────────────────────────────────

export function buildVoicePlan({
  voiceDir,
  stateDir,
  runsDir,
  voiceClientPath,
  keyResult = { key: null, source: null },
  config = null,
  enable = false,
  maxSteps = null,
  keep = true,
} = {}) {
  return {
    dryRun: true,
    voiceDir,
    voiceClient: voiceClientPath,
    voiceClientExists:
      typeof voiceClientPath === "string" ? existsSync(voiceClientPath) : false,
    stateDir,
    statusFile:
      typeof stateDir === "string" ? join(stateDir, VOICE_STATUS_FILE) : null,
    confirmStateDir: stateDir,
    runsDir,
    keyPresent: Boolean(keyResult?.key),
    keySource: keyResult?.source ?? null,
    keyRequired: requiresFishKey(voiceClientPath),
    liveEnabled: config?.live?.enabled === true,
    enable: enable === true,
    maxSteps:
      Number.isInteger(maxSteps) && maxSteps >= 1
        ? maxSteps
        : (config?.loop?.maxSteps ?? null),
    keep: keep !== false,
    ipc: { in: ["ask"], out: ["answer", "say"] },
    router: [
      "stop",
      "pause",
      "resume",
      "confirm",
      "status",
      "help",
      "chat",
      "new_goal",
      "goal",
      "free",
    ],
  };
}

/**
 * Resolve everything a voice run needs and build a plan without side effects.
 * Used by the CLI dry run and by the live start so both agree on paths, key
 * presence (boolean only) and the client resolution.
 */
export function prepareVoice({
  env = process.env,
  config = null,
  voiceDir = null,
  stateDir = null,
  runsDir = null,
  voiceClientPath = null,
  zshenvText = undefined,
  home = null,
  enable = false,
  maxSteps = null,
  keep = true,
} = {}) {
  const cfg = config ?? loadConfig({ env }).config;
  const resolvedVoiceDir = resolveVoiceDir({ env, voiceDir });
  const resolvedStateDir = resolveVoiceStateDir({
    env,
    stateDir,
    config: cfg,
  });
  const resolvedRunsDir = resolveVoiceRunsDir({
    env,
    runsDir,
    config: cfg,
    stateDir: resolvedStateDir,
  });
  const resolvedClientPath = voiceClientPath || defaultVoiceClientPath({ env });
  const keyResult = resolveFishKey({ env, zshenvText, home });
  const plan = buildVoicePlan({
    voiceDir: resolvedVoiceDir,
    stateDir: resolvedStateDir,
    runsDir: resolvedRunsDir,
    voiceClientPath: resolvedClientPath,
    keyResult,
    config: cfg,
    enable,
    maxSteps,
    keep,
  });
  return {
    config: cfg,
    voiceDir: resolvedVoiceDir,
    stateDir: resolvedStateDir,
    runsDir: resolvedRunsDir,
    voiceClientPath: resolvedClientPath,
    keyResult,
    plan,
  };
}

/**
 * Run the voice driver to completion: resolves with the driver result when
 * the child exits or a shutdown reason fires. A missing FISH_API_KEY is a
 * refusal object, never a thrown key or a silent crash.
 */
export async function runVoiceDriver({
  env = process.env,
  config = null,
  voiceDir = null,
  stateDir = null,
  runsDir = null,
  voiceClientPath = null,
  enable = false,
  maxSteps = null,
  keep = true,
  zshenvText = undefined,
  home = null,
  fishKey = null,
  log = () => {},
  now = Date.now,
  pollMs = DEFAULT_POLL_MS,
  childFactory = defaultSpawnVoiceChild,
  sessionRunner = null,
  sessionDeps = null,
  chatAnswer = null,
  logFile = null,
  settleTimeoutMs = DEFAULT_SETTLE_TIMEOUT_MS,
  childStopTimeoutMs = DEFAULT_CHILD_STOP_TIMEOUT_MS,
  childKillTimeoutMs = DEFAULT_CHILD_KILL_TIMEOUT_MS,
  installSignals = false,
  watchParentStdin = false,
  parentInput = null,
  dryRun = false,
} = {}) {
  const prepared = prepareVoice({
    env,
    config,
    voiceDir,
    stateDir,
    runsDir,
    voiceClientPath,
    zshenvText,
    home,
    enable,
    maxSteps,
    keep,
  });
  if (dryRun) {
    return { dryRun: true, plan: prepared.plan };
  }
  if (
    requiresFishKey(prepared.voiceClientPath) &&
    !prepared.keyResult.key &&
    !(typeof fishKey === "string" && fishKey.trim())
  ) {
    return {
      ok: false,
      refused: true,
      reason: "missing_fish_api_key",
      error: "FISH_API_KEY not found in the environment or ~/.zshenv",
      plan: prepared.plan,
    };
  }
  let driver;
  try {
    driver = createVoiceDriver({
      voiceDir: prepared.voiceDir,
      stateDir: prepared.stateDir,
      runsDir: prepared.runsDir,
      env,
      config: prepared.config,
      log,
      childFactory,
      voiceClientPath: prepared.voiceClientPath,
      sessionRunner,
      sessionDeps,
      chatAnswer,
      now,
      pollMs,
      maxSteps,
      keep,
      zshenvText,
      home,
      fishKey: fishKey ?? prepared.keyResult.key,
      logFile,
      settleTimeoutMs,
      childStopTimeoutMs,
      childKillTimeoutMs,
      installSignals,
      watchParentStdin,
      parentInput,
    });
  } catch (err) {
    return {
      ok: false,
      refused: true,
      reason:
        err?.code === "missing_fish_api_key"
          ? "missing_fish_api_key"
          : "voice_start_failed",
      error: String(err?.message ?? err),
      plan: prepared.plan,
    };
  }
  const result = await driver.done;
  return { ...result, plan: prepared.plan };
}
