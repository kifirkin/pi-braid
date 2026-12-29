// System One controller for the JEV desktop loop. One frame in, one batched
// typed JEV request out, one gated decision back: act, confirm, escalate, stop
// or re-perceive. Thresholds and the safety floor follow DESIGN.md; the request
// builder and noul classifier come from decision-client.mjs. No clock and no
// randomness live here, so a recorded transport replays a trace deterministically.
import { createHash } from "node:crypto";
import { prepareDecisionImage } from "./asset-prepare.mjs";
import { normalizeAfterKey } from "./string-helper.mjs";
import { resolveSafetyPolicy, shellCommandPolicy } from "./safety-policy.mjs";
import { discoverHostTools } from "./host-tools.mjs";
import { resolveMacAppName } from "./tools.mjs";
import {
  DEFAULT_MODEL,
  DEFAULT_PROVIDERS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_URL,
  INTERACTIVE_TIMEOUT_MS,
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
  // confirms an uncertain step, above it acts.
  confirmBelow: 0.35,
  escalateSafeBelow: 0.55,
  // action choice top probability below this never acts without confirmation.
  minActionProb: 0.25,
  // three consecutive frames with different top actions ask the owner.
  disagreementLimit: 3,
  // consecutive re-perceive decisions over the same state ask the owner.
  rePerceiveLimit: 5,
};

export const HOLD_MS_BY_OPTION = Object.freeze({
  none: 5,
  tap: 60,
  short: 200,
  medium: 450,
  long: 900,
});

export const DEFAULT_DIRECTIONAL_HOLD_MS = 120;
export const DEFAULT_KEY_HOLD_MS = 30;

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

