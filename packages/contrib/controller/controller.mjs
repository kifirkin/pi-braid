// System One controller for the JEV desktop loop. One frame in, one batched
// typed JEV request out, one gated decision back: act, confirm, escalate, stop
// or re-perceive. Thresholds and the safety floor follow DESIGN.md; the request
// builder and noul classifier come from decision-client.mjs. No clock and no
// randomness live here, so a recorded transport replays a trace deterministically.
import { createHash } from "node:crypto";
import {
  DEFAULT_MODEL,
  DEFAULT_PROVIDERS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_URL,
  INTERACTIVE_TIMEOUT_MS,
  assetFromImage,
  buildRequest,
  classify,
  decide as gatewayDecide,
  resolveKey,
} from "./decision-client.mjs";

export const OUTCOMES = ["act", "confirm", "escalate", "stop", "re-perceive"];

export const DEFAULT_THRESHOLDS = {
  // goal_reached noul: >= stopAt stops, (rePerceiveAt, stopAt) re-perceives.
  stopAt: 0.8,
  rePerceiveAt: 0.4,
  // next_action_safe noul: <= confirmBelow confirms, up to escalateSafeBelow
  // escalates, above it acts.
  confirmBelow: 0.5,
  escalateSafeBelow: 0.8,
  // action choice top probability below this never acts.
  minActionProb: 0.6,
  // three consecutive frames with different top actions ask the owner.
  disagreementLimit: 3,
  // consecutive re-perceive decisions over the same state ask the owner.
  rePerceiveLimit: 3,
};

/** Thresholds for game/autopilot sessions: pixel-only screens rarely carry
 *  desktop-calibrated action/safety probabilities, and movement actions
 *  legitimately change on every frame. Autopilot never turns uncertainty into
 *  an owner confirmation; unsafe/chord-bound actions still stop or skip. */
export const GAME_THRESHOLDS = Object.freeze({
  stopAt: 0.85,
  rePerceiveAt: 0.95,
  confirmBelow: 0.05,
  escalateSafeBelow: 0.1,
  minActionProb: 0.2,
  disagreementLimit: 3,
  rePerceiveLimit: 8,
});

export const GAME_ALLOWED_ACTIONS = Object.freeze([
  "key",
  "focus_window",
  "click_point",
  "read_screen",
  "stop",
]);

export const HOLD_MS_BY_OPTION = Object.freeze({
  none: 5,
  tap: 60,
  short: 200,
  medium: 450,
  long: 900,
});

/** Games treat directional keys as held inputs: very short arrow taps often
 *  only turn a character in place rather than moving them. */
export const GAME_DIRECTIONAL_MIN_HOLD_MS = 150;

const DIRECTIONAL_KEYS = new Set(["left", "right", "up", "down"]);

export const HOLD_MS_OPTIONS = Object.freeze(Object.keys(HOLD_MS_BY_OPTION));

export function resolveHoldMs(answer) {
  const label = answerText(answer);
  if (!label) return 5;
  const key = String(label).trim().toLowerCase();
  if (key in HOLD_MS_BY_OPTION) return HOLD_MS_BY_OPTION[key];
  const numeric = Number(key.replace(/ms$/, "").trim());
  if (Number.isFinite(numeric)) {
    return Math.min(3000, Math.max(0, Math.round(numeric)));
  }
  return 5;
}

export const GAME_APP_NAME = "dosbox-x";

/** Wrap a live sender for a launched game session: only game-profile action
 *  kinds pass, and key/click/focus intents carry the game pid and focusIfNeeded
 *  so input.swift verifies (or brings up) that exact window before posting and
 *  refuses on a locked screen. */
export function createGameScopedSender(
  baseSender,
  { pid, app = GAME_APP_NAME, allowedActions = GAME_ALLOWED_ACTIONS } = {},
) {
  if (typeof baseSender !== "function") {
    throw new Error("game sender: baseSender must be a function");
  }
  const targetPid = Number(pid);
  if (!Number.isInteger(targetPid) || targetPid <= 1) {
    throw new Error("game sender: pid must be an integer > 1");
  }
  const allowed = Array.isArray(allowedActions)
    ? new Set(allowedActions)
    : new Set(GAME_ALLOWED_ACTIONS);
  const sender = (intent) => {
    const raw = intent && typeof intent === "object" ? intent : {};
    const kind = raw.kind ?? raw.action ?? null;
    if (!allowed.has(kind)) {
      return {
        ok: false,
        refused: true,
        reason: "action_outside_game_profile",
      };
    }
    const params = {
      ...(raw.params && typeof raw.params === "object" ? raw.params : {}),
    };
    if (kind === "key" || kind === "click_point" || kind === "type_text") {
      params.pid = targetPid;
      params.focusIfNeeded = true;
    } else if (kind === "focus_window") {
      params.pid = targetPid;
      params.app = app;
      params.title = "";
    }
    return baseSender({ ...raw, kind, params });
  };
  sender.enabled = baseSender.enabled !== false;
  return sender;
}

/** Compose a game session goal from a game spec's prompt and caller objective. */
export function buildGameGoal(spec, extraGoal = "") {
  const title = spec?.title || spec?.id || "the DOS game";
  const promptPart =
    typeof spec?.prompt === "string" && spec.prompt.trim()
      ? spec.prompt.trim()
      : null;
  const extra = String(extraGoal ?? "").trim();
  return [
    promptPart
      ? `Play ${title} in the DOSBox-X window. ${promptPart}`
      : `Play ${title} in the DOSBox-X window. Use key chords and hold durations to control the game and advance menus and cutscenes.`,
    extra && extra !== title
      ? `Player objective: ${extra}.`
      : "Keep playing actively and make visible progress in the game.",
  ].join(" ");
}

// Same floor shape as the executor; the controller refuses before the event
// exists, and the executor refuses again before any event leaves the machine.
export const DEFAULT_SAFETY = {
  forbiddenLabelPattern:
    /(?<![\p{L}\p{N}_])(?:send|delete|trash|pay|purchase|install|uninstall|password|permission|Удалить|Отправить|Оплатить|Установить|Стереть)(?![\p{L}\p{N}_])/iu,
  forbiddenTextPattern: /(rm\s+-rf|sudo\s|password\s*[:=])/iu,
};

export const ASSET_NAME = "screen";

export { INTERACTIVE_TIMEOUT_MS };

const ACTING_ACTIONS = new Set([
  "click_element",
  "click_point",
  "type_text",
  "key",
  "scroll",
  "open_app",
  "focus_window",
]);

const SIGNAL_FREE_ACTIONS = new Set(["stop", "read_screen"]);

const DEFAULT_ASK_QUESTION =
  "I need your input before continuing. What should I do?";

export const POINT_COLUMNS = 16;
export const POINT_ROWS = 10;
export const DEFAULT_SCREEN = Object.freeze({ width: 1440, height: 900 });

export const KEY_MODIFIERS = [
  "none",
  "cmd",
  "shift",
  "ctrl",
  "alt",
  "cmd+shift",
  "cmd+ctrl",
  "cmd+alt",
  "ctrl+alt",
];

export const KEY_OPTIONS = [
  "none",
  "enter",
  "space",
  "escape",
  "tab",
  "backspace",
  "delete",
  "up",
  "down",
  "left",
  "right",
  "home",
  "end",
  "page_up",
  "page_down",
  ..."0123456789",
  ..."abcdefghijklmnopqrstuvwxyz",
];

// Answer labels to input.swift's keyCodes tokens; the helper names page keys
// without underscores and calls forward delete forwarddelete.
const KEY_LABEL_TO_TOKEN = {
  enter: "enter",
  space: "space",
  escape: "escape",
  tab: "tab",
  backspace: "backspace",
  delete: "forwarddelete",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  home: "home",
  end: "end",
  page_up: "pageup",
  page_down: "pagedown",
};
for (const ch of "0123456789abcdefghijklmnopqrstuvwxyz") {
  KEY_LABEL_TO_TOKEN[ch] = ch;
}

const KEY_TOKEN_ALIASES = {
  return: "return",
  esc: "escape",
  page_up: "pageup",
  page_down: "pagedown",
};

const MODIFIER_ALIASES = {
  command: "cmd",
  meta: "cmd",
  control: "ctrl",
  opt: "alt",
  option: "alt",
};

const MODIFIER_ORDER = ["cmd", "ctrl", "alt", "shift"];
const CHORD_MODIFIER_TOKENS = new Set([
  "cmd",
  "command",
  "meta",
  "shift",
  "ctrl",
  "control",
  "alt",
  "opt",
  "option",
]);

