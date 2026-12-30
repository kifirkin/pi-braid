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
  createThinTextVerifier,
  perceiveLive,
  perceiveLiveAsync,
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
import { createJevController, createLiveTransport } from "./controller.mjs";
import {
  CHAT_HISTORY_TURNS,
  createChatBrain,
  createChatDecider,
} from "./chat-brain.mjs";
import { createExecutor } from "./executor.mjs";
import { createControllerLoop, DEFAULT_LOOP_LIMITS } from "./loop.mjs";
import { createLivePlannerDecide } from "./live-planner.mjs";
import { createFreshCaptureReader } from "./sighted-planner.mjs";
import {
  createSpeechSpendLedger,
  createSpeechTurnClient,
} from "./speech-turn-client.mjs";
import {
  resolveLiveCursorPosition,
  resolveLiveStringHelper,
  withEscStopMonitor,
} from "./live-safety.mjs";
import { createPersistentOcrRunner } from "./perception/ocr-helper.mjs";
import {
  checkRealtimeSpendingGate,
  createRealtimeLocalBudget,
  realtimeGateApplies,
} from "./realtime-spend-gate.mjs";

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
export const VOICE_CHAT_DECIDER_TIMEOUT_MS = 12000;
const SPOKEN_DEDUPE_MS = 8000;
const LIVE_SUMMARY_TIMEOUT_MS = 8000;

export const HELP_TEXT =
  "I drive the computer by voice. Say a goal like open Calculator or open Notes and write a note to start a session. While a session runs, say stop, pause, continue, status, help, or yes and no for a confirmation; anything else steers the current goal.";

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

/** Default voice client script: FISH_VOICE_CLIENT, else the client for the
 *  configured voice mode. Pipeline and local modes use the local audio child
 *  (Parakeet ASR with Fish HTTP TTS or local TTS); realtime mode uses the Fish
 *  Realtime WebSocket child. */
export function defaultVoiceClientPath({
  env = process.env,
  config = null,
} = {}) {
  const fromEnv = String(env?.FISH_VOICE_CLIENT ?? "").trim();
  if (fromEnv) return resolve(fromEnv);
  const mode = config?.voice?.mode ?? "pipeline";
  if (mode === "realtime") {
    return resolve(MODULE_DIR, "..", "voice", "fish-realtime-voice.mjs");
  }
  if (mode === "speech-http") {
    return resolve(MODULE_DIR, "..", "voice", SPEECH_HTTP_VOICE_CLIENT_NAME);
  }
  return resolve(MODULE_DIR, "..", "voice", "local-voice-client.mjs");
}

export const FISH_VOICE_CLIENT_NAME = "fish-realtime-voice.mjs";
export const SPEECH_HTTP_VOICE_CLIENT_NAME = "speech-http-voice.mjs";

/** Resolve the voice client path in priority order: explicit argument, then
 *  config.voice.clientPath, then the mode default. */
function resolveVoiceClientPath({
  voiceClientPath = null,
  config = null,
  env = process.env,
} = {}) {
  if (typeof voiceClientPath === "string" && voiceClientPath.trim()) {
    return resolve(voiceClientPath);
  }
  const fromConfig = config?.voice?.clientPath;
  if (typeof fromConfig === "string" && fromConfig.trim()) {
    return resolve(fromConfig);
  }
  return defaultVoiceClientPath({ env, config });
}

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
const CHANGE_PLAY_RE =
  /^(?:change|switch)\s+(?:the\s+)?game(?:\s+to)?[\s:,-]+(.+)$/iu;
const RU_CHANGE_PLAY_RE =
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

/** Every spoken goal is an ordinary computer session: play forms keep their
 *  full goal text and run through the general desktop loop like any other
 *  task. */