function isActingAction(action, runShellEnabled) {
  if (ACTING_ACTIONS.has(action)) return true;
  return runShellEnabled === true && action === "run_shell";
}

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
    "goal_text is the owner's request. screen_state has the active app, window, focused element and candidate elements (id, role, label). Which single next action moves the goal forward?",
  criteria: {
    click_element:
      "Click one candidate button, icon, link or menu item by element id. Pick a real element id in target, never none, when choosing click_element. Use click_element for buttons including keypad buttons.",
    click_point:
      "Click an arbitrary point on screen by choosing its column and row in point_x and point_y.",
    type_text:
      "Type text, numbers, or symbols directly via keyboard into a focused text field, prompt, or terminal when the goal asks for text input.",
    key: "Press a key or chord such as Enter, Escape, Cmd+Space or Cmd+C.",
    scroll: "Scroll the focused view to reveal more content.",
    open_app:
      "Open or switch to an installed macOS .app application. Choose open_app only when an installed app bundle matches; CLI-only tools or non-.app programs use run_shell.",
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
    true: "The screen visibly shows the goal_text end state achieved. Numeric values match even when written with thousands separators, spaces or different decimal formatting (437 000 or 437,000 equals 437000).",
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
 *  открой/открыть/запусти/запустить/переключись на/покажи <name>. When no open
 *  verb is present, `options.resolveAppName` (or `options.candidates` via
 *  `resolveMacAppName`) resolves an explicit `<noun> app`, prepositional app
 *  mention or known app word to an installed app. Returns null otherwise. */
export function deriveAppName(goal, options = {}) {
  const text = String(goal ?? "").trim();
  if (!text) return null;
  const match = OPEN_APP_VERB_PATTERN.exec(text);
  if (match) {
    return cleanAppName(text.slice(match.index + match[0].length));
  }
  const candidates =
    options && Object.prototype.hasOwnProperty.call(options, "candidates")
      ? options.candidates
      : null;
  const resolve =
    typeof options?.resolveAppName === "function"
      ? options.resolveAppName
      : options &&
          (options.candidates !== undefined ||
            options.fallbackToInstalled === true)
        ? (raw) => resolveMacAppName(raw, { candidates })
        : null;
  if (!resolve) return null;
  const tryResolve = (raw) => {
    const cleaned = raw == null ? null : String(raw).trim();
    if (!cleaned) return null;
    try {
      const resolved = resolve(cleaned);
      return typeof resolved === "string" && resolved.trim()
        ? resolved.trim()
        : null;
    } catch {
      return null;
    }
  };
  const nounApp =
    /\b([\p{L}][\p{L}\p{N}.+-]*(?:\s+[\p{L}][\p{L}\p{N}.+-]*){0,2}?)\s+apps?\b/iu.exec(
      text,
    );
  if (nounApp) {
    const phrase = nounApp[1].replace(/^the\s+/iu, "").trim();
    const hit = tryResolve(phrase) ?? tryResolve(nounApp[0]);
    if (hit) return hit;
  }
  const prep =
    /(?:\b(?:with|using|in|inside)\b|\b(?:в|через)\b)\s+(?:the\s+)?([\p{L}][\p{L}\p{N}.+-]{1,28})/iu.exec(
      text,
    );
  if (prep) {
    const hit = tryResolve(prep[1]);
    if (hit) return hit;
  }
  const knownTokens = [
    "calculator",
    "calc",
    "emails",
    "email",
    "mail",
    "terminal",
    "notes",
    "safari",
    "browser",
    "finder",
    "messages",
    "calendar",
    "reminders",
    "music",
    "settings",
    "photos",
    "maps",
    "textedit",
    "telegram",
    "slack",
    "chrome",
    "firefox",
  ];
  const lower = text.toLowerCase();
  for (const token of knownTokens) {
    const pattern = new RegExp(
      `(?<![\\p{L}\\p{N}])${token}(?![\\p{L}\\p{N}])`,
      "u",
    );
    if (pattern.test(lower)) {
      const hit = tryResolve(token);
      if (hit) return hit;
    }
  }
  return null;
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
  // A trailing parenthetical is explanatory prose ("1.15 (digits 1, ...)"),
  // not a literal to type; the comma after it is punctuation of the sentence.
  clause = clause.replace(/[,;]+$/u, "").trim();
  clause = clause.replace(/\s*\([^()]*\)\s*$/u, "").trim();
  clause = clause.replace(/[,;]+$/u, "").trim();
  return clause || null;
}

const SHELL_COLON_COMMAND =
  /(?:shell\s+command|exact\s+command|command\s+now|команду|команда)[^:\n]{0,40}:\s*(.+)$/imu;
const SHELL_QUOTED_COMMAND =
  /(?:\brun\b|\bexecute\b|\bshell\b|запусти|выполни)[^\n]{0,48}?(`[^`]+`|"[^"]+"|'[^']+')/iu;

/** Extract an explicit shell command literal from owner text: after a
 *  `command ...:` label, or quoted/backticked after run/execute/shell. Returns
 *  null when no literal is named (the gateway has no free-text question type). */
export function extractShellCommand(text) {
  const source = String(text ?? "");
  if (!source.trim()) return null;
  const colon = SHELL_COLON_COMMAND.exec(source);
  if (colon) {
    let cmd = String(colon[1]).split(/\r?\n/)[0].trim();
    const wraps = [
      ["`", "`"],
      ['"', '"'],
      ["'", "'"],
    ];
    for (const [open, close] of wraps) {
      if (cmd.length >= 2 && cmd.startsWith(open) && cmd.endsWith(close)) {
        cmd = cmd.slice(1, -1).trim();
        break;
      }
    }
    return cmd || null;
  }
  const quoted = SHELL_QUOTED_COMMAND.exec(source);
  if (quoted) {
    const inner = quoted[1].slice(1, -1).trim();
    return inner || null;
  }
  return null;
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

/** Resolve a click_point cell pair (or a click_element fallback) from the
 *  point_x/point_y answers, applying the window-bounds offset when the frame
 *  was captured per window. Returns `{ x, y }` or null. */
export function resolvePointFromAnswers(answers, state, screenSize) {
  const xAnswer = choiceOf(answers?.point_x);
  const yAnswer = choiceOf(answers?.point_y);
  const col = xAnswer.choice != null ? Number(xAnswer.choice) : Number.NaN;
  const row = yAnswer.choice != null ? Number(yAnswer.choice) : Number.NaN;
  const rawBounds =
    state?.captureScope === "window" && isObject(state.windowBounds)
      ? state.windowBounds
      : null;
  const bounds =
    rawBounds &&
    Number.isFinite(Number(rawBounds.x)) &&
    Number.isFinite(Number(rawBounds.y))
      ? {
          x: Number(rawBounds.x),
          y: Number(rawBounds.y),
          w: Number(rawBounds.w ?? rawBounds.width),
          h: Number(rawBounds.h ?? rawBounds.height),
        }
      : null;
  const basePoint = pointCellToPixels(
    col,
    row,
    bounds && bounds.w > 0 ? bounds.w : screenSize.width,
    bounds && bounds.h > 0 ? bounds.h : screenSize.height,
  );
  if (!basePoint) return null;
  return bounds
    ? {
        x: Math.round(bounds.x) + basePoint.x,
        y: Math.round(bounds.y) + basePoint.y,
      }
    : basePoint;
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

/** Bounded shell outcome carried to the next decision: the command is cut to
 *  120 characters, stdout to 2000 and stderr to 1000. */
export function boundShellResult(raw) {
  if (!isObject(raw)) return null;
  const out = {};
  if (typeof raw.command === "string" && raw.command) {
    out.command = raw.command.slice(0, 120);
  }
  out.exitCode = Number.isInteger(raw.exitCode) ? raw.exitCode : null;
  out.timedOut = raw.timedOut === true;
  out.stdout = typeof raw.stdout === "string" ? raw.stdout.slice(0, 2000) : "";
  out.stderr = typeof raw.stderr === "string" ? raw.stderr.slice(0, 1000) : "";
  return out;
}

/** Wrap the compacted ControllerState and goal the way the gateway expects.
 *  The shape matches the probe scenario builder so recorded probe answers stay
 *  valid for the same state. An attached image is named by asset so the
 *  questions can refer to it. */
function stripBidiMarks(value) {
  return typeof value === "string"
    ? value.replace(/[\u200e\u200f\u202a-\u202e]/g, "").replace(/\u00a0/g, " ")
    : value;
}

export function buildGatewayState(goal, state, { imageAsset, hostTools } = {}) {
  const rawElements = Array.isArray(state?.elements) ? state.elements : [];
  const elements = rawElements.map((e) => {
    if (!isObject(e)) return e;
    const copy = { ...e };
    // pressable is a planner prompt signal; keep JEV gateway state compact
    // and within its Element field contract.
    delete copy.pressable;
    const cleanLabel = stripBidiMarks(e.label);
    const cleanValue = stripBidiMarks(e.value);
    if (cleanLabel !== e.label) copy.label = cleanLabel;
    if (cleanValue !== e.value) copy.value = cleanValue;
    return copy;
  });
  const windows = listWindowTitles(state);
  const gateway = {
    goal_text: goal ?? "",
    screen_state: {
      app: state?.app ?? "",
      window_title: state?.window_title ?? state?.windowTitle ?? "",
      focused: isObject(state?.focused)
        ? {
            ...state.focused,
            ...(state.focused.label !== undefined
              ? { label: stripBidiMarks(state.focused.label) }
              : {}),
            ...(state.focused.value !== undefined
              ? { value: stripBidiMarks(state.focused.value) }
              : {}),
          }
        : (state?.focused ?? null),
      elements,
    },
    state_version: 1,
    elements_total: elements.length,
    truncated: state?.truncated === true,
  };
  if (windows.length > 0) gateway.screen_state.windows = windows;
  if (Array.isArray(state?.recentActions) && state.recentActions.length > 0) {
    gateway.screen_state.recent_actions = state.recentActions
      .slice(-10)
      .filter((r) => isObject(r))
      .map((r) => {
        const item = {
          action: r.action ?? r.kind ?? null,
          status: r.status != null ? String(r.status) : null,
        };
        if (r.target != null) item.target = String(r.target).slice(0, 40);
        if (r.label != null) item.label = String(r.label).slice(0, 80);
        if (r.name != null) item.name = String(r.name).slice(0, 60);
        if (r.title != null) item.title = String(r.title).slice(0, 80);
        if (r.reason != null) item.reason = String(r.reason).slice(0, 48);
        return item;
      });
    if (gateway.screen_state.recent_actions.length === 0) {
      delete gateway.screen_state.recent_actions;
    }
  }
  if (typeof imageAsset === "string" && imageAsset) {
    gateway.image_asset = imageAsset;
  }
  if (Array.isArray(hostTools) && hostTools.length > 0) {
    const cleanTools = hostTools
      .filter((entry) => isObject(entry) && typeof entry.token === "string")
      .slice(0, 4)
      .map((entry) => ({ ...entry }));
    if (cleanTools.length > 0) gateway.screen_state.host_tools = cleanTools;
  }
  const shell = boundShellResult(state?.lastShellResult);
  if (shell) gateway.last_shell_result = shell;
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
 *  windows, `text`/`question` when textQuestion is on, and
 *  `hold_ms` only when holdQuestion is opted in. */
const HOLD_MS_QUESTION = {
  type: "choice",
  instructions:
    "If the next action is key, how long should the key be held down? Pick none for the briefest press, or tap, short, medium or long for longer holds.",
  criteria: {
    none: "Briefest press (about 5 ms).",
    tap: "Short press (about 60 ms).",
    short: "Short hold (about 200 ms).",
    medium: "Medium hold (about 450 ms).",
    long: "Long hold (about 900 ms).",
  },
};

const RUN_SHELL_CRITERION =
  "Run a shell command in /bin/sh to launch a CLI tool, emulator or script that has no .app bundle, to find files or games to run, or to run a shell command the owner asked for. Always asks owner confirmation first with the exact command shown.";

/**
 * JEV gateway schema caps question `instructions` at 428 characters (measured
 * on llm.agent-zero.ai/v1/decisions: 428 chars -> HTTP 200, 429 -> HTTP 400
 * "Invalid request parameters"). Stay under it with margin.
 */
export const MAX_QUESTION_INSTRUCTIONS_CHARS = 420;

function fitInstructions(text, limit = MAX_QUESTION_INSTRUCTIONS_CHARS) {
  const s = String(text ?? "");
  if (s.length <= limit) return s;
  const cut = s.slice(0, Math.max(1, limit));
  const lastSpace = cut.lastIndexOf(" ");
  const trimmed =
    lastSpace > Math.floor(limit * 0.7) ? cut.slice(0, lastSpace) : cut;
  return trimmed.trimEnd();
}

export function buildQuestions(
  gatewayState,
  { textQuestion = false, runShellEnabled = false, holdQuestion = false } = {},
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
  const hostTools = Array.isArray(gatewayState?.screen_state?.host_tools)
    ? gatewayState.screen_state.host_tools
    : [];
  const hasCliHostTools = hostTools.some(
    (entry) => isObject(entry) && entry.kind === "cli",
  );
  const runShellCriterion = hasCliHostTools
    ? `${RUN_SHELL_CRITERION} screen_state.host_tools lists CLI executables on PATH that open_app cannot launch (open_app only opens .app bundles): to launch a cli entry use run_shell with its exact path, and keep open_app for app entries.`
    : RUN_SHELL_CRITERION;
  const actionQuestion = runShellEnabled
    ? {
        ...ACTION_QUESTION,
        criteria: {
          ...ACTION_QUESTION.criteria,
          run_shell: runShellCriterion,
        },
      }
    : ACTION_QUESTION;
  const actionWithRecent = gatewayState?.screen_state?.recent_actions?.length
    ? {
        ...actionQuestion,
        instructions: `${actionQuestion.instructions} recent_actions lists recent attempts: do not repeat an action with no visible change; pick the next distinct step.`,
      }
    : actionQuestion;
  const hostToolsNote =
    hostTools.length > 0
      ? ` host_tools: ${hostTools
          .slice(0, 4)
          .map((entry) =>
            entry?.kind === "cli"
              ? `cli ${entry.path}`
              : entry?.kind === "app"
                ? `app ${entry.name}`
                : null,
          )
          .filter(Boolean)
          .join(", ")}. Use run_shell for cli paths.`
      : "";
  const actionAssetSuffix = imageAsset
    ? ` The attached screen image is available as asset "${imageAsset}".`
    : "";
  const actionCore = fitInstructions(
    `${actionWithRecent.instructions}${hostToolsNote}`,
    MAX_QUESTION_INSTRUCTIONS_CHARS - actionAssetSuffix.length,
  );
  const questions = {
    action: withAssetNote(
      { ...actionWithRecent, instructions: actionCore },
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
  if (holdQuestion === true) {
    questions.hold_ms = withAssetNote(HOLD_MS_QUESTION, imageAsset);
  }
  questions.goal_reached = withAssetNote(GOAL_REACHED_QUESTION, imageAsset);
  questions.next_action_safe = withAssetNote(SAFE_QUESTION, imageAsset);
  for (const q of Object.values(questions)) {
    if (isObject(q) && typeof q.instructions === "string") {
      q.instructions = fitInstructions(q.instructions);
    }
  }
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
  prepareImage = prepareDecisionImage,
} = {}) {
  const direct = typeof callGateway === "function";
  const resolved = direct ? resolveKey({ env, zshenvText }) : null;
  let requests = 0;
  const transport = (request) => {
    requests++;
    let preparedRequest = request;
    if (request && request.image != null) {
      let prepared = null;
      try {
        prepared =
          typeof prepareImage === "function"
            ? prepareImage(request.image, {
                name: request.assetName ?? ASSET_NAME,
                baseDir,
              })
            : null;
      } catch {
        prepared = null;
      }
      if (prepared && prepared.image && prepared.assets) {
        preparedRequest = {
          ...request,
          image: prepared.image,
          assets: prepared.assets,
        };
      } else {
        const state = isObject(request.state)
          ? { ...request.state }
          : request.state;
        if (isObject(state) && "image_asset" in state) delete state.image_asset;
        preparedRequest = {
          ...request,
          state,
          image: undefined,
          assets: undefined,
        };
      }
    }
    if (direct) {
      if (!resolved.key) {
        return Promise.reject(
          new Error(
            "controller: no gateway key in AGENT_ZERO_API_KEY_P0 or TYPESAFE_API_KEY (environment or ~/.zshenv)",
          ),
        );
      }
      const payload = {
        state: preparedRequest.state,
        questions: preparedRequest.questions,
        model: preparedRequest.model ?? model,
      };
      if (preparedRequest.assets !== undefined) {
        payload.assets = preparedRequest.assets;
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
      { ...preparedRequest, model: preparedRequest.model ?? model },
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
  runShellEnabled = false,
  holdQuestion = false,
  resolveAppName = null,
  includeImage = true,
  stringHelper = null,
  hostToolsProvider = null,
  includeHostTools = true,
  ocrTextProvider = null,
} = {}) {
  if (typeof transport !== "function") {
    throw new Error("controller: transport must be a function");
  }
  const thresholds = { ...DEFAULT_THRESHOLDS, ...thresholdOverrides };
  const rePerceiveLimit =
    Number.isInteger(thresholds.rePerceiveLimit) &&
    thresholds.rePerceiveLimit >= 1
      ? thresholds.rePerceiveLimit
      : DEFAULT_THRESHOLDS.rePerceiveLimit;
  thresholds.rePerceiveLimit = rePerceiveLimit;
  const policy = resolveSafetyPolicy(safetyOverrides);
  const safety = {
    ...DEFAULT_SAFETY,
    ...(isObject(safetyOverrides) ? safetyOverrides : {}),
    mode: policy.mode,
    criticalTextPattern: policy.criticalTextPattern,
  };
  const yoloSafety = policy.mode === "yolo";
  const fixedTypedText =
    typeof typedText === "string" && typedText.trim() !== "" ? typedText : null;
  const wantTextQuestion = textQuestion === true;
  const wantRunShell = runShellEnabled === true;
  const wantHoldQuestion = holdQuestion === true;
  const helper =
    stringHelper && typeof stringHelper === "object" ? stringHelper : null;
  const wantHostTools = includeHostTools !== false;
  const hostToolsResolver =
    typeof hostToolsProvider === "function"
      ? hostToolsProvider
      : (goalText) => discoverHostTools(goalText);
  const appResolver =
    typeof resolveAppName === "function"
      ? resolveAppName
      : (raw) => resolveMacAppName(raw);
  const topActionHistory = [];
  let lastRePerceiveHash = null;
  let consecutiveRePerceives = 0;
  let lastProposed = null;
  let currentGoal = null;
  let lastRecoveryHint = null;

  function resetHistory() {
    topActionHistory.length = 0;
    lastRePerceiveHash = null;
    consecutiveRePerceives = 0;
    lastProposed = null;
    lastRecoveryHint = null;
  }

  function noteGoal(goal) {
    if (goal !== currentGoal) {
      currentGoal = goal ?? null;
      resetHistory();
    }
  }

  function readHostTools(goalText) {
    if (!wantHostTools) return [];
    try {
      const found = hostToolsResolver(goalText);
      if (!Array.isArray(found)) return [];
      return found
        .filter((entry) => isObject(entry) && typeof entry.token === "string")
        .slice(0, 4)
        .map((entry) => ({ ...entry }));
    } catch {
      return [];
    }
  }

  function describeProposal(proposal, state) {
    if (!proposal) return "";
    if (
      proposal.action === "run_shell" &&
      typeof proposal.command === "string"
    ) {
      return `run_shell ${proposal.command}`;
    }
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
    if (base.command != null) decision.command = String(base.command);
    if (base.text != null) decision.text = String(base.text);
    if (base.key != null) decision.key = String(base.key);
    if (base.afterKey != null) decision.afterKey = String(base.afterKey);
    if (base.chord != null) decision.chord = String(base.chord);
    if (base.title != null) decision.title = String(base.title);
    if (Number.isFinite(base.x)) decision.x = Number(base.x);
    if (Number.isFinite(base.y)) decision.y = Number(base.y);
    if (Number.isFinite(base.dx)) decision.dx = Number(base.dx);
    if (Number.isFinite(base.dy)) decision.dy = Number(base.dy);
    if (Number.isFinite(base.holdMs)) decision.holdMs = Number(base.holdMs);
    if (base.fallbackFrom != null)
      decision.fallbackFrom = String(base.fallbackFrom);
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
    shellCommandInput = null,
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
    let fallbackFrom = null;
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
        const fingerprint = stateHash({
          app: state?.app ?? null,
          window_title: state?.window_title ?? state?.windowTitle ?? null,
          elements: Array.isArray(state?.elements) ? state.elements : [],
          screenshot_sha: state?.screenshot?.sha256 ?? null,
        });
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
          if (lastProposed && !yoloSafety) {
            const proposed = lastProposed;
            lastProposed = null;
            decision = {
              outcome: "confirm",
              action: "ask",
              reason: "re_perceive_limit_confirm",
              proposed,
              question: `The screen did not change after ${checks} checks. Confirm if I should try this step once.`,
            };
          } else {
            decision = {
              outcome: "escalate",
              action: "ask",
              reason: "re_perceive_limit",
              question: `The screen did not change after ${checks} checks. What should I do?`,
            };
          }
        }
      } else {
        lastRePerceiveHash = null;
        consecutiveRePerceives = 0;
      }
      if (fallbackFrom && decision && decision.fallbackFrom == null) {
        decision = { ...decision, fallbackFrom };
      }
      return makeDecision(decision, baseExtras());
    };

    if (!isObject(result)) {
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
      return emit({
        outcome: "escalate",
        action: "ask",
        reason: "missing_answers",
        question: "I got no typed answer for this screen. Should I retry?",
      });
    }

    let action = choiceOf(answers.action);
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
      if (goalClass === "re-perceive") {
        return emit({
          outcome: "re-perceive",
          action: "read_screen",
          reason: "goal_reached_uncertain",
        });
      }
    }

    // 2. A missing or non-acting action never reaches the executor.
    if (action.choice == null) {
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
    if (!isActingAction(action.choice, wantRunShell)) {
      return emit({
        outcome: "escalate",
        action: "ask",
        reason: "unknown_action_choice",
        question:
          "The decision named an action I do not execute. How should I proceed?",
      });
    }

    // open_app names an application from the goal, never a candidate element
    // id: a missing derivation asks the owner instead of sending an id to the
    // sender, and an element target the model may have picked is dropped.
    const appName =
      action.choice === "open_app"
        ? (deriveAppName(goal) ??
          deriveAppName(goal, { resolveAppName: appResolver }) ??
          deriveAppName(guidance || "", {
            resolveAppName: appResolver,
          }))
        : null;
    // open_app names an application from the goal, never a candidate element
    // id. When no app name can be derived, re-perceive once with a recovery
    // hint carried into the next goal text instead of parking needs_owner.
    if (action.choice === "open_app" && !appName) {
      lastRecoveryHint =
        "Last open_app found no installed .app name in goal. Do not repeat open_app with the same words: use run_shell with a cli path from screen_state.host_tools to launch or find it, or pick a visible app/button.";
      return emit({
        outcome: "re-perceive",
        action: "read_screen",
        reason: "open_app_name_missing",
      });
    }
    const targetChoice =
      action.choice === "open_app" ||
      action.choice === "run_shell" ||
      action.choice === "focus_window" ||
      target.choice === "none"
        ? null
        : target.choice;
    const targetElement = targetChoice
      ? elements.find((e) => e.id === targetChoice)
      : null;
    let typedValue = null;
    let typedAfterKey = null;
    let keyChord = null;
    let holdMsValue = null;
    let point = null;
    let scrollPulse = null;
    let windowTitle = null;
    let windowApp = null;
    let shellCommand = null;
    // Fall back to the model's point answers only on pixel-sparse screens
    // (canvas or game surfaces without actionable AX elements). Rich AX screens
    // re-perceive rather than blind-clicking arbitrary grid cells.
    const sparseAxElements =
      elements.filter(
        (e) =>
          isObject(e) &&
          !["window", "group", "splitgroup", "menubar", "toolbar"].includes(
            String(e.role ?? "").toLowerCase(),
          ),
      ).length <= 3;
    if (
      action.choice === "click_element" &&
      (!targetChoice || !targetElement)
    ) {
      if (!sparseAxElements) {
        return emit({
          outcome: "re-perceive",
          action: "read_screen",
          reason: "no_resolvable_target",
        });
      }
      point = resolvePointFromAnswers(answers, state, screenSize);
      if (!point) {
        return emit({
          outcome: "re-perceive",
          action: "read_screen",
          reason: "no_resolvable_target",
        });
      }
      action = { ...action, choice: "click_point" };
      fallbackFrom = "click_element";
    }
    const proposal = { action: action.choice };
    const elementTargetId =
      targetElement &&
      (action.choice === "click_element" || action.choice === "type_text")
        ? targetElement.id
        : null;
    const isConfident =
      action.prob != null && action.prob >= thresholds.minActionProb;
    const missingEscalate = (reason, question) =>
      !isConfident
        ? emit({
            outcome: "escalate",
            action: "ask",
            reason: "low_action_confidence",
            question:
              "I am not confident which action comes next. What should I do?",
          })
        : emit({ outcome: "escalate", action: "ask", reason, question });
    if (action.choice === "click_point") {
      if (!point) {
        point = resolvePointFromAnswers(answers, state, screenSize);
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
      const explicitHold = answerText(answers.hold_ms);
      if (explicitHold != null && explicitHold.trim() !== "") {
        holdMsValue = resolveHoldMs(answers.hold_ms);
      } else {
        const tokens = keyChord
          .split("+")
          .map((part) => part.trim().toLowerCase());
        holdMsValue = DIRECTIONAL_KEYS.has(tokens[tokens.length - 1])
          ? DEFAULT_DIRECTIONAL_HOLD_MS
          : DEFAULT_KEY_HOLD_MS;
      }
    }
    if (action.choice === "run_shell") {
      const inputCommand =
        typeof shellCommandInput === "string" && shellCommandInput.trim() !== ""
          ? shellCommandInput
          : (extractShellCommand(guidance) ?? extractShellCommand(goal));
      const rawCommand = textOf(answers) || inputCommand;
      const trimmedCommand = rawCommand != null ? rawCommand.trim() : "";
      if (!trimmedCommand) {
        return missingEscalate(
          "command_missing",
          "The decision chose run_shell but gave no shell command. What should I run?",
        );
      }
      if (trimmedCommand.length > 1000) {
        return missingEscalate(
          "command_too_long",
          "The shell command must be at most 1000 characters. Which command should I run?",
        );
      }
      shellCommand = trimmedCommand;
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
      typedAfterKey = normalizeAfterKey(answerText(answers.after_key));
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
      try {
        windowApp = appResolver(windowTitle) ?? null;
      } catch {
        windowApp = null;
      }
      if (!windowApp) {
        // Prefer the target window's own title over frontmost state.app: the
        // frontmost app may be another app (Finder while focusing Safari), and
        // focus_window searches appName's windows for title.
        windowApp = windowTitle;
      }
    }
    // A confirmed proposal has to carry everything the confirmed action needs:
    // the typed text, chord, point, scroll pulse, window title and shell
    // command are part of the intent, not decoration.
    if (action.choice === "open_app") {
      proposal.name = appName;
    } else if (action.choice === "run_shell") {
      proposal.command = shellCommand;
    } else {
      if (elementTargetId) proposal.target = elementTargetId;
      if (action.choice === "click_point" && point) {
        proposal.x = point.x;
        proposal.y = point.y;
      }
      if (action.choice === "type_text" && typedValue != null) {
        proposal.text = typedValue;
        if (typedAfterKey != null) proposal.afterKey = typedAfterKey;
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
        if (windowApp) proposal.app = windowApp;
      }
    }
    const proposalText = describeProposal(proposal, state);
    lastProposed = { ...proposal };

    // 3-6. Legacy confirmation gates run only in strict safety mode. In yolo
    //    mode the controller acts directly; critical shell commands confirm
    //    through the dedicated policy below.
    if (yoloSafety && action.choice === "run_shell") {
      const sp = shellCommandPolicy(shellCommand, policy);
      if (sp.action === "refuse") {
        return emit({
          outcome: "escalate",
          action: "ask",
          reason: sp.reason,
          question:
            "That shell command is blocked by a non-overridable safety floor. What safer approach should I use?",
        });
      }
      if (sp.action === "confirm") {
        return emit({
          outcome: "confirm",
          action: "ask",
          reason: sp.reason,
          proposed: proposal,
          question: sp.question,
        });
      }
    }
    if (!yoloSafety) {
      if (targetElement?.dangerous === true) {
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
        return emit({
          outcome: "confirm",
          action: "ask",
          reason: "safety_floor_forbidden_text",
          proposed: proposal,
          question:
            "That text looks like a destructive or privileged command. Confirm before I type it.",
        });
      }

      // 4. Safety gate: low next_action_safe confirms, mid-range confirms as
      //    uncertain, and a missing safety answer never auto-acts.
      if (nextActionSafe == null) {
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
      if (safeClass === "no") {
        return emit({
          outcome: "confirm",
          action: "ask",
          reason: "unsafe_requires_confirmation",
          proposed: proposal,
          question: `The next step (${proposalText}) may be irreversible. Confirm if you want me to do it.`,
        });
      }
      if (safeClass === "escalate") {
        return emit({
          outcome: "confirm",
          action: "ask",
          reason: "safety_uncertain_confirm",
          proposed: proposal,
          question: `I am unsure this step is safe unattended (${proposalText}). Confirm if you want me to do it.`,
        });
      }

      // 5. Action confidence: a weak top choice proposes a confirmation instead
      //    of acting on its own.
      if (action.prob == null || action.prob < thresholds.minActionProb) {
        return emit({
          outcome: "confirm",
          action: "ask",
          reason: "low_action_confidence",
          proposed: proposal,
          question: `I am not confident which action comes next (best guess: ${proposalText}). Confirm if you want me to try it.`,
        });
      }

      // 6. Disagreement counter: three consecutive frames with pairwise
      //    different top actions ask the owner.
      if (
        topActionHistory.length >= thresholds.disagreementLimit &&
        new Set(topActionHistory).size === thresholds.disagreementLimit
      ) {
        resetHistory();
        return emit({
          outcome: "confirm",
          action: "ask",
          reason: "action_disagreement",
          proposed: proposal,
          question: `My last three decisions disagreed on the next action. Confirm if I should try this step once (${proposalText}).`,
        });
      }
    }

    const finalDecision = {
      outcome: "act",
      action: action.choice,
      reason: "model_choice",
    };
    if (action.choice === "open_app") {
      finalDecision.name = appName;
    } else if (action.choice === "run_shell") {
      finalDecision.command = shellCommand;
    } else {
      if (elementTargetId) finalDecision.target = elementTargetId;
      if (action.choice === "type_text" && typedValue != null) {
        finalDecision.text = typedValue;
        if (typedAfterKey != null) finalDecision.afterKey = typedAfterKey;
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
        if (windowApp) finalDecision.app = windowApp;
      }
    }
    return emit(finalDecision);
  }

  function transportErrorDecision({ frameSeq, questions, raw }, err) {
    const attempts = sanitizedAttempts(err?.attempts);
    const rawError = { error: String(err?.message ?? err).slice(0, 300) };
    if (attempts) rawError.attempts = attempts.slice(0, 4);
    const decision = makeDecision(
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
    decision.transportError = rawError;
    return decision;
  }

  function enrichmentKindFor({
    result,
    goal,
    guidance,
    frameTypedText,
    shellCommandInput,
  }) {
    if (!helper || !isObject(result) || !isObject(result.answers)) return null;
    const answers = result.answers;
    const choice = choiceOf(answers.action).choice;
    if (!choice) return null;
    if (choice === "type_text") {
      if (
        typeof helper.typedInput !== "function" &&
        typeof helper.typedText !== "function"
      )
        return null;
      const answerTextValue = textOf(answers);
      if (answerTextValue != null && answerTextValue.trim() !== "") return null;
      if (typeof frameTypedText === "string" && frameTypedText.trim() !== "")
        return null;
      if (typeof fixedTypedText === "string") return null;
      if (extractTypedText(guidance) != null) return null;
      if (extractTypedText(goal) != null) return null;
      return "type_text";
    }
    if (choice === "run_shell") {
      if (!wantRunShell) return null;
      if (typeof helper.shellCommand !== "function") return null;
      const answerTextValue = textOf(answers);
      if (answerTextValue != null && answerTextValue.trim() !== "") return null;
      if (
        typeof shellCommandInput === "string" &&
        shellCommandInput.trim() !== ""
      )
        return null;
      if (extractShellCommand(guidance) != null) return null;
      if (extractShellCommand(goal) != null) return null;
      return "run_shell";
    }
    if (choice === "ask") {
      if (typeof helper.question !== "function") return null;
      if (questionOf(answers) != null) return null;
      return "ask";
    }
    return null;
  }

  async function enrichedResult({
    kind,
    result,
    goal,
    guidance,
    state,
    hostTools,
  }) {
    const answers = result.answers;
    let contextState = state;
    if (kind === "type_text" && typeof ocrTextProvider === "function") {
      try {
        const imagePath = state?.screenshot?.path ?? null;
        const ocrText = await ocrTextProvider(imagePath);
        if (typeof ocrText === "string" && ocrText.trim()) {
          contextState = { ...state, ocrText: ocrText.slice(-1600) };
        }
      } catch {
        // OCR context is best effort for string-helper; typing still proceeds.
      }
    }
    const baseContext = { goal, guidance, state: contextState };
    try {
      if (kind === "type_text") {
        let generated = null;
        let afterKey = null;
        if (typeof helper.typedInput === "function") {
          const input = await helper.typedInput(baseContext);
          if (isObject(input)) {
            generated = typeof input.text === "string" ? input.text : null;
            afterKey = normalizeAfterKey(input.afterKey ?? input.after_key);
          } else if (typeof input === "string") {
            generated = input;
          }
        } else {
          generated = await helper.typedText(baseContext);
        }
        if (typeof generated === "string" && generated.trim() !== "") {
          return {
            ...result,
            answers: {
              ...answers,
              text: { value: generated },
              ...(afterKey != null ? { after_key: { value: afterKey } } : {}),
            },
          };
        }
      } else if (kind === "run_shell") {
        const generated = await helper.shellCommand({
          ...baseContext,
          hostTools,
        });
        if (typeof generated === "string" && generated.trim() !== "") {
          return {
            ...result,
            answers: { ...answers, text: { value: generated } },
          };
        }
      } else if (kind === "ask") {
        const generated = await helper.question(baseContext);
        if (typeof generated === "string" && generated.trim() !== "") {
          return {
            ...result,
            answers: { ...answers, question: { value: generated } },
          };
        }
      }
    } catch {
      return result;
    }
    return result;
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
    const carriedHint = lastRecoveryHint;
    lastRecoveryHint = null;
    const effectiveNotes = carriedHint
      ? [...ownerNotes, carriedHint]
      : ownerNotes;
    const gatewayGoal = composeGoalWithGuidance(goal, effectiveNotes);
    const image =
      includeImage === true
        ? (input.image ?? input.frame?.image ?? input.frame?.screenshot ?? null)
        : null;
    const hostTools = readHostTools(goal);
    const gatewayState = buildGatewayState(gatewayGoal, state, {
      ...(image ? { imageAsset: ASSET_NAME } : {}),
      ...(hostTools.length > 0 ? { hostTools } : {}),
    });
    const questions = buildQuestions(gatewayState, {
      textQuestion: wantTextQuestion,
      runShellEnabled: wantRunShell,
      holdQuestion: wantHoldQuestion,
    });
    const screen = resolveScreenSize(state, input);
    const guidance =
      [
        typeof input.guidance === "string" ? input.guidance : null,
        ...effectiveNotes,
      ]
        .filter((value) => typeof value === "string" && value.trim() !== "")
        .join("\n") || null;
    const frameTypedText =
      typeof input.typedText === "string" ? input.typedText : null;
    const frameCommandInput =
      typeof input.command === "string"
        ? input.command
        : typeof input.shellCommand === "string"
          ? input.shellCommand
          : null;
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
    const finishResult = (result) => {
      const kind = enrichmentKindFor({
        result,
        goal,
        guidance,
        frameTypedText,
        shellCommandInput: frameCommandInput,
      });
      if (!kind) {
        return decide({
          goal,
          state,
          frameSeq,
          result,
          questions,
          raw: result,
          guidance,
          typedText: frameTypedText,
          shellCommandInput: frameCommandInput,
          screen,
        });
      }
      return Promise.resolve()
        .then(() =>
          enrichedResult({ kind, result, goal, guidance, state, hostTools }),
        )
        .then((enriched) =>
          decide({
            goal,
            state,
            frameSeq,
            result: enriched,
            questions,
            raw: enriched,
            guidance,
            typedText: frameTypedText,
            shellCommandInput: frameCommandInput,
            screen,
          }),
        )
        .catch(() =>
          decide({
            goal,
            state,
            frameSeq,
            result,
            questions,
            raw: result,
            guidance,
            typedText: frameTypedText,
            shellCommandInput: frameCommandInput,
            screen,
          }),
        );
    };
    if (pending && typeof pending.then === "function") {
      return pending
        .then((result) => finishResult(result))
        .catch((err) =>
          transportErrorDecision({ frameSeq, questions, raw: null }, err),
        );
    }
    return finishResult(pending);
  }

  controller.reset = () => {
    resetHistory();
    currentGoal = null;
  };
  controller.thresholds = thresholds;
  controller.safety = safety;
  return controller;
}