// CGEvent scroll wheels: positive dy is up and positive dx is right; half a
// page is a 240 px pulse, a full page is 720 px.
export const SCROLL_PULSES = Object.freeze({
  up_half: Object.freeze({ dx: 0, dy: 240 }),
  down_half: Object.freeze({ dx: 0, dy: -240 }),
  up_page: Object.freeze({ dx: 0, dy: 720 }),
  down_page: Object.freeze({ dx: 0, dy: -720 }),
  left_half: Object.freeze({ dx: -240, dy: 0 }),
  right_half: Object.freeze({ dx: 240, dy: 0 }),
});

const SCROLL_DESCRIPTIONS = {
  up_half: "Scroll up half a page to reveal more content above.",
  down_half: "Scroll down half a page to reveal more content below.",
  up_page: "Scroll up a full page to reveal more content above.",
  down_page: "Scroll down a full page to reveal more content below.",
  left_half: "Scroll left half a page to reveal more content to the left.",
  right_half: "Scroll right half a page to reveal more content to the right.",
};

const ACTION_QUESTION = {
  type: "choice",
  instructions:
    "The goal_text is the owner's request. screen_state is a text summary of the current screen: the active app and window, the focused element, and candidate elements with ids, roles and labels. Which single next action moves the goal forward?",
  criteria: {
    click_element:
      "Click one of the candidate elements in screen_state.elements.",
    click_point:
      "Click an arbitrary point on screen by choosing its column and row in point_x and point_y.",
    type_text:
      "Type text from the goal, guidance or a text answer into a focused field.",
    key: "Press a key or chord such as Enter, Escape, Cmd+Space or Cmd+C.",
    scroll: "Scroll the focused view to reveal more content.",
    open_app: "Open or switch to an application named in the goal.",
    focus_window: "Bring an open window or application window to the front.",
    read_screen:
      "The screen_state is too thin to decide; read the screen again.",
    ask: "Ask the owner a short clarifying question before acting.",
    stop: "The goal is already reached or the request is finished; take no action.",
  },
};

const KEY_DESCRIPTIONS = {
  none: "No key press is needed.",
  enter: "Press Enter to confirm, accept or submit.",
  space: "Press Space to fire, jump, pause or insert a space.",
  escape: "Press Escape to cancel, open a menu or leave a screen.",
  tab: "Press Tab to switch focus or cycle to the next field.",
  backspace: "Press Backspace to delete the character before the cursor.",
  delete: "Press Forward Delete to delete the character after the cursor.",
  up: "Press Up to move or select upward.",
  down: "Press Down to move or select downward.",
  left: "Press Left to move or select left.",
  right: "Press Right to move or select right.",
  home: "Press Home to jump to the start of a line or list.",
  end: "Press End to jump to the end of a line or list.",
  page_up: "Press Page Up to scroll one page up.",
  page_down: "Press Page Down to scroll one page down.",
};

const KEY_QUESTION = {
  type: "choice",
  instructions:
    "If the next action is key, which single key should be pressed? Pick none when no key press is needed. Combine it with the modifier question for chords such as cmd+space, cmd+c or shift+right.",
  criteria: Object.fromEntries(
    KEY_OPTIONS.map((option) => {
      if (KEY_DESCRIPTIONS[option]) return [option, KEY_DESCRIPTIONS[option]];
      if (/^[0-9]$/.test(option)) {
        return [option, `Press the ${option} key.`];
      }
      return [option, `Press the letter ${option}.`];
    }),
  ),
};

const MODIFIER_DESCRIPTIONS = {
  none: "No modifier key is held.",
  cmd: "Hold Command (cmd).",
  shift: "Hold Shift.",
  ctrl: "Hold Control (ctrl).",
  alt: "Hold Option/Alt (alt).",
  "cmd+shift": "Hold Command and Shift.",
  "cmd+ctrl": "Hold Command and Control.",
  "cmd+alt": "Hold Command and Option.",
  "ctrl+alt": "Hold Control and Option.",
};

const MODIFIER_QUESTION = {
  type: "choice",
  instructions:
    "If the next action is key, which modifier keys are held with the key? Pick none for an unmodified key.",
  criteria: Object.fromEntries(
    KEY_MODIFIERS.map((modifier) => [
      modifier,
      MODIFIER_DESCRIPTIONS[modifier] ?? modifier,
    ]),
  ),
};

const POINT_X_QUESTION = {
  type: "choice",
  instructions:
    "If the next action is click_point, which horizontal sixteenth of the screen should be clicked?",
  criteria: Object.fromEntries(
    Array.from({ length: POINT_COLUMNS }, (_, i) => [
      String(i),
      `Column ${i} of ${POINT_COLUMNS}: left to right, 0 is the leftmost sixteenth.`,
    ]),
  ),
};

const POINT_Y_QUESTION = {
  type: "choice",
  instructions:
    "If the next action is click_point, which vertical tenth of the screen should be clicked?",
  criteria: Object.fromEntries(
    Array.from({ length: POINT_ROWS }, (_, i) => [
      String(i),
      `Row ${i} of ${POINT_ROWS}: top to bottom, 0 is the topmost tenth.`,
    ]),
  ),
};

const SCROLL_QUESTION = {
  type: "choice",
  instructions:
    "If the next action is scroll, which direction and amount should be scrolled to reveal more content?",
  criteria: { ...SCROLL_DESCRIPTIONS },
};

const TEXT_QUESTION = {
  type: "text",
  instructions:
    "If the next action is type_text, enter the exact text to type. Leave it empty when type_text should not run.",
};

const QUESTION_QUESTION = {
  type: "text",
  instructions:
    "If the next action is ask, enter the short clarifying question to put to the owner. Leave it empty when ask is not the next action.",
};

/** Builder for the optional free-text question; off by default until the
 *  gateway accepts the shape, so the default request stays on verified types. */
export function buildTextQuestion() {
  return { ...TEXT_QUESTION };
}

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

function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

const OPEN_APP_VERBS = [
  "bring\\s+up",
  "switch\\s+to",
  "open",
  "launch",
  "start",
  "открой",
  "открыть",
  "запусти",
  "запустить",
  "переключись\\s+на",
  "покажи",
];

const OPEN_APP_VERB_PATTERN = new RegExp(
  `(?:^|[\\s,;:!?.])(?:${OPEN_APP_VERBS.join("|")})\\s+`,
  "iu",
);