export function classifyGoal(goal) {
  void goal;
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
        kind: "computer",
        game: null,
        via: "play",
        text: body,
      };
    }
  }
  for (const pattern of [CHANGE_PLAY_RE, RU_CHANGE_PLAY_RE]) {
    const match = pattern.exec(body);
    if (match) {
      const rest = trimGoalText(match[1]);
      if (!rest) continue;
      const goal = `Play ${rest}`;
      return {
        intent: "new_goal",
        goal,
        kind: "computer",
        game: null,
        via: "change_play",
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
  /(?<![\p{L}\p{N}])(?:открой(?:те)?|закрой(?:те)?|нажми(?:те)?|запусти(?:те)?|введи(?:те)?|выбери(?:те)?|переключись(?:те)?|сфокусируйся(?:те)?|покажи(?:те)?|посмотри(?:те)?|сделай(?:те)?|найди(?:\s+файл)?|набери(?:те)?|кликни(?:те)?|посчитай(?:те)?|вычисли(?:те)?|прочитай(?:те)?|проверь(?:те)?\s+почту|сыграй(?:те)?|open|close|click|type|launch|run|press|play|select|choose|look\s+at|show\s+me|find\s+(?:the\s+)?file|switch\s+to|focus\s+on|go\s+to|take\s+a\s+screenshot|read\s+(?:(?:my|the|recent|new|latest)\s+)*(?:e-?mails?|mail)|check\s+(?:(?:my|the|recent|new)\s+)*(?:e-?mails?|mail)|calculate|compute)(?![\p{L}\p{N}])/iu;

const CHAT_STEM_RE =
  /^(?:расскажи(?:те)?|скажи(?:те)?|привет(?:ствую)?|здравствуй(?:те)?|доброе\s+утро|добрый\s+(?:день|вечер)|почему|зачем|кто\s+такой|кто\s+такая|что\s+ты\s+(?:думаешь|умеешь)|как\s+(?:дела|ты|жизнь)|спасибо|благодарю|молодец|tell\s+me|hello|hi\b|hey\b|how\s+are\s+you|how\s+is\s+it\s+going|how\s+is\s+braid|who\s+is|why\b|thanks|thank\s+you|good\s+morning|good\s+evening)(?![\p{L}\p{N}])/iu;

// Interrogative stems without an explicit desktop imperative verb above.
const PURE_QUESTION_START_RE =
  /^(?:что|сколько|какой|какая|какое|какие|почему|зачем|когда|где|откуда|куда|кто|как|what|why|how|when|where|who|whom|which|whose)(?![\p{L}\p{N}])/iu;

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
  if (
    /[?？]/.test(trimmed) ||
    CHAT_STEM_RE.test(trimmed) ||
    PURE_QUESTION_START_RE.test(trimmed)
  ) {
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

function urlToDomain(raw) {
  const trimmed = raw.replace(/[)\],.;:!?]+$/g, "");
  try {
    const url = new URL(
      /^https?:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`,
    );
    return url.hostname.replace(/^www\./iu, "");
  } catch {
    const match = /^(?:https?:\/\/)?(?:www\.)?([^/\s?#]+)/iu.exec(trimmed);
    return match ? match[1] : trimmed;
  }
}

function pathBasename(token) {
  const clean = token.replace(/[),.;:!?]+$/g, "");
  const parts = clean.split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1] : clean;
}

/** Spoken-only cleanup: strip markdown, shorten URLs/paths and cap length.
 *  Desk lastReply and logs keep the full reply; only TTS gets this string. */
export function speechFriendly(text, maxChars = 240) {
  const cap =
    Number.isFinite(Number(maxChars)) && Number(maxChars) > 1
      ? Math.floor(Number(maxChars))
      : 240;
  let value = String(text ?? "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/[^\s]+/giu, (u) => urlToDomain(u))
    .replace(/(?:~\/|\/(?:[\w.@+-]+\/)*)[\w.@+-]+/g, pathBasename)
    .replace(/\b(?:[\w.@+-]+\/)+([\w.-]+\.[A-Za-z0-9]{1,8})\b/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gmu, "")
    .replace(/[*`#]/g, "")
    .replace(/;+/g, ",")
    .replace(/\s+/g, " ")
    .trim();
  if (!value) return "";
  if (value.length > cap) {
    let cut = value.slice(0, cap);
    const space = cut.lastIndexOf(" ");
    if (space >= Math.floor(cap * 0.4)) cut = cut.slice(0, space);
    cut = cut.replace(/[\s,;:-]+$/g, "");
    if (!cut) cut = value.slice(0, cap).trim();
    if (cut.length >= cap) cut = cut.slice(0, cap - 1);
    value = /[.!?]$/u.test(cut) ? cut : `${cut}.`;
  }
  return value;
}

function startingAck(goal) {
  return languageOf(goal) === "ru" ? "Хорошо, делаю." : "On it, starting now.";
}

function steeringAck(text) {
  return languageOf(text) === "ru" ? "Принял." : "Got it.";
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
  const ru = lang === "ru";
  const goalText = clipText(goal, 400).toLowerCase();
  if (status === "done") {
    for (const field of ["summary", "answer", "text"]) {
      const value = result?.[field];
      if (typeof value !== "string") continue;
      const text = clipText(value, 400);
      if (!text || text.toLowerCase() === goalText) continue;
      return text;
    }
    return ru ? "Готово." : "Done.";
  }
  if (status === "stopped_by_owner") {
    return ru ? "Остановлено." : "Stopped.";
  }
  if (status === "max_steps") {
    return ru ? "Остановилось на лимите шагов." : "Stopped at the step limit.";
  }
  if (status === "needs_owner" || status === "escalated") {
    const question =
      typeof result?.question === "string"
        ? clipText(result.question, 220)
        : "";
    if (question) {
      return ru
        ? `Нужно ваше решение. ${question}`
        : `I need your input. ${question}`;
    }
    return ru ? "Нужна ваша помощь." : "I need your input.";
  }
  if (status === "error") {
    return ru
      ? `Произошла ошибка: ${reason ?? "неизвестно"}.`
      : `Something went wrong: ${reason ?? "unknown"}.`;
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
 * { running, listening, listeningReason, connection, pid, startedAt,
 *   updatedAt, lastAsk, lastReply, activeSession, pendingConfirmId }.
 */
export function normalizeVoiceStatus(status, fallbackNow = Date.now()) {
  const updatedAt =
    toIso(status?.updatedAt) ?? toIso(fallbackNow) ?? new Date().toISOString();
  return {
    running: status?.running === true,
    listening: status?.listening === true,
    listeningReason:
      typeof status?.listeningReason === "string" &&
      status.listeningReason.trim()
        ? clipText(status.listeningReason, 80)
        : null,
    connection:
      typeof status?.connection === "string" && status.connection.trim()
        ? clipText(status.connection, 40)
        : null,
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

function observationText(state) {
  if (!state || typeof state !== "object") return "";
  const parts = [];
  if (typeof state.app === "string" && state.app.trim()) {
    parts.push(`App: ${state.app.trim()}`);
  }
  if (typeof state.window_title === "string" && state.window_title.trim()) {
    parts.push(`Window: ${state.window_title.trim()}`);
  }
  if (Array.isArray(state.elements)) {
    const lines = [];
    for (const element of state.elements) {
      if (!element || typeof element !== "object") continue;
      const label =
        typeof element.label === "string" ? element.label.trim() : "";
      const value =
        typeof element.value === "string" ? element.value.trim() : "";
      const line = [label, value].filter(Boolean).join(": ");
      if (line) lines.push(line);
      if (lines.length >= 80) break;
    }
    if (lines.length > 0) parts.push(`Visible: ${lines.join(" | ")}`);
  }
  return clipText(parts.join(". "), 2000);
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
  plannerTransport = null,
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
  stringHelper = null,
  cursorPosition = null,
  stringHelperFactory = null,
  cursorReaderFactory = null,
  escMonitorFactory = null,
  onEvent = null,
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
  const sessionKind =
    typeof kind === "string" && kind.trim() && kind.trim() !== "game"
      ? kind.trim()
      : "computer";
  const rawGoal = typeof goal === "string" ? goal.trim() : "";
  const gameText = typeof game === "string" ? game.trim() : "";
  let loopGoal = rawGoal;
  if (gameText) {
    const genericGoal =
      !rawGoal ||
      /^(?:play|run|start|open|game)(?:\s+(?:a|the))?(?:\s+game)?$/iu.test(
        rawGoal,
      );
    if (genericGoal) {
      loopGoal = rawGoal ? `${rawGoal} ${gameText}` : `Play ${gameText}`;
    }
  }
  let boundaries;
  const injectedBoundaries =
    typeof perceive === "function" &&
    typeof decide === "function" &&
    typeof sender === "function";
  const adapterInjected =
    typeof run === "function" ||
    typeof capture === "function" ||
    typeof ax === "function" ||
    typeof input === "function";
  const hermeticDeps = injectedBoundaries || adapterInjected;
  let effectiveStringHelper = stringHelper;
  if (injectedBoundaries) {
    boundaries = { perceive, decide, sender };
  } else {
    const plannerMode = config.planner?.mode ?? "sighted";
    const captureAdapter =
      capture ??
      createCaptureAdapter({
        run,
        maxEdge:
          plannerMode === "sighted"
            ? config.planner.captureMaxEdge
            : config.live.captureMaxEdge,
        jpegQuality:
          plannerMode === "sighted"
            ? config.planner.jpegQuality
            : config.live.jpegQuality,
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
    const useAsyncPerceive =
      !hermeticDeps &&
      typeof capture !== "function" &&
      typeof ax !== "function";
    const livePerceive = () =>
      useAsyncPerceive
        ? perceiveLiveAsync({
            capture: captureAdapter,
            ax: axAdapter,
            ocrRunner: persistentRunner ?? undefined,
            app: "",
            pid: null,
            ocrFallbackBelow:
              plannerMode === "sighted"
                ? (config.planner.ocrFallbackBelow ?? 0)
                : config.live.ocrFallbackBelow,
            caps: config.caps,
            languages: config.ocr.languages,
            fast: config.ocr.mode === "fast",
            seq: seq++,
          })
        : perceiveLive({
            capture: captureAdapter,
            ax: axAdapter,
            ocr: typeof runOcr === "function" ? runOcr : undefined,
            ocrRunner: persistentRunner ?? undefined,
            ocrFallbackBelow: config.live.ocrFallbackBelow,
            caps: config.caps,
            languages: config.ocr.languages,
            fast: config.ocr.mode === "fast",
            seq: seq++,
          });
    effectiveStringHelper = resolveLiveStringHelper({
      config,
      stringHelper,
      create: stringHelperFactory,
      env,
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
      thresholds: config.thresholds,
      safety,
      textQuestion: config.textQuestion === true,
      holdQuestion: config.holdQuestion === true,
      runShellEnabled: config.tools?.runShell?.enabled === true,
      includeImage: true,
      stringHelper: effectiveStringHelper,
    });
    const jevLiveDecide = ({ goal: goalText, state, frame, ownerNotes }) =>
      controller({
        goal: goalText,
        state,
        frameSeq: frame.seq,
        frame,
        ownerNotes,
      });
    const liveDecide =
      config.planner?.mode === "jev"
        ? jevLiveDecide
        : createLivePlannerDecide({
            jevDecide: jevLiveDecide,
            config,
            env,
            fetchImpl: fetchImpl ?? globalThis.fetch,
            transport: plannerTransport,
            safety,
            captureFreshImage: createFreshCaptureReader(captureAdapter),
          });
    const liveSender = createLiveSender({
      run,
      enabled: true,
      safety,
      async: !hermeticDeps && typeof run !== "function",
    });
    boundaries = {
      perceive: livePerceive,
      decide: liveDecide,
      sender: liveSender,
    };
  }
  const runShellConfig =
    config.tools?.runShell &&
    typeof config.tools.runShell === "object" &&
    !Array.isArray(config.tools.runShell)
      ? config.tools.runShell
      : null;
  const executor = createExecutor({
    sender: boundaries.sender,
    safety,
    clock,
    goal: loopGoal,
    confirmationTtlMs: config.executor?.confirmationTtlMs,
    auditTypedText: config.executor?.auditTypedText,
    ...(runShellConfig ? { runShell: runShellConfig } : {}),
    verifyThinText: createThinTextVerifier({
      ocrRunner: persistentRunner ?? undefined,
      ...(typeof runOcr === "function" ? { runOcr } : {}),
    }),
  });
  const startedAt = now();
  const effectiveRunId =
    typeof runId === "string" && runId.trim()
      ? sanitizeRunId(runId)
      : sanitizeRunId(`voice-${sessionKind}-${startedAt}`);
  const audit = createAuditLog({
    dir: runsDir,
    runId: effectiveRunId,
    auditTypedText: config.executor?.auditTypedText === true,
    clock,
  });

  const emitDeskEvent = (type, payload) => {
    if (typeof onEvent !== "function") return;
    try {
      onEvent({ type, payload, runId: effectiveRunId, at: now() });
    } catch {
      /* desk telemetry is best-effort and never breaks a live session */
    }
  };
  let deskDecisionSeq = 0;
  let paused = false;
  let lastObservedState = null;
  const pauseWaiters = [];
  function pause() {
    paused = true;
  }
  function resume() {
    paused = false;
    while (pauseWaiters.length > 0) pauseWaiters.shift()();
    if (typeof loop.resume === "function") loop.resume();
  }
  function waitWhilePaused() {
    if (!paused) return Promise.resolve();
    return new Promise((resolve) => pauseWaiters.push(resolve));
  }

  let aborted = false;
  const wrappedPerceive = async () => {
    await waitWhilePaused();
    if (aborted) return null;
    let perceived;
    try {
      perceived = await boundaries.perceive();
    } catch (err) {
      emitDeskEvent("perceive.error", {
        reason: "perceive_error",
        message: String(err?.message ?? err).slice(0, 240),
      });
      throw err;
    }
    if (
      perceived &&
      typeof perceived === "object" &&
      perceived.state &&
      typeof perceived.state === "object"
    ) {
      lastObservedState = perceived.state;
    }
    return perceived;
  };
  const wrappedDecide = async (input) => {
    if (aborted) throw new Error("aborted");
    if (
      input &&
      typeof input === "object" &&
      input.state &&
      typeof input.state === "object"
    ) {
      lastObservedState = input.state;
    }
    const decisionStarted = performance.now();
    let raw;
    try {
      raw = await boundaries.decide(input);
    } catch (err) {
      emitDeskEvent("planner.error", {
        reason: "decide_error",
        message: String(err?.message ?? err).slice(0, 240),
        latencyMs: Math.round(performance.now() - decisionStarted),
      });
      throw err;
    }
    const latencyMs = Math.round(performance.now() - decisionStarted);
    const decision =
      raw &&
      typeof raw === "object" &&
      raw.decision &&
      typeof raw.decision === "object"
        ? raw.decision
        : raw;
    const result =
      raw &&
      typeof raw === "object" &&
      raw.result &&
      typeof raw.result === "object"
        ? raw.result
        : null;
    if (decision && typeof decision === "object") {
      const reason =
        typeof decision.reason === "string"
          ? decision.reason.slice(0, 500)
          : typeof result?.reason === "string"
            ? result.reason.slice(0, 500)
            : null;
      const question =
        typeof decision.question === "string"
          ? decision.question.slice(0, 300)
          : null;
      emitDeskEvent("planner.decision", {
        stepIndex: ++deskDecisionSeq,
        action:
          typeof decision.action === "string"
            ? decision.action.slice(0, 80)
            : null,
        outcome:
          typeof decision.outcome === "string"
            ? decision.outcome.slice(0, 40)
            : "act",
        target:
          decision.target != null
            ? String(decision.target).slice(0, 120)
            : null,
        reason,
        ...(question ? { question } : {}),
        provider:
          typeof decision.provider === "string"
            ? decision.provider.slice(0, 80)
            : typeof result?.provider === "string"
              ? result.provider.slice(0, 80)
              : null,
        model:
          typeof decision.model === "string"
            ? decision.model.slice(0, 100)
            : typeof result?.model === "string"
              ? result.model.slice(0, 100)
              : null,
        latencyMs,
      });
    }
    return raw;
  };

  const effectiveCursorPosition =
    !hermeticDeps ||
    typeof cursorPosition === "function" ||
    typeof cursorReaderFactory === "function"
      ? resolveLiveCursorPosition({
          config,
          cursorPosition,
          create: cursorReaderFactory,
        })
      : null;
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
          : (config.loop?.maxSteps ?? DEFAULT_LOOP_LIMITS.maxSteps),
      maxConsecutiveRefusals:
        config.loop?.maxConsecutiveRefusals ??
        DEFAULT_LOOP_LIMITS.maxConsecutiveRefusals,
      ...(Number.isFinite(config.loop?.stepIntervalMs)
        ? { stepIntervalMs: config.loop.stepIntervalMs }
        : {}),
    },
    confirmationChannel: {
      dir: stateDir,
      pollMs: Number.isFinite(pollMs) && pollMs > 0 ? pollMs : DEFAULT_POLL_MS,
    },
    cursorPosition: effectiveCursorPosition,
    ...(Number.isFinite(config.live?.userTakeoverPx)
      ? { userTakeoverPx: config.live.userTakeoverPx }
      : {}),
    ...(typeof onEvent === "function"
      ? {
          overlay: {
            emit: (event) => {
              if (!event || typeof event !== "object") return;
              if (event.type === "action") {
                emitDeskEvent("action.executed", {
                  stepIndex: Number.isInteger(event.attemptSeq)
                    ? event.attemptSeq
                    : null,
                  subStep: event.subStep === true,
                  kind:
                    typeof event.kind === "string"
                      ? event.kind.slice(0, 60)
                      : null,
                  action:
                    typeof event.action === "string"
                      ? event.action.slice(0, 60)
                      : typeof event.kind === "string"
                        ? event.kind.slice(0, 60)
                        : null,
                  outcome:
                    typeof event.outcome === "string"
                      ? event.outcome.slice(0, 40)
                      : "executed",
                  reason:
                    typeof event.reason === "string"
                      ? event.reason.slice(0, 160)
                      : null,
                  label:
                    typeof event.label === "string"
                      ? event.label.slice(0, 160)
                      : null,
                  target:
                    event.target != null
                      ? String(event.target).slice(0, 120)
                      : null,
                  point:
                    event.point && typeof event.point === "object"
                      ? { x: event.point.x, y: event.point.y }
                      : null,
                  bbox: Array.isArray(event.bbox)
                    ? event.bbox.slice(0, 4)
                    : null,
                  screen:
                    lastObservedState?.screen &&
                    typeof lastObservedState.screen === "object"
                      ? {
                          width: lastObservedState.screen.width,
                          height: lastObservedState.screen.height,
                        }
                      : null,
                  chord:
                    typeof event.chord === "string"
                      ? event.chord.slice(0, 40)
                      : null,
                  text:
                    typeof event.text === "string"
                      ? event.text.slice(0, 120)
                      : null,
                  command:
                    typeof event.command === "string"
                      ? event.command.slice(0, 200)
                      : null,
                  provider:
                    typeof event.provider === "string"
                      ? event.provider.slice(0, 80)
                      : null,
                  model:
                    typeof event.model === "string"
                      ? event.model.slice(0, 100)
                      : null,
                });
              } else if (event.type === "verify") {
                emitDeskEvent("verify.result", {
                  stepIndex: Number.isInteger(event.attemptSeq)
                    ? event.attemptSeq
                    : null,
                  verified: event.verified === true,
                  reason:
                    typeof event.reason === "string"
                      ? event.reason.slice(0, 80)
                      : "unverified",
                });
              } else if (event.type === "idle") {
                emitDeskEvent("run.phase", {
                  status:
                    typeof event.status === "string"
                      ? event.status.slice(0, 60)
                      : null,
                  reason:
                    typeof event.reason === "string"
                      ? event.reason.slice(0, 120)
                      : null,
                });
              }
            },
          },
        }
      : {}),
  });

  function abort(reason = "owner_stop") {
    aborted = true;
    resume();
    return loop.abort(reason);
  }

  const escEnabled =
    config?.live?.escStop !== false &&
    (!hermeticDeps || typeof escMonitorFactory === "function");
  const settled = Promise.resolve()
    .then(() =>
      withEscStopMonitor(loop, {
        config,
        enabled: escEnabled,
        monitorFactory:
          typeof escMonitorFactory === "function" ? escMonitorFactory : null,
        log: (entry) => {
          try {
            if (entry?.reason === "accessibility_not_trusted") return;
            log(entry?.type ?? "esc_monitor_unavailable", {
              error: String(entry?.error?.message ?? entry?.error ?? ""),
            });
          } catch {
            /* log consumer errors never stop a session */
          }
        },
        onWarning: (entry) => {
          try {
            if (entry?.reason === "accessibility_not_trusted") {
              log("esc_monitor_unavailable", {
                reason: "accessibility_not_trusted",
              });
            }
          } catch {
            /* log consumer errors never stop a session */
          }
        },
      }),
    )
    .then(
      async (result) => {
        if (persistentRunner) {
          try {
            await persistentRunner.close();
          } catch {
            /* helper shutdown is best-effort on session settle */
          }
        }
        const settledResult = {
          ...result,
          auditPath: audit.path,
          runId: effectiveRunId,
        };
        if (
          settledResult.status === "done" &&
          !(typeof settledResult.answer === "string" && settledResult.answer) &&
          effectiveStringHelper &&
          typeof effectiveStringHelper.summarize === "function"
        ) {
          const observation = observationText(lastObservedState);
          if (observation) {
            try {
              const summarized = await withTimeout(
                Promise.resolve().then(() =>
                  effectiveStringHelper.summarize({
                    goal: loopGoal,
                    observation,
                  }),
                ),
                LIVE_SUMMARY_TIMEOUT_MS,
              );
              if (
                summarized?.ok === true &&
                typeof summarized.value === "string"
              ) {
                const summaryText = clipText(summarized.value, 400);
                if (summaryText) settledResult.answer = summaryText;
              }
            } catch {
              /* summary speech is best-effort; the loop result stands */
            }
          }
        }
        return settledResult;
      },
      async (err) => {
        if (persistentRunner) {
          try {
            await persistentRunner.close();
          } catch {
            /* helper shutdown is best-effort on session settle */
          }
        }
        return {
          goal: loopGoal,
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
      paused: paused || snap.paused === true,
      ...(snap.pauseReason != null ? { pauseReason: snap.pauseReason } : {}),
      ...(snap.userTakeover === true ? { userTakeover: true } : {}),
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

  // General desktop sessions leave app windows open by default; the release
  // hook keeps its handle shape for callers that pass --no-keep.
  async function release({ keep: keepOpen = true } = {}) {
    void keepOpen;
    return { ok: true, skipped: true };
  }

  return {
    goal: loopGoal,
    kind: sessionKind,
    game: null,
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
export async function createVoiceDriver({
  voiceDir,
  runsDir,
  stateDir,
  env = process.env,
  config = null,
  log = () => {},
  childFactory = defaultSpawnVoiceChild,
  voiceClientPath = null,
  enforceRealtimeGate = null,
  realtimeFetchImpl = null,
  sessionRunner = null,
  sessionDeps = null,
  chatAnswer = null,
  chatBrain = null,
  chatDecider = null,
  chatDeciderTimeoutMs = VOICE_CHAT_DECIDER_TIMEOUT_MS,
  speechTurnClient = null,
  fetchImpl = null,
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
  const clientPath = resolveVoiceClientPath({
    voiceClientPath,
    config: cfg,
    env,
  });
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
  const gateEnforced =
    enforceRealtimeGate === true || enforceRealtimeGate === false
      ? enforceRealtimeGate
      : childFactory === defaultSpawnVoiceChild;
  const realtimeClient = realtimeGateApplies(clientPath);
  const realtimeLedgerPath = join(stateDir, "realtime-spend-ledger.json");
  if (realtimeClient && gateEnforced) {
    const gate = await checkRealtimeSpendingGate({
      config: cfg,
      fishKey: resolvedKey.key,
      fetchImpl:
        typeof realtimeFetchImpl === "function"
          ? realtimeFetchImpl
          : globalThis.fetch,
      ledgerPath: realtimeLedgerPath,
    });
    if (!gate.ok) {
      const err = new Error(gate.message);
      err.code = "realtime_spend_gate_refused";
      err.gateReason = gate.reason;
      throw err;
    }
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
            plannerTransport: plannerTransport ?? undefined,
            ...(sessionDeps ?? {}),
          });

  const clientName = basename(clientPath);
  const isLocalChild = clientName === "local-voice-client.mjs";
  const isSpeechHttpChild = clientName === SPEECH_HTTP_VOICE_CLIENT_NAME;
  const isRealtimeChild = clientName === "fish-realtime-voice.mjs";
  const voiceMode = cfg?.voice?.mode ?? "pipeline";
  const realtimeConfig = cfg?.voice?.realtime ?? {};
  const realtimeOn = isRealtimeChild && voiceMode === "realtime";
  const acksMode = cfg?.voice?.acks === "echo" ? "echo" : "minimal";
  const startChimeEnabled = cfg?.voice?.startChime !== false;
  const localRealtimeBudget = realtimeOn
    ? createRealtimeLocalBudget({
        dailyMaxSpendUsd: Number(realtimeConfig.dailyMaxSpendUsd ?? 2),
        maxSessionMinutes: Number(realtimeConfig.maxSessionMinutes ?? 20),
        ledgerPath: realtimeLedgerPath,
        onCutoff: ({ reason }) => {
          emitLog("voice_realtime_budget_cutoff", { reason });
          void shutdown("realtime_daily_budget_cutoff");
        },
      })
    : null;
  const envOverride = (name, fallback) =>
    env[name] !== undefined && String(env[name]).trim() !== ""
      ? String(env[name])
      : String(fallback);
  const idleEnv = env.FISH_VOICE_IDLE_DISCONNECT_MS;
  const idleValue =
    idleEnv !== undefined && String(idleEnv).trim() !== ""
      ? Number(idleEnv)
      : realtimeOn && Number.isFinite(Number(realtimeConfig.idleDisconnectMs))
        ? Number(realtimeConfig.idleDisconnectMs)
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
  // Opt-in realtime mode instead bounds each session by voice.realtime.
  const creditGuardDefaults = {
    FISH_VOICE_CREDIT_GUARD: "on",
    FISH_VOICE_MIN_CREDIT_USD: "0.50",
    FISH_VOICE_MAX_SESSION_SEC: realtimeOn
      ? String(
          Math.round((Number(realtimeConfig.maxSessionMinutes) || 20) * 60),
        )
      : "0",
    FISH_VOICE_DAILY_MAX_SPEND_USD: realtimeOn
      ? String(realtimeConfig.dailyMaxSpendUsd ?? 2)
      : "1.00",
  };
  for (const [name, fallback] of Object.entries(creditGuardDefaults)) {
    if (env[name] === undefined || String(env[name]).trim() === "") {
      childEnv[name] = fallback;
    }
  }
  if (isLocalChild) {
    const tts = cfg?.voice?.tts ?? {};
    const asr = cfg?.voice?.asr ?? {};
    childEnv.LOCAL_VOICE_MODE = envOverride(
      "LOCAL_VOICE_MODE",
      voiceMode === "local" ? "local" : "pipeline",
    );
    childEnv.LOCAL_VOICE_TTS_PROVIDER = envOverride(
      "LOCAL_VOICE_TTS_PROVIDER",
      voiceMode === "local" ? "local" : "fish-http",
    );
    childEnv.LOCAL_VOICE_ASR_ENGINE = envOverride(
      "LOCAL_VOICE_ASR_ENGINE",
      asr.engine ?? "parakeet",
    );
    childEnv.LOCAL_VOICE_FISH_TTS_REF = envOverride(
      "LOCAL_VOICE_FISH_TTS_REF",
      tts.referenceId ?? "8ff3d6856bb34a839a0aba13485b3721",
    );
    childEnv.LOCAL_VOICE_FISH_TTS_MODEL = envOverride(
      "LOCAL_VOICE_FISH_TTS_MODEL",
      tts.model ?? "s3-pro",
    );
    childEnv.LOCAL_VOICE_FISH_TTS_LATENCY = envOverride(
      "LOCAL_VOICE_FISH_TTS_LATENCY",
      tts.latency ?? "balanced",
    );
    childEnv.LOCAL_VOICE_FISH_TTS_SPEED = envOverride(
      "LOCAL_VOICE_FISH_TTS_SPEED",
      String(tts.speed ?? 1.0),
    );
    childEnv.LOCAL_VOICE_TTS_DAILY_BUDGET_USD = envOverride(
      "LOCAL_VOICE_TTS_DAILY_BUDGET_USD",
      String(tts.dailyBudgetUsd ?? 0.25),
    );
    childEnv.LOCAL_VOICE_BARGE_IN = envOverride(
      "LOCAL_VOICE_BARGE_IN",
      cfg?.voice?.bargeIn === true ? "1" : "0",
    );
    childEnv.LOCAL_VOICE_BARGE_IN_OWNER_ONLY = envOverride(
      "LOCAL_VOICE_BARGE_IN_OWNER_ONLY",
      cfg?.voice?.bargeInOwnerOnly !== false ? "1" : "0",
    );
    childEnv.LOCAL_VOICE_AEC = envOverride(
      "LOCAL_VOICE_AEC",
      cfg?.voice?.aec !== false ? "1" : "0",
    );
    childEnv.LOCAL_VOICE_TTS_FALLBACK_MODEL = envOverride(
      "LOCAL_VOICE_TTS_FALLBACK_MODEL",
      tts.fallbackModel ?? "",
    );
  }
  if (isSpeechHttpChild) {
    const speechHttp = cfg?.voice?.speechHttp ?? {};
    const tts = cfg?.voice?.tts ?? {};
    childEnv.LOCAL_VOICE_TTS_PROVIDER = envOverride(
      "LOCAL_VOICE_TTS_PROVIDER",
      "fish-http",
    );
    childEnv.LOCAL_VOICE_FISH_TTS_REF = envOverride(
      "LOCAL_VOICE_FISH_TTS_REF",
      tts.referenceId ?? "8ff3d6856bb34a839a0aba13485b3721",
    );
    childEnv.LOCAL_VOICE_FISH_TTS_MODEL = envOverride(
      "LOCAL_VOICE_FISH_TTS_MODEL",
      tts.model ?? "s3-pro",
    );
    childEnv.LOCAL_VOICE_TTS_DAILY_BUDGET_USD = envOverride(
      "LOCAL_VOICE_TTS_DAILY_BUDGET_USD",
      String(tts.dailyBudgetUsd ?? 0.25),
    );
    childEnv.LOCAL_VOICE_BARGE_IN = envOverride(
      "LOCAL_VOICE_BARGE_IN",
      cfg?.voice?.bargeIn === true ? "1" : "0",
    );
    childEnv.LOCAL_VOICE_BARGE_IN_OWNER_ONLY = envOverride(
      "LOCAL_VOICE_BARGE_IN_OWNER_ONLY",
      cfg?.voice?.bargeInOwnerOnly !== false ? "1" : "0",
    );
    childEnv.LOCAL_VOICE_AEC = envOverride(
      "LOCAL_VOICE_AEC",
      cfg?.voice?.aec !== false ? "1" : "0",
    );
    childEnv.LOCAL_VOICE_SPEECH_MAX_INPUT_SEC = envOverride(
      "LOCAL_VOICE_SPEECH_MAX_INPUT_SEC",
      String(speechHttp.maxInputAudioSec ?? 15),
    );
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
    listeningReason: null,
    connection: null,
    pid: Number.isInteger(pid) ? pid : null,
    startedAt: startedAtIso,
    updatedAt: startedAtIso,
    lastAsk: null,
    lastReply: null,
    activeSession: null,
    pendingConfirmId: null,
  };

  let active = null;
  let lastRun = null;
  let shuttingDown = false;
  let doneResolved = false;
  let lastUtteranceText = "";
  const chatHistory = [];
  let defaultChatAnswer = null;
  let defaultChatDecider = null;
  let lastSpoken = null;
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
  let currentBrainAbort = null;
  let utteranceEpoch = 0;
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

  function speakNorm(text) {
    return String(text ?? "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();
  }

  function isDuplicateSpeech(text) {
    const norm = speakNorm(text);
    if (!norm || !lastSpoken) return false;
    return lastSpoken.norm === norm && now() - lastSpoken.at < SPOKEN_DEDUPE_MS;
  }

  function rememberSpoken(text) {
    const norm = speakNorm(text);
    if (norm) lastSpoken = { norm, at: now() };
  }

  function beginBrainTurn() {
    if (currentBrainAbort) {
      try {
        currentBrainAbort.abort();
      } catch {
        // aborting an already-settled controller is harmless
      }
    }
    utteranceEpoch += 1;
    currentBrainAbort = new AbortController();
    return { epoch: utteranceEpoch, signal: currentBrainAbort.signal };
  }

  function invalidateBrainTurns() {
    utteranceEpoch += 1;
    if (currentBrainAbort) {
      try {
        currentBrainAbort.abort();
      } catch {
        // aborting an already-settled controller is harmless
      }
      currentBrainAbort = null;
    }
  }

  function isBrainTurnCurrent(turn) {
    if (!turn) return true;
    return (
      turn.epoch === utteranceEpoch && !turn.signal.aborted && !shuttingDown
    );
  }

  function reply(id, text) {
    const value = String(text ?? "");
    status.lastReply = {
      text: clipText(value),
      at: new Date(now()).toISOString(),
    };
    writeStatus();
    if (isDuplicateSpeech(value)) {
      emitLog("voice_say_deduped", {
        kind: "reply",
        id: typeof id === "string" ? id : null,
      });
      return;
    }
    const spoken = speechFriendly(value) || value;
    sendChild({ type: "answer", id, text: spoken });
    rememberSpoken(value);
    emitLog("voice_reply", {
      id: typeof id === "string" ? id : null,
      chars: value.length,
    });
  }

  function say(text) {
    const value = String(text ?? "").trim();
    if (!value) return false;
    if (isDuplicateSpeech(value)) {
      emitLog("voice_say_deduped", { kind: "say" });
      return true;
    }
    const spoken = speechFriendly(value) || value;
    const sent = sendChild({ type: "say", text: spoken });
    if (sent) {
      status.lastReply = {
        text: clipText(value),
        at: new Date(now()).toISOString(),
      };
      writeStatus();
      rememberSpoken(value);
    }
    emitLog("voice_say", { chars: value.length, sent });
    return sent;
  }

  function finish(result) {
    if (doneResolved) return;
    doneResolved = true;
    localRealtimeBudget?.dispose?.();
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
    if (!active && !pending && !lastRun) return null;
    const lastRunPart = lastRun ? { lastRun } : {};
    if (!active) {
      return {
        running: false,
        goal: null,
        status: "idle",
        steps: 0,
        lastAction: null,
        pendingConfirm: Boolean(pending),
        ...lastRunPart,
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
      ...lastRunPart,
    };
  }

  function sanitizeChatAnswer(text, lang) {
    const value = String(text ?? "").trim();
    if (/^(?:Starting|Запускаю)(?:\b|:)/iu.test(value)) {
      return lang === "ru"
        ? "Я могу запустить это как задачу на рабочем столе, если вы попросите открыть или запустить."
        : "I can start that as a desktop task if you ask me to open or run it.";
    }
    return value;
  }

  function appendChatHistory(role, content) {
    const text = String(content ?? "")
      .trim()
      .slice(0, 4000);
    if (!text) return;
    chatHistory.push({ role, content: text });
    while (chatHistory.length > CHAT_HISTORY_TURNS) chatHistory.shift();
  }

  function brainFetchWithEffort(brainCfg) {
    const baseFetch =
      typeof fetchImpl === "function" ? fetchImpl : globalThis.fetch;
    const effort = brainCfg?.reasoningEffort;
    if (typeof baseFetch !== "function") return undefined;
    return async (url, init) => {
      if (!effort || typeof init?.body !== "string") {
        return baseFetch(url, init);
      }
      try {
        const parsed = JSON.parse(init.body);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          if (parsed.reasoning_effort === undefined) {
            parsed.reasoning_effort = effort;
          }
          return baseFetch(url, { ...init, body: JSON.stringify(parsed) });
        }
      } catch {
        /* non-JSON body: forward untouched */
      }
      return baseFetch(url, init);
    };
  }

  function brainOptionsFromConfig() {
    const brain = cfg?.voice?.brain;
    if (!brain || typeof brain !== "object") return {};
    const opts = {};
    if (typeof brain.baseUrl === "string" && brain.baseUrl.trim()) {
      opts.baseUrl = brain.baseUrl.trim();
    }
    if (typeof brain.model === "string" && brain.model.trim()) {
      opts.model = brain.model.trim();
    }
    if (Array.isArray(brain.keyEnvs) && brain.keyEnvs.length > 0) {
      opts.keyEnvs = [...brain.keyEnvs];
    }
    if (
      Number.isFinite(Number(brain.maxTokens)) &&
      Number(brain.maxTokens) > 0
    ) {
      opts.maxTokens = Number(brain.maxTokens);
    }
    if (
      Number.isFinite(Number(brain.timeoutMs)) &&
      Number(brain.timeoutMs) > 0
    ) {
      opts.timeoutMs = Number(brain.timeoutMs);
    }
    const wrapped = brainFetchWithEffort(brain);
    if (wrapped) opts.fetchImpl = wrapped;
    else if (typeof fetchImpl === "function") opts.fetchImpl = fetchImpl;
    return opts;
  }

  function resolveChatAnswer() {
    if (typeof chatAnswer === "function") return chatAnswer;
    if (typeof chatBrain === "function") return chatBrain;
    if (!defaultChatAnswer) {
      defaultChatAnswer = createChatBrain({
        env,
        ...brainOptionsFromConfig(),
      });
    }
    return defaultChatAnswer;
  }

  function resolveChatDecider() {
    if (typeof chatDecider === "function") return chatDecider;
    if (
      chatDecider &&
      typeof chatDecider === "object" &&
      typeof chatDecider.decide === "function"
    ) {
      return (input) => chatDecider.decide(input);
    }
    if (!defaultChatDecider) {
      try {
        defaultChatDecider = createChatDecider({
          env,
          ...brainOptionsFromConfig(),
        });
      } catch (err) {
        emitLog("voice_chat_decider_error", {
          error: clipText(String(err?.message ?? err)),
        });
        return null;
      }
    }
    return defaultChatDecider;
  }

  async function decideVoiceRoute(request, turn = null) {
    const decider = resolveChatDecider();
    if (typeof decider !== "function") return null;
    const input = {
      text: request,
      history: chatHistory.slice(-CHAT_HISTORY_TURNS),
      goalStatus: chatGoalStatus(),
      pendingConfirm: Boolean(unexpiredPending()),
      screenContext: null,
      ...(turn?.signal ? { signal: turn.signal } : {}),
    };
    const timeoutMs =
      Number.isFinite(Number(chatDeciderTimeoutMs)) &&
      Number(chatDeciderTimeoutMs) > 0
        ? Number(chatDeciderTimeoutMs)
        : VOICE_CHAT_DECIDER_TIMEOUT_MS;
    let timer = null;
    let onAbort = null;
    try {
      const timedOut = new Promise((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout({ timeout: true }), timeoutMs);
        timer.unref?.();
      });
      const signal = turn?.signal ?? null;
      const aborted = signal
        ? new Promise((resolveAbort) => {
            onAbort = () => resolveAbort({ aborted: true });
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
          })
        : null;
      const racers = [Promise.resolve().then(() => decider(input)), timedOut];
      if (aborted) racers.push(aborted);
      const decision = await Promise.race(racers);
      if (!isBrainTurnCurrent(turn) || decision?.aborted === true) {
        return null;
      }
      if (
        !decision ||
        typeof decision !== "object" ||
        decision.timeout === true
      ) {
        emitLog("voice_chat_decider_unavailable", {
          reason: decision?.timeout === true ? "timeout" : "invalid_decision",
        });
        return null;
      }
      return decision;
    } catch (err) {
      if (isBrainTurnCurrent(turn)) {
        emitLog("voice_chat_decider_error", {
          error: clipText(String(err?.message ?? err)),
        });
      }
      return null;
    } finally {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (onAbort && turn?.signal && !turn.signal.aborted) {
        turn.signal.removeEventListener("abort", onAbort);
      }
    }
  }

  function routeFromDecision(request, decision) {
    const lang = languageOf(request);
    const chatRoute = (answer) => {
      const text = typeof answer === "string" ? answer.trim() : "";
      return text
        ? { intent: "chat", text: request, language: lang, answer: text }
        : { intent: "chat", text: request, language: lang };
    };
    if (
      !decision ||
      typeof decision !== "object" ||
      decision.ok !== true ||
      typeof decision.action !== "string"
    ) {
      return chatRoute(null);
    }
    const action = decision.action.trim().toLowerCase();
    const goalText =
      typeof decision.goal === "string" ? decision.goal.trim() : "";
    const answerText =
      typeof decision.text === "string" ? decision.text.trim() : "";
    switch (action) {
      case "goal.new":
        if (goalText.length >= 3) {
          return {
            intent: "goal",
            goal: goalText,
            ...classifyGoal(goalText),
            via: "decider",
            forceNew: true,
            text: request,
            language: lang,
          };
        }
        return chatRoute(
          answerText ||
            (lang === "ru"
              ? "Уточните, что именно сделать?"
              : "What would you like me to do?"),
        );
      case "goal.steer": {
        if (active) {
          const directive = goalText || request;
          return {
            intent: "goal",
            goal: directive,
            ...classifyGoal(directive),
            via: "decider",
            steering: true,
            forceSteer: true,
            text: directive,
            language: lang,
          };
        }
        if (goalText.length >= 3) {
          return {
            intent: "goal",
            goal: goalText,
            ...classifyGoal(goalText),
            via: "decider",
            forceNew: true,
            text: request,
            language: lang,
          };
        }
        return chatRoute(answerText);
      }
      case "goal.stop":
        return { intent: "stop", text: request, language: lang };
      case "goal.pause":
        return { intent: "pause", text: request, language: lang };
      case "goal.resume":
        return { intent: "resume", text: request, language: lang };
      case "confirm.yes":
        return { intent: "confirm", ok: true, text: request, language: lang };
      case "confirm.no":
        return { intent: "confirm", ok: false, text: request, language: lang };
      case "chat":
        return chatRoute(answerText);
      default:
        return chatRoute(answerText);
    }
  }

  async function handleChatAsk(id, route, turn = null) {
    if (!isBrainTurnCurrent(turn)) return;
    const question =
      typeof route.text === "string" && route.text.trim()
        ? route.text.trim()
        : String(route.text ?? "").trim();
    const lang = route.language === "ru" ? "ru" : languageOf(question);
    const precomputed =
      typeof route.answer === "string" && route.answer.trim()
        ? sanitizeChatAnswer(route.answer.trim(), lang)
        : "";
    if (precomputed) {
      if (!isBrainTurnCurrent(turn)) return;
      const startedAt = Date.now();
      const reason = route.chatKind === "time" ? "local_time" : "decider";
      reply(id, precomputed);
      appendChatHistory("user", question);
      appendChatHistory("assistant", precomputed);
      emitLog("voice_chat_answer", {
        id,
        ok: true,
        reason,
        chars: precomputed.length,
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
        ...(turn?.signal ? { signal: turn.signal } : {}),
      });
    } catch {
      if (!isBrainTurnCurrent(turn)) {
        emitLog("voice_chat_stale_ignored", { id });
        return;
      }
      result = {
        ok: false,
        reason: "driver_error",
        text: CHAT_FAILURE_TEXT[lang] ?? CHAT_FAILURE_TEXT.en,
      };
    }
    if (!isBrainTurnCurrent(turn)) {
      emitLog("voice_chat_stale_ignored", { id });
      return;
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
    const answerText = sanitizeChatAnswer(result.text, lang);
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
      status.listeningReason = "child_liveness_stale";
      status.connection = null;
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
    const snapshot = readSessionState(session);
    const stepList = Array.isArray(result?.steps) ? result.steps.length : null;
    const summarySteps = Number(result?.summary?.steps);
    const statusSteps = Number(snapshot?.steps);
    lastRun = {
      runId:
        typeof result?.runId === "string"
          ? result.runId
          : typeof session.runId === "string"
            ? session.runId
            : null,
      goal: typeof session.goal === "string" ? session.goal : "",
      source: "voice",
      startedAt: Number.isFinite(session.startedAt) ? session.startedAt : null,
      settledAt: now(),
      status:
        typeof result?.status === "string"
          ? result.status
          : typeof snapshot?.status === "string"
            ? snapshot.status
            : "error",
      reason:
        typeof result?.reason === "string"
          ? result.reason
          : typeof snapshot?.reason === "string"
            ? snapshot.reason
            : null,
      steps:
        stepList !== null
          ? stepList
          : Number.isFinite(summarySteps)
            ? summarySteps
            : Number.isFinite(statusSteps)
              ? statusSteps
              : 0,
      lastAction:
        typeof snapshot?.lastAction === "string" ? snapshot.lastAction : null,
      question:
        typeof result?.question === "string"
          ? result.question
          : typeof snapshot?.question === "string"
            ? snapshot.question
            : null,
    };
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
    if (session.settleSummaryHandled) return;
    session.settleSummaryHandled = true;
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
    const requestedKind =
      typeof kind === "string" && kind.trim() && kind.trim() !== "game"
        ? kind.trim()
        : "computer";
    const classified = { kind: requestedKind, game: null };
    const rawGoal = typeof goal === "string" ? goal : String(goal ?? "");
    const gameText = typeof game === "string" ? game.trim() : "";
    const genericGoal =
      !rawGoal.trim() ||
      /^(?:play|run|start|open|game)(?:\s+(?:a|the))?(?:\s+game)?$/iu.test(
        rawGoal.trim(),
      );
    const sessionGoal =
      gameText && genericGoal
        ? rawGoal.trim()
          ? `${rawGoal.trim()} ${gameText}`
          : `Play ${gameText}`
        : rawGoal;
    const ctx = {
      goal: sessionGoal,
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
    if (typeof session.goal !== "string" || !session.goal) {
      session.goal = sessionGoal;
    }
    if (typeof session.kind !== "string") session.kind = classified.kind;
    if (session.game === undefined) session.game = null;
    if (!Number.isFinite(session.startedAt)) session.startedAt = now();
    if (typeof session.voiceLang !== "string") {
      session.voiceLang =
        languageOf(lastUtteranceText) === "ru" ||
        languageOf(sessionGoal) === "ru"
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
    invalidateBrainTurns();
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

  async function startFromAsk(id, goal, kind = null, game = null, turn = null) {
    if (!isBrainTurnCurrent(turn)) {
      emitLog("voice_goal_stale_ignored", { id });
      return { ok: false, reason: "superseded" };
    }
    const started = await requestSessionStart({ goal, kind, game });
    if (started.ok) {
      if (acksMode === "echo") {
        reply(id, startingAck(goal));
      } else {
        writeStatus();
        if (startChimeEnabled) {
          sendChild({ type: "cue", cue: "start" });
        }
        emitLog("voice_goal_minimal_ack", {
          id,
          chime: startChimeEnabled,
        });
      }
      return started;
    }
    if (started.reason === "superseded") {
      reply(id, "Cancelled.");
      return started;
    }
    reply(id, `I could not start that: ${started.error}`);
    return started;
  }

  async function dispatchGoalAsk(id, route, turn = null) {
    const pending = unexpiredPending();
    if (pending) {
      reply(id, pendingReminderText(pending, route.language));
      return;
    }
    const directiveText =
      typeof route.text === "string" ? route.text : String(route.goal ?? "");
    if (active && route.forceNew !== true) {
      if (route.forceSteer === true || isSteeringDirective(directiveText)) {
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
          if (acksMode === "echo") {
            reply(id, steeringAck(directiveText));
          } else {
            writeStatus();
            emitLog("voice_steer_minimal_ack", {
              id,
              chars: directiveText.length,
            });
          }
          return;
        }
      }
    }
    const goal =
      typeof route.goal === "string" && route.goal ? route.goal : directiveText;
    const classified = route.kind
      ? { kind: route.kind, game: route.game ?? null }
      : classifyGoal(goal);
    await startFromAsk(id, goal, classified.kind, classified.game, turn);
  }

  async function dispatchAsk(id, request, route, turn = null) {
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
        await handleChatAsk(id, route, turn);
        return;
      case "new_goal":
        await startFromAsk(id, route.goal, route.kind, route.game, turn);
        return;
      case "goal":
      case "free":
        await dispatchGoalAsk(id, route, turn);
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
    const base = classifyVoiceRequest(request, { active, now });
    lastUtteranceText = request;
    const fastPathIntents = new Set([
      "stop",
      "pause",
      "resume",
      "confirm",
      "status",
      "help",
      "none",
    ]);
    const usesBrain =
      !fastPathIntents.has(base.intent) && base.chatKind !== "time";
    const turn = usesBrain ? beginBrainTurn() : null;
    let route = base;
    if (!fastPathIntents.has(base.intent) && base.chatKind !== "time") {
      const decision = await decideVoiceRoute(request, turn);
      if (!isBrainTurnCurrent(turn)) {
        emitLog("voice_route_stale_ignored", { id });
        return;
      }
      route = routeFromDecision(request, decision);
    }
    try {
      await dispatchAsk(id, request, route, turn);
    } catch (err) {
      if (!isBrainTurnCurrent(turn)) {
        emitLog("voice_ask_stale_error_ignored", { id });
        return;
      }
      const message = `Voice controller error: ${String(err?.message ?? err)}`;
      emitLog("voice_ask_error", { id, error: clipText(message) });
      reply(id, message);
    }
  }

  const speechHttpCfg = cfg?.voice?.speechHttp ?? {};
  let activeSpeechTurn = null;
  let latestSpeechTurnId = null;
  let lazySpeechTurnClient = speechTurnClient;

  function buildSpeechContextHint() {
    const extra = Array.isArray(speechHttpCfg.contextHints)
      ? speechHttpCfg.contextHints
          .filter((x) => typeof x === "string" && x.trim())
          .map((x) => x.trim().slice(0, 40))
          .slice(0, 25)
      : [];
    const baseApps = [
      "Calculator",
      "TextEdit",
      "Finder",
      "Safari",
      "Google Chrome",
      "Terminal",
      "System Settings",
      "DOSBox-X",
      "Xcode",
    ];
    return [...new Set([...baseApps, ...extra])].join(", ");
  }

  function getSpeechTurnClient() {
    if (
      typeof lazySpeechTurnClient === "object" &&
      lazySpeechTurnClient !== null
    ) {
      return lazySpeechTurnClient;
    }
    if (typeof lazySpeechTurnClient === "function") {
      return lazySpeechTurnClient({
        config: cfg,
        stateDir,
        env,
        apiKey: resolvedKey.key,
        fetchImpl:
          typeof fetchImpl === "function" ? fetchImpl : globalThis.fetch,
      });
    }
    const key = resolvedKey.key || env.FISH_AUDIO_API_KEY || "";
    if (!key) return null;
    lazySpeechTurnClient = createSpeechTurnClient({
      apiKey: key,
      voice: cfg?.voice?.tts?.referenceId || undefined,
      baseUrl: speechHttpCfg.baseUrl || "https://api.fish.audio/v1",
      model: speechHttpCfg.model || "realtime-1-mini",
      dailyBudgetUsd: Number(speechHttpCfg.dailyBudgetUsd ?? 0.5),
      maxTurnsPerMinute: Number(speechHttpCfg.maxTurnsPerMinute ?? 20),
      maxHistoryAudioSec: Number(speechHttpCfg.maxHistoryAudioSec ?? 120),
      idleTimeoutMs: Number(speechHttpCfg.idleTimeoutMs ?? 20000),
      maxRequestMs: Number(speechHttpCfg.maxRequestMs ?? 60000),
      contextHint: buildSpeechContextHint(),
      controlKinds: ["stop", "confirm_yes", "confirm_no"],
      ledger: createSpeechSpendLedger({
        filePath: join(stateDir, "voice-speech-spend.json"),
        now,
      }),
      ...(typeof fetchImpl === "function" ? { fetchImpl } : {}),
      now,
    });
    return lazySpeechTurnClient;
  }

  function setLastAskText(text) {
    const clean = clipText(String(text ?? ""));
    if (!clean) return;
    status.lastAsk = { text: clean, at: new Date(now()).toISOString() };
    writeStatus();
  }

  async function waitForShadowText(turn, maxMs = 800) {
    const deadline = Date.now() + maxMs;
    while (!turn.shadowText && Date.now() < deadline && !shuttingDown) {
      await new Promise((r) => {
        const t = setTimeout(r, 40);
        t.unref?.();
      });
    }
    return turn.shadowText ?? "";
  }

  async function handleSpeechAudio(msg) {
    if (shuttingDown) return;
    const id = typeof msg?.id === "string" && msg.id ? msg.id : null;
    if (!id || typeof msg.wavBase64 !== "string" || !msg.wavBase64) {
      emitLog("voice_speech_audio_ignored", { reason: "invalid_payload" });
      return;
    }

    if (activeSpeechTurn) {
      try {
        activeSpeechTurn.controller.abort();
      } catch {
        /* already aborted */
      }
      activeSpeechTurn = null;
    }
    sendChild({ type: "stop_playback" });

    const controller = new AbortController();
    const brainTurn = beginBrainTurn();
    if (brainTurn.signal.aborted) controller.abort();
    else {
      brainTurn.signal.addEventListener(
        "abort",
        () => {
          try {
            controller.abort();
          } catch {
            /* best-effort */
          }
        },
        { once: true },
      );
    }
    const turn = {
      id,
      controller,
      shadowText: null,
      startedAt: now(),
    };
    activeSpeechTurn = turn;
    latestSpeechTurnId = id;

    emitLog("voice_speech_audio", {
      id,
      duration_ms: Number(msg.durationMs) || null,
      barge: msg.barge === true,
    });

    const client = getSpeechTurnClient();
    let result = null;
    try {
      if (!client || typeof client.runTurn !== "function") {
        result = { type: "fallback", reason: "no_fish_api_key" };
      } else {
        result = await client.runTurn({
          wavBase64: msg.wavBase64,
          signal: controller.signal,
          onAudioChunk: async (pcm) => {
            if (
              shuttingDown ||
              controller.signal.aborted ||
              activeSpeechTurn !== turn
            ) {
              return;
            }
            sendChild({
              type: "play_pcm",
              id,
              pcmBase64: Buffer.from(pcm).toString("base64"),
            });
          },
        });
      }
    } catch (err) {
      result = controller.signal.aborted
        ? { type: "aborted" }
        : {
            type: "fallback",
            reason: `speech_turn_exception`,
            detail: clipText(String(err?.message ?? err), 160),
          };
    }

    const isCurrent = activeSpeechTurn === turn && !shuttingDown;
    if (result?.type === "aborted" || controller.signal.aborted) {
      if (isCurrent) activeSpeechTurn = null;
      sendChild({ type: "stop_playback" });
      emitLog("voice_speech_aborted", { id });
      return;
    }
    if (!isCurrent) return;

    if (result?.type === "speech") {
      activeSpeechTurn = null;
      const text = String(result.transcript ?? "").trim();
      sendChild({ type: "play_end", id, transcript: text });
      if (text) {
        status.lastReply = {
          text: clipText(text),
          at: new Date(now()).toISOString(),
        };
        rememberSpoken(text);
        appendChatHistory("assistant", text);
        writeStatus();
      }
      emitLog("voice_speech_reply", {
        id,
        chars: text.length,
        audioBytes: Number(result.audioBytes) || 0,
        cost_usd_micros:
          Number(result.cost?.usdMicros ?? result.cost?.usdMicros) || 0,
      });
      return;
    }

    if (result?.type === "desktop_task") {
      const task = String(result.task ?? "").trim();
      sendChild({ type: "stop_playback" });
      activeSpeechTurn = null;
      if (!task) {
        emitLog("voice_speech_empty_task", { id });
        reply(id, "I did not catch the task. Please say it again.");
        return;
      }
      if (turn.shadowText) setLastAskText(turn.shadowText);
      else setLastAskText(task);
      appendChatHistory("user", turn.shadowText || task);
      emitLog("voice_speech_desktop_task", { id, chars: task.length });
      const classified = classifyGoal(task);
      const bt = beginBrainTurn();
      await startFromAsk(id, task, classified.kind, classified.game, bt);
      return;
    }

    if (result?.type === "control") {
      sendChild({ type: "stop_playback" });
      activeSpeechTurn = null;
      const kind = String(result.kind ?? "");
      emitLog("voice_speech_control", { id, kind });
      if (kind === "stop") {
        await stopCommand(id);
      } else if (kind === "confirm_yes" || kind === "confirm_no") {
        if (!unexpiredPending()) {
          reply(id, "There is no pending confirmation.");
          return;
        }
        handleConfirmAnswer(id, kind === "confirm_yes");
      } else {
        emitLog("voice_speech_control_unknown", { id, kind });
      }
      return;
    }

    // fallback (budget, rate limit, network error, invalid output, etc.)
    activeSpeechTurn = null;
    emitLog("voice_speech_fallback", {
      id,
      reason: result?.reason ?? "unknown",
    });
    sendChild({ type: "stop_playback" });
    if (speechHttpCfg.fallbackToPipeline === false) {
      return;
    }
    const shadow = turn.shadowText || (await waitForShadowText(turn, 800));
    if (shuttingDown) return;
    if (shadow) {
      try {
        await handleAsk({ id: `pipe-${id}`, request: shadow });
      } catch (err) {
        emitLog("voice_speech_fallback_error", {
          id,
          error: clipText(String(err?.message ?? err)),
        });
      }
      return;
    }
    reply(id, "I did not catch that. Please repeat.");
  }

  function handleShadowTranscript(msg) {
    const id = typeof msg?.id === "string" ? msg.id : "";
    const text = clipText(String(msg?.text ?? ""));
    if (!id || !text) return;
    if (activeSpeechTurn && activeSpeechTurn.id === id) {
      activeSpeechTurn.shadowText = text;
    }
    if (id === latestSpeechTurnId) {
      setLastAskText(text);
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
    if (msg.type === "ask_audio") {
      void handleSpeechAudio(msg);
      return;
    }
    if (msg.type === "shadow_transcript") {
      handleShadowTranscript(msg);
      return;
    }
    if (msg.type === "barge_in") {
      if (activeSpeechTurn) {
        try {
          activeSpeechTurn.controller.abort();
        } catch {
          /* already aborted */
        }
      }
      invalidateBrainTurns();
      emitLog("voice_barge_in", {
        at:
          typeof msg.at === "number" && Number.isFinite(msg.at)
            ? msg.at
            : now(),
      });
      return;
    }
    if (msg.type === "listening") {
      lastChildListeningAt = Date.now();
      if (localRealtimeBudget) {
        if (msg.connection === "open" && !localRealtimeBudget.isActive()) {
          const started = localRealtimeBudget.beginSession();
          if (!started.ok) {
            emitLog("voice_realtime_budget_refused", {
              reason: started.reason,
            });
            void shutdown(started.reason ?? "realtime_daily_budget_exceeded");
          }
        } else if (
          localRealtimeBudget.isActive() &&
          (msg.connection === "idle" ||
            msg.connection === "closed" ||
            msg.connection === "connecting")
        ) {
          localRealtimeBudget.endSession(`connection_${msg.connection}`);
        }
      }
      const nextListening = msg.listening === true && !shuttingDown;
      const nextReason = msg.reason ? clipText(String(msg.reason), 80) : null;
      const nextConnection = msg.connection
        ? clipText(String(msg.connection), 40)
        : null;
      if (
        status.listening !== nextListening ||
        status.listeningReason !== nextReason ||
        status.connection !== nextConnection
      ) {
        status.listening = nextListening;
        status.listeningReason = nextReason;
        status.connection = nextConnection;
        emitLog("listening", {
          listening: nextListening,
          reason: nextReason,
          connection: nextConnection,
        });
        writeStatus();
      }
      return;
    }
    if (msg.type === "guard") {
      const phase = msg.phase === "resumed" ? "resumed" : "blocked";
      if (phase === "blocked") {
        localRealtimeBudget?.endSession("guard_blocked");
      }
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
      status.listeningReason = null;
      status.connection = null;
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
    localRealtimeBudget?.endSession("child_exit");
    emitLog("voice_child_exit", {
      code: code ?? null,
      signal: signal ?? null,
      shuttingDown,
    });
    if (shuttingDown) return;
    if (status.listening) {
      status.listening = false;
      status.listeningReason = "child_exit";
      status.connection = null;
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
      status.listeningReason = "child_exit";
      status.connection = null;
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
      invalidateBrainTurns();
      if (activeSpeechTurn) {
        try {
          activeSpeechTurn.controller.abort();
        } catch {
          /* best-effort */
        }
        activeSpeechTurn = null;
      }
      localRealtimeBudget?.endSession("driver_shutdown");
      emitLog("voice_shutdown", { reason });
      stopEpoch += 1;
      const session = active;
      active = null;
      status.activeSession = null;
      status.pendingConfirmId = null;
      status.listening = false;
      status.listeningReason = null;
      status.connection = null;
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
  const isSpeechHttp =
    typeof voiceClientPath === "string" &&
    basename(voiceClientPath) === SPEECH_HTTP_VOICE_CLIENT_NAME;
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
    ipc: isSpeechHttp
      ? {
          in: ["ask", "ask_audio", "shadow_transcript", "barge_in"],
          out: [
            "answer",
            "say",
            "play_pcm",
            "play_end",
            "stop_playback",
            "cue",
          ],
        }
      : { in: ["ask"], out: ["answer", "say"] },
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
  const resolvedClientPath = resolveVoiceClientPath({
    voiceClientPath,
    config: cfg,
    env,
  });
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
  enforceRealtimeGate = null,
  realtimeFetchImpl = null,
  sessionRunner = null,
  sessionDeps = null,
  chatAnswer = null,
  chatBrain = null,
  chatDecider = null,
  chatDeciderTimeoutMs = VOICE_CHAT_DECIDER_TIMEOUT_MS,
  speechTurnClient = null,
  plannerTransport = null,
  fetchImpl = null,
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
    driver = await createVoiceDriver({
      voiceDir: prepared.voiceDir,
      stateDir: prepared.stateDir,
      runsDir: prepared.runsDir,
      env,
      config: prepared.config,
      log,
      childFactory,
      voiceClientPath: prepared.voiceClientPath,
      enforceRealtimeGate,
      realtimeFetchImpl,
      sessionRunner,
      sessionDeps,
      chatAnswer,
      chatBrain,
      chatDecider,
      chatDeciderTimeoutMs,
      speechTurnClient,
      fetchImpl,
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
          : err?.code === "realtime_spend_gate_refused"
            ? (err?.gateReason ?? "realtime_spend_gate_refused")
            : "voice_start_failed",
      error: String(err?.message ?? err),
      plan: prepared.plan,
    };
  }
  const result = await driver.done;
  return { ...result, plan: prepared.plan };
}