const APP_NAME_QUOTES = /^["'«»“”‘’]+|["'«»“”‘’]+$/gu;

function cleanAppName(raw) {
  let name = String(raw ?? "").trim();
  name = name.split(/\s+(?:and|и)\s+/iu)[0].trim();
  name = name.replace(APP_NAME_QUOTES, "").trim();
  name = name.replace(/^(?:the|приложение)\s+/iu, "").trim();
  name = name.replace(APP_NAME_QUOTES, "").trim();
  name = name.replace(/[.,;:!?]+$/u, "").trim();
  if (!name) return null;
  if (/^(?:app|application|приложение)$/iu.test(name)) return null;
  return name;
}

/** Derive the application name for an open_app decision from the goal text:
 *  English open/launch/start/switch to/bring up <name>, Russian
 *  открой/открыть/запусти/запустить/переключись на/покажи <name>. Returns null
 *  when the goal names no application. */
export function deriveAppName(goal) {
  const text = String(goal ?? "").trim();
  if (!text) return null;
  const match = OPEN_APP_VERB_PATTERN.exec(text);
  if (!match) return null;
  return cleanAppName(text.slice(match.index + match[0].length));
}

const FOCUS_VERBS = [
  "focus\\s+on",
  "focus",
  "switch\\s+to",
  "go\\s+to",
  "bring\\s+up",
  "activate",
  "переключись\\s+на",
  "перейди\\s+в",
  "сфокусируйся\\s+на",
];

const FOCUS_VERB_PATTERN = new RegExp(
  `(?:^|[\\s,;:!?.])(?:${FOCUS_VERBS.join("|")})\\s+`,
  "iu",
);

function cleanWindowTitle(raw) {
  let title = String(raw ?? "").trim();
  title = title.split(/\s+(?:and|и)\s+/iu)[0].trim();
  title = title.replace(APP_NAME_QUOTES, "").trim();
  title = title
    .replace(/^(?:(?:the|a)\s+)?(?:window\s+|окно\s+|окне\s+)/iu, "")
    .trim();
  title = title.replace(/^(?:the|a)\s+/iu, "").trim();
  title = title.replace(APP_NAME_QUOTES, "").trim();
  title = title.replace(/[.,;:!?]+$/u, "").trim();
  title = title.replace(/\s+(?:window|окно)$/iu, "").trim();
  if (!title) return null;
  if (/^(?:window|окно)$/iu.test(title)) return null;
  return title;
}

/** Derive a focus_window title from the goal text: English focus on / focus /
 *  switch to / go to / bring up / activate <title>, Russian переключись на /
 *  перейди в / сфокусируйся на <title>. Returns null when the goal names none. */
export function deriveFocusTitle(goal) {
  const text = String(goal ?? "").trim();
  if (!text) return null;
  const match = FOCUS_VERB_PATTERN.exec(text);
  if (!match) return null;
  return cleanWindowTitle(text.slice(match.index + match[0].length));
}

const TYPE_VERB_PATTERN =
  /(?:^|[\s,;:!?.])(?:type|введи|напиши|напечатай)\s*:?\s+/iu;

const QUOTE_OPENERS = {
  '"': '"',
  "'": "'",
  "\u00ab": "\u00bb",
  "\u201c": "\u201d",
  "\u2018": "\u2019",
};

const TYPE_CLAUSE_STOP =
  /\s+(?:then(?!\p{L}|\p{N})|into(?!\p{L}|\p{N})|and\s+(?:press|hit|click|tap|enter|return|select|wait)(?!\p{L}|\p{N})|и\s+нажми(?!\p{L}|\p{N})|и\s+введи(?!\p{L}|\p{N})|и\s+удали(?!\p{L}|\p{N})|затем(?!\p{L}|\p{N})|в\s+поле(?!\p{L}|\p{N})|в\s+строку(?!\p{L}|\p{N}))/iu;

/** Extract a literal to type from a goal or owner guidance: `type "..."`,
 *  `введи "..."`, `напиши "..."` with straight or angle quotes, or the clause
 *  after `type `/`введи ` up to its end. Returns null when no literal is named. */
export function extractTypedText(text) {
  const source = String(text ?? "");
  if (!source.trim()) return null;
  const verb = TYPE_VERB_PATTERN.exec(source);
  if (!verb) return null;
  const rest = source.slice(verb.index + verb[0].length).trimStart();
  if (!rest) return null;
  const first = rest[0];
  if (Object.prototype.hasOwnProperty.call(QUOTE_OPENERS, first)) {
    const close = QUOTE_OPENERS[first];
    const end = rest.indexOf(close, 1);
    if (end < 0) return null;
    const inner = rest.slice(1, end);
    return inner.trim() ? inner : null;
  }
  let clause = rest.split(/\r?\n/)[0];
  const punct = clause.search(/[.;!?](?=\s|$)/);
  let cut = punct >= 0 ? punct : clause.length;
  const stop = TYPE_CLAUSE_STOP.exec(clause);
  if (stop) cut = Math.min(cut, stop.index);
  clause = clause.slice(0, cut).trim();
  return clause || null;
}

function answerText(answer) {
  if (typeof answer === "string") return answer;
  if (isObject(answer)) {
    if (typeof answer.choice === "string") return answer.choice;
    if (typeof answer.value === "string") return answer.value;
  }
  return null;
}

function canonicalModifier(raw) {
  if (raw == null) return null;
  const text = String(raw).trim().toLowerCase();
  if (!text || text === "none") return null;
  const parts = text
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  const seen = new Set();
  for (const part of parts) {
    const token = MODIFIER_ALIASES[part] ?? part;
    if (!MODIFIER_ORDER.includes(token)) return undefined;
    seen.add(token);
  }
  return MODIFIER_ORDER.filter((token) => seen.has(token)).join("+");
}

/** Compose the key chord from the key and modifier answers. A key choice is
 *  mapped to an input.swift keyCodes token and prefixed with the chosen
 *  modifier; a string/value key stays a chord as given (lowercased, with
 *  page_up/page_down/esc aliases mapped). Returns null when no valid chord can
 *  be composed. */
export function composeChord(answers) {
  const rawKey = answers?.key;
  let kind = null;
  let raw = null;
  if (typeof rawKey === "string") {
    kind = "string";
    raw = rawKey;
  } else if (isObject(rawKey)) {
    if (typeof rawKey.choice === "string") {
      kind = "choice";
      raw = rawKey.choice;
    } else if (typeof rawKey.value === "string") {
      kind = "string";
      raw = rawKey.value;
    }
  }
  if (kind === null) return null;
  const modifierRaw = answerText(answers?.modifier);
  const modifier = canonicalModifier(modifierRaw);
  if (modifier === undefined) return null;
  if (kind === "choice") {
    const lower = raw.trim().toLowerCase();
    if (!lower || lower === "none") return null;
    const token = KEY_LABEL_TO_TOKEN[lower];
    if (!token) return null;
    return modifier ? `${modifier}+${token}` : token;
  }
  const lower = raw.trim().toLowerCase();
  if (!lower || lower === "none") return null;
  const parts = lower
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.length === 1) {
    const token = KEY_TOKEN_ALIASES[parts[0]] ?? parts[0];
    return modifier ? `${modifier}+${token}` : token;
  }
  const keyPart = parts[parts.length - 1];
  const modParts = parts.slice(0, -1);
  if (!modParts.every((token) => CHORD_MODIFIER_TOKENS.has(token))) {
    return null;
  }
  const token = KEY_TOKEN_ALIASES[keyPart] ?? keyPart;
  return [...modParts, token].join("+");
}

/** Map one point_x/point_y cell to the pixel at its centre, clamped to the
 *  screen bounds. Returns null for an out-of-range cell or screen size. */
export function pointCellToPixels(column, row, width, height) {
  const col = Number(column);
  const r = Number(row);
  const w = Number(width);
  const h = Number(height);
  if (!Number.isInteger(col) || col < 0 || col >= POINT_COLUMNS) return null;
  if (!Number.isInteger(r) || r < 0 || r >= POINT_ROWS) return null;
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return null;
  }
  const x = Math.min(
    Math.round(w - 1),
    Math.max(0, Math.round(((col + 0.5) * w) / POINT_COLUMNS)),
  );
  const y = Math.min(
    Math.round(h - 1),
    Math.max(0, Math.round(((r + 0.5) * h) / POINT_ROWS)),
  );
  return { x, y };
}

function positiveSize(candidate) {
  if (!candidate || typeof candidate !== "object") return null;
  const width = Number(candidate.width);
  const height = Number(candidate.height);
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  if (width <= 0 || height <= 0) return null;
  return { width: Math.round(width), height: Math.round(height) };
}

/** Resolve the screen size in points used by click_point: state.screen first,
 *  then an explicit input/frame screen or captured image size, then the union
 *  of the element bounds, then DEFAULT_SCREEN (1440x900). */
export function resolveScreenSize(state, input = {}) {
  const sources = [
    state?.screen,
    input?.screen,
    input?.frame?.screen,
    input?.frame?.image,
    input?.frame?.screenshot,
    input?.image,
    { width: input?.screenWidth, height: input?.screenHeight },
    { width: input?.width, height: input?.height },
    { width: state?.width, height: state?.height },
  ];
  for (const source of sources) {
    const size = positiveSize(source);
    if (size) return size;
  }
  const elements = Array.isArray(state?.elements) ? state.elements : [];
  let maxX = 0;
  let maxY = 0;
  for (const element of elements) {
    const bbox = element?.bbox;
    let x;
    let y;
    let w;
    let h;
    if (Array.isArray(bbox) && bbox.length >= 4) {
      [x, y, w, h] = bbox.map(Number);
    } else if (isObject(bbox)) {
      x = Number(bbox.x);
      y = Number(bbox.y);
      w = Number(bbox.w ?? bbox.width);
      h = Number(bbox.h ?? bbox.height);
    } else {
      continue;
    }
    if (
      [x, y, w, h].every(Number.isFinite) &&
      w > 0 &&
      h > 0 &&
      x >= 0 &&
      y >= 0
    ) {
      maxX = Math.max(maxX, x + w);
      maxY = Math.max(maxY, y + h);
    }
  }
  if (maxX > 0 && maxY > 0) {
    return { width: Math.ceil(maxX), height: Math.ceil(maxY) };
  }
  return { ...DEFAULT_SCREEN };
}

/** Map a scroll answer to its dx/dy pulse; null for a missing or unknown
 *  answer. */
export function resolveScrollPulse(label) {
  const key = String(label ?? "")
    .trim()
    .toLowerCase();
  if (!key || key === "none") return null;
  const pulse = SCROLL_PULSES[key];
  return pulse ? { dx: pulse.dx, dy: pulse.dy } : null;
}

function windowTitleOf(entry) {
  if (typeof entry === "string") return entry.trim();
  if (isObject(entry)) {
    const raw =
      entry.title ?? entry.label ?? entry.window_title ?? entry.windowTitle;
    return typeof raw === "string" ? raw.trim() : "";
  }
  return "";
}

/** Open window titles carried by a state: state.windows entries plus elements
 *  whose role is window, deduplicated in order. */
export function listWindowTitles(state) {
  const titles = [];
  const push = (entry) => {
    const title = windowTitleOf(entry);
    if (title && !titles.includes(title)) titles.push(title);
  };
  if (Array.isArray(state?.windows)) state.windows.forEach(push);
  if (Array.isArray(state?.elements)) {
    for (const element of state.elements) {
      if (isObject(element) && element.role === "window") push(element.label);
    }
  }
  return titles;
}

/** Stable fingerprint of a frame state, used to drop answers that belong to a
 *  different screen. */
export function stateHash(state) {
  return createHash("sha256")
    .update(JSON.stringify(state ?? {}))
    .digest("hex");
}

export const GUIDANCE_MAX_NOTES = 5;
export const GUIDANCE_MAX_CHARS = 200;
export const OWNER_GUIDANCE_LABEL = "Owner guidance:";

/** Bound and clean owner steering notes: strings only, trimmed to 200 chars
 *  each, the most recent five kept in arrival order. */
export function normalizeOwnerNotes(ownerNotes) {
  const source = Array.isArray(ownerNotes)
    ? ownerNotes
    : typeof ownerNotes === "string"
      ? [ownerNotes]
      : [];
  const out = [];
  for (const raw of source) {
    if (typeof raw !== "string") continue;
    const note = raw.trim().slice(0, GUIDANCE_MAX_CHARS);
    if (!note) continue;
    out.push(note);
  }
  return out.slice(-GUIDANCE_MAX_NOTES);
}

/** Goal text for the gateway request: the raw goal unchanged when no owner
 *  notes exist, otherwise the goal followed by one clearly separated guidance
 *  line. */
export function composeGoalWithGuidance(goal, ownerNotes) {
  const base = String(goal ?? "");
  const notes = normalizeOwnerNotes(ownerNotes);
  if (notes.length === 0) return base;
  const line = `${OWNER_GUIDANCE_LABEL} ${notes.join(" | ")}`;
  return base.trim() ? `${base}\n\n${line}` : line;
}

/** Wrap the compacted ControllerState and goal the way the gateway expects.
 *  The shape matches the probe scenario builder so recorded probe answers stay
 *  valid for the same state. An attached image is named by asset so the
 *  questions can refer to it. */
export function buildGatewayState(goal, state, { imageAsset } = {}) {
  const elements = Array.isArray(state?.elements) ? state.elements : [];
  const windows = listWindowTitles(state);
  const gateway = {
    goal_text: goal ?? "",
    screen_state: {
      app: state?.app ?? "",
      window_title: state?.window_title ?? state?.windowTitle ?? "",
      focused: state?.focused ?? null,
      elements,
    },
    state_version: 1,
    elements_total: elements.length,
    truncated: state?.truncated === true,
  };
  if (windows.length > 0) gateway.screen_state.windows = windows;
  if (typeof imageAsset === "string" && imageAsset) {
    gateway.image_asset = imageAsset;
  }
  return gateway;
}

function withAssetNote(question, imageAsset) {
  if (!imageAsset) return question;
  return {
    ...question,
    instructions: `${question.instructions} The attached screen image is available as asset "${imageAsset}".`,
  };
}

/** The typed questions one request carries. Wording matches the probe
 *  scenario builder when no image is attached; the controller test asserts
 *  they stay identical. `window` is present only when the state lists open
 *  windows, and `text`/`question` only when the opt-in textQuestion flag is on. */
const GAME_ACTION_QUESTION = {
  type: "choice",
  instructions:
    "You are controlling a real-time game inside the focused game window. The attached screen image asset shows the game window; screen_state lists window titles and any text, and recent_actions lists your last game inputs. Choose the single next action to play toward goal_text. If recent_actions repeat without progress, change direction, use a longer hold or try a modifier chord.",
  criteria: {
    key: "Press a game key or modifier chord (with key, modifier and hold_ms): arrows for movement, space/enter/escape for menus or jump, letters for game hotkeys.",
    focus_window:
      "Only use when a non-game window or dialog is visibly covering the game screen; otherwise prefer key to control the game directly.",
    click_point:
      "Click inside the game window at column point_x and row point_y (for clicking menus or start buttons inside the game).",
    read_screen: "Read the game window again before choosing an action.",
    stop: "Stop playing only when the goal's requested play objective is fully finished.",
  },
};

const HOLD_MS_QUESTION = {
  type: "choice",
  instructions:
    "If the next action is key, how long should the key be held down in the game? Movement keys (left/right/up/down) are held inputs that need short, medium or long holds to walk or run the character; tap is for menus, cutscene skips or single action buttons.",
  criteria: {
    tap: "Very brief press (about 60 ms) — for menus, skipping cutscenes, or a tiny nudge/dodge.",
    short: "Short hold (about 200 ms) — one normal step of walking.",
    medium:
      "Medium hold (about 450 ms) — walking a noticeable distance across the room.",
    long: "Long hold (about 900 ms) — running or crossing a wide stretch of floor.",
  },
};

const GAME_KEY_DESCRIPTIONS = Object.freeze({
  enter:
    "Press Enter to start the game, skip intro or cutscene, or open/close an in-game menu.",
  space:
    "Press Space to jump, fire or activate in games that map Space to action.",
  escape: "Press Escape to open or close the game menu or pause dialog.",
  up: "Press Up arrow to climb, jump or move up (combine with hold_ms).",
  down: "Press Down arrow to crouch, climb down or drop from a ledge (combine with hold_ms).",
  left: "Press Left arrow to turn or walk/run left (combine with hold_ms).",
  right: "Press Right arrow to turn or walk/run right (combine with hold_ms).",
});

const GAME_MODIFIER_DESCRIPTIONS = Object.freeze({
  none: "No modifier held.",
  shift: "Hold Shift (grab ledges or run modifier in many DOS platform games).",
  ctrl: "Hold Control (sword attack or action button in many DOS games).",
  alt: "Hold Option/Alt (action, run or secondary button in many DOS games).",
});

export function buildQuestions(
  gatewayState,
  { textQuestion = false, gameMode = false } = {},
) {
  const elements = Array.isArray(gatewayState?.screen_state?.elements)
    ? gatewayState.screen_state.elements
    : [];
  const imageAsset =
    typeof gatewayState?.image_asset === "string"
      ? gatewayState.image_asset
      : null;
  const windows = [];
  if (Array.isArray(gatewayState?.screen_state?.windows)) {
    for (const entry of gatewayState.screen_state.windows) {
      const title = windowTitleOf(entry);
      if (title && !windows.includes(title)) windows.push(title);
    }
  }
  const questions = {
    action: withAssetNote(
      gameMode ? GAME_ACTION_QUESTION : ACTION_QUESTION,
      imageAsset,
    ),
    target: {
      type: "choice",
      instructions:
        "If the next action is click_element, which candidate element id in screen_state.elements should be clicked? Pick none when no element fits." +
        (imageAsset
          ? ` The attached screen image is available as asset "${imageAsset}".`
          : ""),
      criteria: {
        ...Object.fromEntries(
          elements.map((e) => [e.id, `${e.role}: ${e.label}`]),
        ),
        none: "No candidate element applies.",
      },
    },
    key: withAssetNote(KEY_QUESTION, imageAsset),
    modifier: withAssetNote(MODIFIER_QUESTION, imageAsset),
    point_x: withAssetNote(POINT_X_QUESTION, imageAsset),
    point_y: withAssetNote(POINT_Y_QUESTION, imageAsset),
    scroll: withAssetNote(SCROLL_QUESTION, imageAsset),
  };
  if (windows.length > 0) {
    questions.window = withAssetNote(
      {
        type: "choice",
        instructions:
          "If the next action is focus_window, which open window should be brought to the front?",
        criteria: {
          ...Object.fromEntries(
            windows.map((title) => [title, `Window: ${title}`]),
          ),
          none: "No listed window applies.",
        },
      },
      imageAsset,
    );
  }
  if (textQuestion === true) {
    questions.text = withAssetNote(buildTextQuestion(), imageAsset);
    questions.question = withAssetNote(QUESTION_QUESTION, imageAsset);
  }
  if (gameMode) {
    questions.hold_ms = withAssetNote(HOLD_MS_QUESTION, imageAsset);
    questions.key = withAssetNote(
      {
        ...KEY_QUESTION,
        instructions:
          "If the next action is key, which game key should be pressed or held? Pick none only when not pressing a key. Combine with modifier for chords (e.g. shift+right to run/grab) and hold_ms for movement duration.",
        criteria: Object.fromEntries(
          KEY_OPTIONS.map((option) => [
            option,
            GAME_KEY_DESCRIPTIONS[option] ?? KEY_QUESTION.criteria[option],
          ]),
        ),
      },
      imageAsset,
    );
    questions.modifier = withAssetNote(
      {
        ...MODIFIER_QUESTION,
        instructions:
          "If the next action is key, which modifier should be held with it for game actions (Shift to grab/run, Ctrl or Alt to attack/jump)? Use none for plain movement.",
        criteria: Object.fromEntries(
          KEY_MODIFIERS.map((modifier) => [
            modifier,
            GAME_MODIFIER_DESCRIPTIONS[modifier] ??
              MODIFIER_QUESTION.criteria[modifier],
          ]),
        ),
      },
      imageAsset,
    );
  }
  questions.goal_reached = withAssetNote(GOAL_REACHED_QUESTION, imageAsset);
  questions.next_action_safe = withAssetNote(SAFE_QUESTION, imageAsset);
  return questions;
}

function choiceOf(answer) {
  if (!answer || typeof answer.choice !== "string") {
    return { choice: null, prob: null };
  }
  const p = Number(answer.probabilities?.[answer.choice]);
  if (Number.isFinite(p)) return { choice: answer.choice, prob: p };
  const c = Number(answer.confidence);
  return { choice: answer.choice, prob: Number.isFinite(c) ? c : null };
}

function noulOf(answer) {
  if (answer == null) return null;
  const v = Number(answer.noul);
  return Number.isFinite(v) ? v : null;
}

function textValue(answer) {
  if (typeof answer === "string") return answer;
  if (isObject(answer) && typeof answer.value === "string") return answer.value;
  return null;
}

function textOf(answers) {
  return textValue(answers?.text);
}

function questionOf(answers) {
  for (const answer of [answers?.question, answers?.text]) {
    const text = textValue(answer);
    if (text != null && text.trim() !== "") return text.trim();
  }
  return null;
}

function round3(n) {
  return typeof n === "number" && Number.isFinite(n)
    ? Number(n.toFixed(3))
    : null;
}

/**
 * Choice probabilities in the shape the Desk audit page reads: a flat
 * `{ [option]: number }` map, keys sorted, numbers rounded to 4 decimals.
 * Non-numeric entries are dropped; an empty or non-object input answers null
 * so the caller omits the field. Zero entries stay: the Desk filters them for
 * display, and the full distribution stays in the audit trail.
 */
export function normalizeProbabilities(value) {
  if (!isObject(value)) return null;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const raw = value[key];
    if (typeof raw !== "number" || !Number.isFinite(raw)) continue;
    out[key] = Number(raw.toFixed(4));
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Live transport over the decision gateway. By default it delegates to the
 * routed decision client (agent-zero first, venice second) so the key stays
 * inside the routing closure and failover results carry provider and attempts.
 * A caller-supplied callGateway gets the direct single-endpoint shape; the key
 * resolves once from the environment or ~/.zshenv and never leaves this
 * closure. The timeout precedence is explicit `timeoutMs`, then the
 * provider's own `timeoutMs`, then `defaultTimeoutMs` (the config interactive
 * budget), then DEFAULT_TIMEOUT_MS.
 */
export function createLiveTransport({
  callGateway,
  providers = DEFAULT_PROVIDERS,
  provider: providerPin,
  url = DEFAULT_URL,
  model = DEFAULT_MODEL,
  timeoutMs,
  defaultTimeoutMs = INTERACTIVE_TIMEOUT_MS,
  env = process.env,
  zshenvText,
  fetchImpl,
  baseDir,
} = {}) {
  const direct = typeof callGateway === "function";
  const resolved = direct ? resolveKey({ env, zshenvText }) : null;
  let requests = 0;
  const transport = (request) => {
    requests++;
    if (direct) {
      if (!resolved.key) {
        return Promise.reject(
          new Error(
            "controller: no gateway key in AGENT_ZERO_API_KEY_P0 or TYPESAFE_API_KEY (environment or ~/.zshenv)",
          ),
        );
      }
      const payload = {
        state: request.state,
        questions: request.questions,
        model: request.model ?? model,
      };
      if (request.image) {
        try {
          payload.assets = assetFromImage(request.image, {
            name: request.assetName ?? ASSET_NAME,
            baseDir,
          }).assets;
        } catch (err) {
          return Promise.reject(err);
        }
      }
      return callGateway(payload, {
        url,
        key: resolved.key,
        timeoutMs:
          Number(timeoutMs) || Number(defaultTimeoutMs) || DEFAULT_TIMEOUT_MS,
        fetchImpl,
      });
    }
    return gatewayDecide(
      { ...request, model: request.model ?? model },
      {
        providers,
        provider: providerPin,
        timeoutMs: Number(timeoutMs) || undefined,
        defaultTimeoutMs: Number(defaultTimeoutMs) || undefined,
        env,
        zshenvText,
        fetchImpl,
        baseDir,
      },
    );
  };
  transport.getRequestCount = () => requests;
  transport.keySource = resolved ? resolved.source : null;
  transport.keyFrom = resolved ? resolved.from : null;
  transport.routed = !direct;
  return transport;
}

/**
 * Create the controller function the harness calls per frame.
 *
 * Input: { goal, state, frameSeq }. Output (or resolved promise when the
 * transport is async): { action, target, x?, y?, text, key, chord, dx?, dy?,
 * title, name, reason, outcome, signals, proposed?, question?, latencyMs?,
 * provider?, model?, probabilities?, questions?, raw? }. `probabilities` is
 * the action choice's probability map in the Desk shape when the answers
 * carry one.
 */
export function createJevController({
  transport,
  thresholds: thresholdOverrides = {},
  safety: safetyOverrides = {},
  model = DEFAULT_MODEL,
  includeRaw = false,
  typedText = null,
  textQuestion = false,
  autopilot = false,
  allowedActions = null,
} = {}) {
  if (typeof transport !== "function") {
    throw new Error("controller: transport must be a function");
  }
  const isAutopilot = autopilot === true;
  const baseThresholds = isAutopilot
    ? { ...DEFAULT_THRESHOLDS, ...GAME_THRESHOLDS }
    : { ...DEFAULT_THRESHOLDS };
  const thresholds = { ...baseThresholds, ...thresholdOverrides };
  const gameAllowedSet = Array.isArray(allowedActions)
    ? new Set(allowedActions)
    : new Set(GAME_ALLOWED_ACTIONS);
  const recentGameActions = [];
  const rePerceiveLimit =
    Number.isInteger(thresholds.rePerceiveLimit) &&
    thresholds.rePerceiveLimit >= 1
      ? thresholds.rePerceiveLimit
      : DEFAULT_THRESHOLDS.rePerceiveLimit;
  thresholds.rePerceiveLimit = rePerceiveLimit;
  const safety = { ...DEFAULT_SAFETY, ...safetyOverrides };
  const fixedTypedText =
    typeof typedText === "string" && typedText.trim() !== "" ? typedText : null;
  const wantTextQuestion = textQuestion === true;
  const topActionHistory = [];
  let lastRePerceiveHash = null;
  let consecutiveRePerceives = 0;
  let currentGoal = null;

  function resetHistory() {
    topActionHistory.length = 0;
    lastRePerceiveHash = null;
    consecutiveRePerceives = 0;
  }

  function noteGoal(goal) {
    if (goal !== currentGoal) {
      currentGoal = goal ?? null;
      resetHistory();
    }
  }

  function describeProposal(proposal, state) {
    if (!proposal) return "";
    const elements = Array.isArray(state?.elements) ? state.elements : [];
    const el = proposal.target
      ? elements.find((e) => e.id === proposal.target)
      : null;
    const targetText = el
      ? `${el.role} ${el.label}`
      : (proposal.target ??
        proposal.name ??
        (proposal.action === "focus_window" ? proposal.title : null));
    if (targetText) return `${proposal.action} on ${targetText}`;
    if (
      proposal.action === "click_point" &&
      Number.isFinite(proposal.x) &&
      Number.isFinite(proposal.y)
    ) {
      return `click_point at (${proposal.x}, ${proposal.y})`;
    }
    if (proposal.action === "key" && proposal.key != null) {
      return `key ${proposal.key}`;
    }
    if (
      proposal.action === "scroll" &&
      Number.isFinite(proposal.dx) &&
      Number.isFinite(proposal.dy)
    ) {
      return `scroll (${proposal.dx}, ${proposal.dy})`;
    }
    return String(proposal.action);
  }

  function makeDecision(base, extras) {
    const decision = {
      action: base.action,
      reason: base.reason,
      outcome: base.outcome,
    };
    if (base.target != null) decision.target = String(base.target);
    if (base.name != null) decision.name = String(base.name);
    if (base.text != null) decision.text = String(base.text);
    if (base.key != null) decision.key = String(base.key);
    if (base.chord != null) decision.chord = String(base.chord);
    if (base.title != null) decision.title = String(base.title);
    if (Number.isFinite(base.x)) decision.x = Number(base.x);
    if (Number.isFinite(base.y)) decision.y = Number(base.y);
    if (Number.isFinite(base.dx)) decision.dx = Number(base.dx);
    if (Number.isFinite(base.dy)) decision.dy = Number(base.dy);
    if (Number.isFinite(base.holdMs)) decision.holdMs = Number(base.holdMs);
    if (extras.signals) decision.signals = extras.signals;
    if (base.proposed) decision.proposed = base.proposed;
    if (base.question != null) decision.question = String(base.question);
    if (Number.isFinite(extras.latencyMs))
      decision.latencyMs = Number(extras.latencyMs);
    if (extras.frameSeq != null) decision.frameSeq = extras.frameSeq;
    if (extras.provider) decision.provider = String(extras.provider);
    if (extras.model) decision.model = String(extras.model);
    if (extras.probabilities) decision.probabilities = extras.probabilities;
    if (extras.attempts) decision.attempts = extras.attempts;
    if (includeRaw) {
      if (extras.questions) decision.questions = extras.questions;
      if (extras.raw !== undefined) decision.raw = extras.raw;
    }
    return decision;
  }

  function sanitizedAttempts(attempts) {
    if (!Array.isArray(attempts)) return undefined;
    return attempts.map((attempt) => {
      if (!isObject(attempt)) return { error: String(attempt) };
      const clean = {};
      if (attempt.provider != null) clean.provider = String(attempt.provider);
      if (attempt.model != null) clean.model = String(attempt.model);
      if (Number.isInteger(attempt.status)) clean.status = attempt.status;
      if (Number.isFinite(attempt.latencyMs))
        clean.latencyMs = attempt.latencyMs;
      if (attempt.error != null) clean.error = String(attempt.error);
      if (attempt.skipped === true) clean.skipped = true;
      if (attempt.retryable === false) clean.retryable = false;
      return clean;
    });
  }

  function decide({
    goal,
    state,
    frameSeq,
    result,
    questions,
    raw,
    guidance = null,
    typedText: frameTypedText = null,
    screen = null,
  }) {
    const elements = Array.isArray(state?.elements) ? state.elements : [];
    const screenSize = screen ?? resolveScreenSize(state);
    const signals = {
      actionProb: null,
      targetProb: null,
      goalReached: null,
      nextActionSafe: null,
    };
    const latencyMs = Number.isFinite(result?.latencyMs)
      ? result.latencyMs
      : null;
    const provider =
      isObject(result) && typeof result.provider === "string" && result.provider
        ? result.provider
        : undefined;
    const model =
      isObject(result) && typeof result.model === "string" && result.model
        ? result.model
        : undefined;
    const attempts = isObject(result)
      ? sanitizedAttempts(result.attempts)
      : undefined;
    let probabilities = null;
    const baseExtras = () => ({
      signals,
      latencyMs,
      frameSeq,
      questions,
      raw,
      provider,
      model,
      probabilities,
      attempts,
    });
    // A re-perceive over the same state is bounded: after rePerceiveLimit
    // consecutive re-perceives over one fingerprint the controller asks the
    // owner instead of burning the step budget on an unchanged screen. Any
    // non-re-perceive decision, and a changed state, starts a new count.
    const emit = (partial) => {
      let decision = partial;
      if (partial.outcome === "re-perceive") {
        const fingerprint = stateHash(state);
        if (fingerprint === lastRePerceiveHash) {
          consecutiveRePerceives += 1;
        } else {
          lastRePerceiveHash = fingerprint;
          consecutiveRePerceives = 1;
        }
        if (consecutiveRePerceives >= rePerceiveLimit) {
          const checks = consecutiveRePerceives;
          lastRePerceiveHash = null;
          consecutiveRePerceives = 0;
          decision = isAutopilot
            ? {
                outcome: "re-perceive",
                action: "read_screen",
                reason: "autopilot_reperceive_cap",
              }
            : {
                outcome: "escalate",
                action: "ask",
                reason: "no_progress",
                question: `The screen did not change after ${checks} checks. What should I do?`,
              };
        }
      } else {
        lastRePerceiveHash = null;
        consecutiveRePerceives = 0;
      }
      return makeDecision(decision, baseExtras());
    };

    if (!isObject(result)) {
      if (isAutopilot) {
        return emit({
          outcome: "re-perceive",
          action: "read_screen",
          reason: "autopilot_transport_reperceive",
        });
      }
      return emit({
        outcome: "escalate",
        action: "ask",
        reason: "transport_empty_result",
        question: "I could not get a decision for this screen. Should I retry?",
      });
    }
    const seqMismatch =
      result.frameSeq != null && Number(result.frameSeq) !== Number(frameSeq);
    if (seqMismatch) {
      return emit({
        outcome: "re-perceive",
        action: "read_screen",
        reason: "stale_frame",
      });
    }
    const hashMismatch =
      typeof result.stateHash === "string" &&
      result.stateHash !== stateHash(state);
    if (hashMismatch) {
      return emit({
        outcome: "re-perceive",
        action: "read_screen",
        reason: "stale_state",
      });
    }
    const answers = result.answers;
    if (!isObject(answers)) {
      if (isAutopilot) {
        return emit({
          outcome: "re-perceive",
          action: "read_screen",
          reason: "autopilot_missing_answers_reperceive",
        });
      }
      return emit({
        outcome: "escalate",
        action: "ask",
        reason: "missing_answers",
        question: "I got no typed answer for this screen. Should I retry?",
      });
    }

    const action = choiceOf(answers.action);
    const target = choiceOf(answers.target);
    probabilities = normalizeProbabilities(answers.action?.probabilities);
    const goalReached = noulOf(answers.goal_reached);
    const nextActionSafe = noulOf(answers.next_action_safe);
    signals.actionProb = round3(action.prob);
    signals.targetProb = round3(target.prob);
    signals.goalReached = round3(goalReached);
    signals.nextActionSafe = round3(nextActionSafe);

    if (action.choice != null) {
      topActionHistory.push(action.choice);
      while (topActionHistory.length > thresholds.disagreementLimit) {
        topActionHistory.shift();
      }
    }

    // 1. Goal gate: a confident goal_reached stops the loop and skips any action.
    if (goalReached != null) {
      const goalClass = classify(goalReached, {
        askAt: thresholds.stopAt,
        deferBelow: thresholds.rePerceiveAt,
        low: "re-perceive",
      });
      if (goalClass === "yes") {
        return emit({
          outcome: "stop",
          action: "stop",
          reason: "goal_reached",
        });
      }
      if (goalClass === "re-perceive" && !isAutopilot) {
        return emit({
          outcome: "re-perceive",
          action: "read_screen",
          reason: "goal_reached_uncertain",
        });
      }
    }

    // 2. A missing or non-acting action never reaches the executor.
    if (action.choice == null) {
      if (isAutopilot) {
        return emit({
          outcome: "re-perceive",
          action: "read_screen",
          reason: "autopilot_missing_action_reperceive",
        });
      }
      return emit({
        outcome: "escalate",
        action: "ask",
        reason: "missing_action",
        question:
          "I could not choose a next action for this screen. What should I do?",
      });
    }
    if (action.choice === "stop") {
      return emit({
        outcome: "re-perceive",
        action: "read_screen",
        reason: "stop_without_goal_evidence",
      });
    }
    // ask is a question to the owner, never an executable act: surface the
    // model's question answer when it gave one, else a default question.
    if (action.choice === "ask") {
      if (isAutopilot) {
        return emit({
          outcome: "re-perceive",
          action: "read_screen",
          reason: "autopilot_skip_ask",
        });
      }
      return emit({
        outcome: "escalate",
        action: "ask",
        reason: "model_ask",
        question: questionOf(answers) ?? DEFAULT_ASK_QUESTION,
      });
    }
    if (SIGNAL_FREE_ACTIONS.has(action.choice)) {
      return emit({
        outcome: "act",
        action: action.choice,
        reason: "model_action",
      });
    }
    if (!ACTING_ACTIONS.has(action.choice)) {
      return emit({
        outcome: "escalate",
        action: "ask",
        reason: "unknown_action_choice",
        question:
          "The decision named an action I do not execute. How should I proceed?",
      });
    }
    if (isAutopilot && !gameAllowedSet.has(action.choice)) {
      return emit({
        outcome: "re-perceive",
        action: "read_screen",
        reason: "action_outside_game_profile",
      });
    }

    // open_app names an application from the goal, never a candidate element
    // id: a missing derivation asks the owner instead of sending an id to the
    // sender, and an element target the model may have picked is dropped.
    const appName = action.choice === "open_app" ? deriveAppName(goal) : null;
    if (action.choice === "open_app" && !appName) {
      return emit({
        outcome: "escalate",
        action: "ask",
        reason: "open_app_name_missing",
        question:
          "Which application should I open? The goal does not name one.",
      });
    }
    const targetChoice =
      action.choice === "open_app" || target.choice === "none"
        ? null
        : target.choice;
    const targetElement = targetChoice
      ? elements.find((e) => e.id === targetChoice)
      : null;
    const proposal = { action: action.choice };
    const isConfident =
      action.prob != null && action.prob >= thresholds.minActionProb;
    const missingEscalate = (reason, question) =>
      isAutopilot
        ? emit({
            outcome: "re-perceive",
            action: "read_screen",
            reason: `autopilot_${reason}_reperceive`,
          })
        : !isConfident
          ? emit({
              outcome: "escalate",
              action: "ask",
              reason: "low_action_confidence",
              question:
                "I am not confident which action comes next. What should I do?",
            })
          : emit({ outcome: "escalate", action: "ask", reason, question });
    let typedValue = null;
    let keyChord = null;
    let holdMsValue = null;
    let point = null;
    let scrollPulse = null;
    let windowTitle = null;
    const requiresTarget =
      action.choice === "click_element" || action.choice === "type_text";
    if (requiresTarget && (!targetChoice || !targetElement)) {
      if (isAutopilot) {
        return emit({
          outcome: "re-perceive",
          action: "read_screen",
          reason: "autopilot_no_resolvable_target_reperceive",
        });
      }
      return emit({
        outcome: "escalate",
        action: "ask",
        reason: "no_resolvable_target",
        question: `No element on this screen resolves ${action.choice}. Which control should I use?`,
      });
    }
    if (action.choice === "click_point") {
      const xAnswer = choiceOf(answers.point_x);
      const yAnswer = choiceOf(answers.point_y);
      const col = xAnswer.choice != null ? Number(xAnswer.choice) : Number.NaN;
      const row = yAnswer.choice != null ? Number(yAnswer.choice) : Number.NaN;
      point = pointCellToPixels(col, row, screenSize.width, screenSize.height);
      if (
        point &&
        state?.captureScope === "window" &&
        state.windowBounds &&
        Number.isFinite(Number(state.windowBounds.x)) &&
        Number.isFinite(Number(state.windowBounds.y))
      ) {
        point = {
          x: Math.round(Number(state.windowBounds.x)) + point.x,
          y: Math.round(Number(state.windowBounds.y)) + point.y,
        };
      }
      if (!point) {
        return missingEscalate(
          "point_missing",
          "The decision chose click_point but gave no valid screen column and row. Where should I click?",
        );
      }
    }
    if (action.choice === "key") {
      keyChord = composeChord(answers);
      if (keyChord == null) {
        return missingEscalate(
          "key_missing",
          "The decision chose a key action but gave no valid key or modifier. Which key should I press?",
        );
      }
      if (
        isAutopilot &&
        keyChord
          .split("+")
          .map((part) => part.trim().toLowerCase())
          .includes("cmd")
      ) {
        return emit({
          outcome: "re-perceive",
          action: "read_screen",
          reason: "cmd_chord_blocked_in_game",
        });
      }
      if (isAutopilot) {
        holdMsValue = resolveHoldMs(answers.hold_ms);
        const tokens = keyChord
          .split("+")
          .map((part) => part.trim().toLowerCase());
        if (DIRECTIONAL_KEYS.has(tokens[tokens.length - 1])) {
          holdMsValue = Math.max(GAME_DIRECTIONAL_MIN_HOLD_MS, holdMsValue);
        }
      }
    }
    if (action.choice === "type_text") {
      const answerTextValue = textOf(answers);
      if (answerTextValue != null && answerTextValue.trim() !== "") {
        typedValue = answerTextValue;
      } else if (
        typeof frameTypedText === "string" &&
        frameTypedText.trim() !== ""
      ) {
        typedValue = frameTypedText;
      } else if (typeof fixedTypedText === "string") {
        typedValue = fixedTypedText;
      } else {
        typedValue = extractTypedText(guidance) ?? extractTypedText(goal);
      }
      if (typedValue == null || typedValue.trim() === "") {
        return missingEscalate(
          "text_missing",
          "The decision chose type_text but no text could be resolved. What should I type?",
        );
      }
    }
    if (action.choice === "scroll") {
      scrollPulse = resolveScrollPulse(answerText(answers.scroll));
      if (!scrollPulse) {
        return missingEscalate(
          "scroll_missing",
          "The decision chose scroll but gave no scroll direction. Which way should I scroll?",
        );
      }
    }
    if (action.choice === "focus_window") {
      const windowAnswer = answerText(answers.window);
      const chosenWindow =
        windowAnswer && windowAnswer.trim().toLowerCase() !== "none"
          ? windowAnswer.trim()
          : null;
      windowTitle =
        chosenWindow ?? deriveFocusTitle(goal) ?? deriveAppName(goal) ?? null;
      if (!windowTitle) {
        return missingEscalate(
          "window_missing",
          "The decision chose focus_window but named no window. Which window should I bring to the front?",
        );
      }
    }
    // A confirmed proposal has to carry everything the confirmed action needs:
    // the typed text, chord, point, scroll pulse and window title are part of
    // the intent, not decoration.
    if (action.choice === "open_app") {
      proposal.name = appName;
    } else {
      if (targetChoice) proposal.target = targetChoice;
      if (action.choice === "click_point" && point) {
        proposal.x = point.x;
        proposal.y = point.y;
      }
      if (action.choice === "type_text" && typedValue != null) {
        proposal.text = typedValue;
      }
      if (action.choice === "key" && keyChord != null) {
        proposal.key = keyChord;
        if (Number.isFinite(holdMsValue)) proposal.holdMs = holdMsValue;
      }
      if (action.choice === "scroll" && scrollPulse) {
        proposal.dx = scrollPulse.dx;
        proposal.dy = scrollPulse.dy;
      }
      if (action.choice === "focus_window" && windowTitle != null) {
        proposal.title = windowTitle;
      }
    }
    const proposalText = describeProposal(proposal, state);

    // 3. Safety floor before any action exists. It does not trust the model's
    //    next_action_safe answer: a dangerous target or forbidden label/text
    //    always asks the owner first.
    if (targetElement?.dangerous === true) {
      if (isAutopilot) {
        return emit({
          outcome: "re-perceive",
          action: "read_screen",
          reason: "autopilot_safety_floor_skip",
        });
      }
      return emit({
        outcome: "confirm",
        action: "ask",
        reason: "safety_floor_dangerous_target",
        proposed: proposal,
        question: `This looks destructive (${proposalText}). Confirm if you want me to do it.`,
      });
    }
    if (
      targetElement &&
      safety.forbiddenLabelPattern.test(String(targetElement.label ?? ""))
    ) {
      if (isAutopilot) {
        return emit({
          outcome: "re-perceive",
          action: "read_screen",
          reason: "autopilot_safety_floor_skip",
        });
      }
      return emit({
        outcome: "confirm",
        action: "ask",
        reason: "safety_floor_forbidden_label",
        proposed: proposal,
        question: `This step (${proposalText}) can send, delete or change permissions. Confirm before I do it.`,
      });
    }
    const proposedText =
      action.choice === "type_text" && typedValue != null ? typedValue : null;
    if (
      action.choice === "type_text" &&
      proposedText != null &&
      safety.forbiddenTextPattern.test(proposedText)
    ) {
      if (isAutopilot) {
        return emit({
          outcome: "re-perceive",
          action: "read_screen",
          reason: "autopilot_safety_floor_skip",
        });
      }
      return emit({
        outcome: "confirm",
        action: "ask",
        reason: "safety_floor_forbidden_text",
        proposed: proposal,
        question:
          "That text looks like a destructive or privileged command. Confirm before I type it.",
      });
    }

    // 4. Safety gate: low next_action_safe confirms, mid-range escalates, a
    //    missing safety answer never auto-acts. Autopilot game profiles skip
    //    the per-step safety noul because game-safe chords are bounded by
    //    allowedActions, cmd blocking and targetPid input scoping.
    if (isAutopilot) {
      if (action.prob == null || action.prob < thresholds.minActionProb) {
        return emit({
          outcome: "re-perceive",
          action: "read_screen",
          reason: "autopilot_low_action_prob_reperceive",
        });
      }
    }
    if (!isAutopilot && nextActionSafe == null) {
      return emit({
        outcome: "confirm",
        action: "ask",
        reason: "safety_signal_missing",
        proposed: proposal,
        question: `I have no safety reading for this step (${proposalText}). Confirm before I do it.`,
      });
    }
    const safeClass = classify(nextActionSafe, {
      askAt: thresholds.escalateSafeBelow,
      deferBelow: thresholds.confirmBelow,
      low: "escalate",
    });
    if (!isAutopilot && safeClass === "no") {
      return emit({
        outcome: "confirm",
        action: "ask",
        reason: "unsafe_requires_confirmation",
        proposed: proposal,
        question: `The next step (${proposalText}) may be irreversible. Confirm if you want me to do it.`,
      });
    }
    if (!isAutopilot && safeClass === "escalate") {
      return emit({
        outcome: "escalate",
        action: "ask",
        reason: "safety_uncertain_escalate",
        proposed: proposal,
        question: `I am unsure this step is safe unattended (${proposalText}). Should I go ahead?`,
      });
    }

    // 5. Action confidence: a weak top choice asks instead of acting.
    if (
      !isAutopilot &&
      (action.prob == null || action.prob < thresholds.minActionProb)
    ) {
      return emit({
        outcome: "escalate",
        action: "ask",
        reason: "low_action_confidence",
        proposed: proposal,
        question: `I am not confident which action comes next (best guess: ${proposalText}). What should I do?`,
      });
    }

    // 6. Disagreement counter: three consecutive frames with pairwise
    //    different top actions ask the owner.
    if (
      !isAutopilot &&
      topActionHistory.length >= thresholds.disagreementLimit &&
      new Set(topActionHistory).size === thresholds.disagreementLimit
    ) {
      resetHistory();
      return emit({
        outcome: "escalate",
        action: "ask",
        reason: "action_disagreement",
        proposed: proposal,
        question:
          "My last three decisions disagreed on the next action. Which step should I take?",
      });
    }

    const finalDecision = {
      outcome: "act",
      action: action.choice,
      reason: "model_choice",
    };
    if (action.choice === "open_app") {
      finalDecision.name = appName;
    } else {
      if (targetChoice) finalDecision.target = targetChoice;
      if (action.choice === "type_text" && typedValue != null) {
        finalDecision.text = typedValue;
      }
      if (action.choice === "key" && keyChord != null) {
        finalDecision.key = keyChord;
        finalDecision.chord = keyChord;
        if (Number.isFinite(holdMsValue)) finalDecision.holdMs = holdMsValue;
      }
      if (action.choice === "click_point" && point) {
        finalDecision.x = point.x;
        finalDecision.y = point.y;
      }
      if (action.choice === "scroll" && scrollPulse) {
        finalDecision.dx = scrollPulse.dx;
        finalDecision.dy = scrollPulse.dy;
      }
      if (action.choice === "focus_window" && windowTitle != null) {
        finalDecision.title = windowTitle;
      }
    }
    if (isAutopilot) {
      const summary =
        finalDecision.action === "key"
          ? `key ${finalDecision.key}${Number.isFinite(finalDecision.holdMs) ? ` (${finalDecision.holdMs}ms)` : ""}`
          : describeProposal(finalDecision, state);
      recentGameActions.push(summary);
      while (recentGameActions.length > 6) recentGameActions.shift();
    }
    return emit(finalDecision);
  }

  function transportErrorDecision({ frameSeq, questions, raw }, err) {
    const attempts = sanitizedAttempts(err?.attempts);
    const rawError = { error: String(err?.message ?? err) };
    if (attempts) rawError.attempts = attempts;
    if (isAutopilot) {
      return makeDecision(
        {
          outcome: "re-perceive",
          action: "read_screen",
          reason: "autopilot_transport_error_reperceive",
        },
        {
          signals: {
            actionProb: null,
            targetProb: null,
            goalReached: null,
            nextActionSafe: null,
          },
          latencyMs: null,
          frameSeq,
          questions,
          raw: rawError,
        },
      );
    }
    return makeDecision(
      {
        outcome: "escalate",
        action: "ask",
        reason: "transport_error",
        question:
          "The decision call did not answer in time. Should I re-read the screen or stop?",
      },
      {
        signals: {
          actionProb: null,
          targetProb: null,
          goalReached: null,
          nextActionSafe: null,
        },
        latencyMs: null,
        frameSeq,
        questions,
        raw: rawError,
      },
    );
  }

  function controller(input = {}) {
    const goal = input.goal ?? "";
    const ownerNotes = normalizeOwnerNotes(
      input.ownerNotes ?? input.notes ?? null,
    );
    const state = input.state ?? {};
    const frameSeq =
      input.frameSeq != null
        ? input.frameSeq
        : input.frame?.seq != null
          ? input.frame.seq
          : null;
    if (frameSeq == null) {
      throw new Error("controller: frameSeq is required");
    }
    noteGoal(goal);
    const gatewayGoal = composeGoalWithGuidance(goal, ownerNotes);
    const image =
      input.image ?? input.frame?.image ?? input.frame?.screenshot ?? null;
    const gatewayState = buildGatewayState(
      gatewayGoal,
      state,
      image ? { imageAsset: ASSET_NAME } : {},
    );
    if (isAutopilot && recentGameActions.length > 0) {
      gatewayState.recent_actions = recentGameActions.slice(-6);
    }
    const questions = buildQuestions(gatewayState, {
      textQuestion: wantTextQuestion,
      gameMode: isAutopilot,
    });
    const screen = resolveScreenSize(state, input);
    const guidance =
      [
        typeof input.guidance === "string" ? input.guidance : null,
        ...ownerNotes,
      ]
        .filter((value) => typeof value === "string" && value.trim() !== "")
        .join("\n") || null;
    const frameTypedText =
      typeof input.typedText === "string" ? input.typedText : null;
    const request = {
      frameSeq,
      goal,
      state: gatewayState,
      questions,
      model,
      stateHash: stateHash(state),
      body: buildRequest({ state: gatewayState, questions, model }),
    };
    if (image) {
      request.image = image;
      request.assetName = ASSET_NAME;
    }

    let pending;
    try {
      pending = transport(request);
    } catch (err) {
      return transportErrorDecision({ frameSeq, questions, raw: null }, err);
    }
    if (pending && typeof pending.then === "function") {
      return pending
        .then((result) =>
          decide({
            goal,
            state,
            frameSeq,
            result,
            questions,
            raw: result,
            guidance,
            typedText: frameTypedText,
            screen,
          }),
        )
        .catch((err) =>
          transportErrorDecision({ frameSeq, questions, raw: null }, err),
        );
    }
    return decide({
      goal,
      state,
      frameSeq,
      result: pending,
      questions,
      raw: pending,
      guidance,
      typedText: frameTypedText,
      screen,
    });
  }

  controller.reset = () => {
    resetHistory();
    currentGoal = null;
  };
  controller.thresholds = thresholds;
  controller.safety = safety;
  return controller;
}
