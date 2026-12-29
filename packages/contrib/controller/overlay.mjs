// Presentation overlay for the desktop controller: a native macOS helper
// renders a Skydive-style floating HUD (action card, click ripples, cursor
// trails, keystroke keycaps) from controller telemetry over newline-delimited
// JSON stdin. The helper is borderless, click-through and non-activating, and
// never receives a token or opens a socket. Events are display-only: the
// control loop writes them synchronously and never awaits an animation.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

export const OVERLAY_SOURCE_PATH = fileURLToPath(
  new URL("./overlay.swift", import.meta.url),
);

export const OVERLAY_POSITIONS = Object.freeze([
  "top-center",
  "top-right",
  "top-left",
  "bottom-center",
  "bottom-right",
  "bottom-left",
]);

export const KEY_HUD_POSITIONS = Object.freeze([...OVERLAY_POSITIONS]);

export const DEFAULT_OVERLAY_OPTIONS = Object.freeze({
  enabled: false,
  position: "top-center",
  cursorTrails: true,
  clickRipples: true,
  keystrokeHud: true,
  keyHudPosition: "bottom-center",
  showGoal: true,
  showModelTag: true,
  durationMs: 1800,
  trailDurationMs: 900,
  privacyMask: true,
});

const READY_TIMEOUT_MS = 2500;
const CLOSE_GRACE_MS = 900;
const MOVE_COALESCE_MS = 33;
const REDACTED_MARKER = /^\[(redacted|text:\d+)\]$/;
const PASSWORD_LABEL_PATTERN =
  /password|пароль|pin\b|secret|passcode|passphrase/i;
const MODIFIER_GLYPHS = new Map([
  ["cmd", "⌘"],
  ["command", "⌘"],
  ["meta", "⌘"],
  ["super", "⌘"],
  ["⌘", "⌘"],
  ["shift", "⇧"],
  ["⇧", "⇧"],
  ["alt", "⌥"],
  ["opt", "⌥"],
  ["option", "⌥"],
  ["⌥", "⌥"],
  ["ctrl", "⌃"],
  ["control", "⌃"],
  ["⌃", "⌃"],
]);
const MODIFIER_ORDER = ["⌃", "⌥", "⇧", "⌘"];
const KEY_LABELS = new Map([
  ["enter", "Enter"],
  ["return", "Enter"],
  ["space", "Space"],
  ["esc", "Esc"],
  ["escape", "Esc"],
  ["tab", "Tab"],
  ["backspace", "Delete"],
  ["delete", "Delete"],
  ["forwarddelete", "Del"],
  ["up", "↑"],
  ["down", "↓"],
  ["left", "←"],
  ["right", "→"],
  ["pageup", "PgUp"],
  ["pagedown", "PgDn"],
  ["home", "Home"],
  ["end", "End"],
  ["plus", "+"],
]);

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finiteOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function normalizeOverlayOptions(options = {}) {
  const merged = { ...DEFAULT_OVERLAY_OPTIONS };
  if (!isObject(options)) return merged;
  for (const key of Object.keys(DEFAULT_OVERLAY_OPTIONS)) {
    if (options[key] !== undefined) merged[key] = options[key];
  }
  merged.enabled = merged.enabled === true;
  if (!OVERLAY_POSITIONS.includes(merged.position)) {
    merged.position = DEFAULT_OVERLAY_OPTIONS.position;
  }
  if (!KEY_HUD_POSITIONS.includes(merged.keyHudPosition)) {
    merged.keyHudPosition = DEFAULT_OVERLAY_OPTIONS.keyHudPosition;
  }
  for (const key of [
    "cursorTrails",
    "clickRipples",
    "keystrokeHud",
    "showGoal",
    "showModelTag",
    "privacyMask",
  ]) {
    merged[key] = merged[key] === true;
  }
  merged.durationMs =
    Number.isFinite(merged.durationMs) && merged.durationMs >= 400
      ? Math.min(10000, Math.floor(merged.durationMs))
      : DEFAULT_OVERLAY_OPTIONS.durationMs;
  merged.trailDurationMs =
    Number.isFinite(merged.trailDurationMs) && merged.trailDurationMs >= 200
      ? Math.min(5000, Math.floor(merged.trailDurationMs))
      : DEFAULT_OVERLAY_OPTIONS.trailDurationMs;
  return merged;
}

export function truncateText(text, max = 60) {
  const clean = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (max <= 0) return "";
  if (clean.length <= max) return clean;
  if (max === 1) return "…";
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

/** Sanitize typed text for the flowing text preview: control characters and
 *  newlines collapse to a space and the preview is bounded. */
export function sanitizeTextPreview(text, max = 24) {
  const clean = String(text ?? "")
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return truncateText(clean, max);
}

/** Password-like labels and secure text fields always mask the preview. */
export function isPasswordLabel(label) {
  return PASSWORD_LABEL_PATTERN.test(String(label ?? ""));
}

export function isSecureElement(element) {
  if (!isObject(element)) return false;
  const role = String(element.role ?? "");
  const subrole = String(element.subrole ?? "");
  if (/secure/i.test(role) || /secure/i.test(subrole)) return true;
  if (element.secure === true || element.secureTextEntry === true) return true;
  return false;
}

export function shouldMaskTypedText({
  privacyMask = true,
  label = null,
  element = null,
  secure = false,
} = {}) {
  if (!privacyMask) return false;
  if (secure === true) return true;
  if (isSecureElement(element)) return true;
  return isPasswordLabel(label ?? element?.label ?? null);
}

/**
 * Format one chord string ("cmd+shift+z", "ctrl+c", "Enter") into an Apple
 * ordered keycap list: modifiers in ⌃⌥⇧⌘ order followed by the main key.
 */
export function formatKeyChord(chord) {
  if (typeof chord !== "string" || chord.trim() === "") return [];
  const raw = chord.trim();
  let parts;
  if (raw.toLowerCase() === "+" || raw.toLowerCase() === "plus") {
    parts = ["plus"];
  } else if (raw.endsWith("++")) {
    parts = [...raw.slice(0, -2).split("+"), "plus"];
  } else {
    parts = raw.split("+");
  }
  const modifiers = [];
  let main = null;
  for (const partRaw of parts) {
    const part = String(partRaw ?? "").trim();
    if (!part) continue;
    const glyph = MODIFIER_GLYPHS.get(part.toLowerCase());
    if (glyph) {
      if (!modifiers.includes(glyph)) modifiers.push(glyph);
      continue;
    }
    main = part;
  }
  modifiers.sort(
    (a, b) => MODIFIER_ORDER.indexOf(a) - MODIFIER_ORDER.indexOf(b),
  );
  const keys = [...modifiers];
  if (main !== null) {
    const lower = main.toLowerCase();
    const mapped = KEY_LABELS.get(lower);
    if (mapped) keys.push(mapped);
    else if (/^f([1-9]|1[0-2])$/.test(lower)) keys.push(lower.toUpperCase());
    else if (main.length === 1) keys.push(main.toUpperCase());
    else keys.push(main);
  }
  return keys;
}

/** Convert a screen point from top-left-origin coordinates (AX, CGEvent and
 *  controller perception space) into Cocoa bottom-left global coordinates. */
export function cocoaPointFromTopLeft(point, primaryHeight) {
  return { x: Number(point.x), y: Number(primaryHeight) - Number(point.y) };
}

/** Convert a top-left screen point into a flipped-view local point inside a
 *  window whose frame is the given Cocoa screen frame. */
export function localFlippedPointFromTopLeft(
  point,
  primaryHeight,
  screenFrame,
) {
  const cocoa = cocoaPointFromTopLeft(point, primaryHeight);
  return {
    x: cocoa.x - screenFrame.x,
    y: screenFrame.y + screenFrame.h - cocoa.y,
  };
}

/** Route a top-left screen point to the screen containing it (or the nearest
 *  screen when slightly out of bounds), returning the index and local point. */
export function routeTopLeftPoint(point, primaryHeight, screenFrames = []) {
  if (!Array.isArray(screenFrames) || screenFrames.length === 0) return null;
  const cocoa = cocoaPointFromTopLeft(point, primaryHeight);
  const contains = (frame) =>
    cocoa.x >= frame.x &&
    cocoa.x <= frame.x + frame.w &&
    cocoa.y >= frame.y &&
    cocoa.y <= frame.y + frame.h;
  let index = screenFrames.findIndex(contains);
  if (index === -1) {
    let bestDistance = Infinity;
    for (let i = 0; i < screenFrames.length; i += 1) {
      const frame = screenFrames[i];
      const dx = Math.max(frame.x - cocoa.x, 0, cocoa.x - (frame.x + frame.w));
      const dy = Math.max(frame.y - cocoa.y, 0, cocoa.y - (frame.y + frame.h));
      const distance = dx * dx + dy * dy;
      if (distance < bestDistance) {
        bestDistance = distance;
        index = i;
      }
    }
  }
  const frame = screenFrames[index];
  return {
    index,
    local: {
      x: cocoa.x - frame.x,
      y: frame.y + frame.h - cocoa.y,
    },
  };
}

function bboxCenter(bbox) {
  const vals = Array.isArray(bbox)
    ? bbox
    : isObject(bbox)
      ? [bbox.x, bbox.y, bbox.w, bbox.h]
      : null;
  if (!vals) return null;
  const [x, y, w, h] = vals.map(Number);
  if (![x, y, w, h].every(Number.isFinite)) return null;
  return { x: x + w / 2, y: y + h / 2 };
}

function appPrefix(event) {
  const app = typeof event.app === "string" ? event.app.trim() : "";
  return app ? `${app} ` : "";
}

/** Human action sentence for the card, e.g. `Click Calculator "Multiply"`. */
export function formatActionSentence(event = {}) {
  const kind = String(event.kind ?? event.action ?? "").trim();
  const app = appPrefix(event);
  const label = event.label != null ? String(event.label) : "";
  switch (kind) {
    case "click_element": {
      if (label) return `Click ${app}"${truncateText(label, 36)}"`;
      if (event.target != null) return `Click ${app}element ${event.target}`;
      return "Click element";
    }
    case "click_point": {
      const x = finiteOrNull(event.x);
      const y = finiteOrNull(event.y);
      const at =
        x !== null && y !== null ? ` ${Math.round(x)}, ${Math.round(y)}` : "";
      return `Click${at ? ` at${at}` : ""}`;
    }
    case "type_text": {
      if (event.masked === true) return "Type •••";
      const preview = sanitizeTextPreview(event.text, 36);
      return preview ? `Type "${preview.replace(/"/g, "'")}"` : "Type text";
    }
    case "key": {
      const keys = Array.isArray(event.keycaps)
        ? event.keycaps
        : formatKeyChord(event.chord ?? event.key);
      return keys.length > 0 ? `Press ${keys.join("")}` : "Press key";
    }
    case "scroll": {
      const dy = finiteOrNull(event.dy) ?? 0;
      const dx = finiteOrNull(event.dx) ?? 0;
      if (dy < 0) return "Scroll down";
      if (dy > 0) return "Scroll up";
      if (dx < 0) return "Scroll left";
      if (dx > 0) return "Scroll right";
      return "Scroll";
    }
    case "open_app":
      return `Open ${truncateText(event.name ?? "app", 28)}`;
    case "focus_window":
      return `Focus "${truncateText(event.title ?? "window", 32)}"`;
    case "launch_binary":
      return `Launch ${truncateText(event.binary ?? "program", 28)}`;
    case "run_shell": {
      const command = truncateText(event.command ?? "", 32);
      return command ? `Run shell: ${command}` : "Run shell command";
    }
    case "drag":
      return `Drag to ${Math.round(finiteOrNull(event.x) ?? 0)}, ${Math.round(finiteOrNull(event.y) ?? 0)}`;
    case "sequence":
      return `Run ${Number.isFinite(Number(event.stepsCount)) ? Math.max(1, Math.floor(Number(event.stepsCount))) : "step"} sequence`;
    case "ask":
      return "Ask owner";
    case "stop":
      return event.reason === "goal_reached" ? "Done: goal reached" : "Stop";
    default:
      return kind ? `Action ${kind}` : "Action";
  }
}

/** Short floating chip above a click point or in the keystroke HUD. */
export function formatActionChip(event = {}) {
  const kind = String(event.kind ?? event.action ?? "").trim();
  if (kind === "key") {
    const keys = Array.isArray(event.keycaps)
      ? event.keycaps
      : formatKeyChord(event.chord ?? event.key);
    return keys.length > 0 ? keys.join("") : null;
  }
  if (kind === "type_text") {
    return event.masked === true
      ? "•••"
      : sanitizeTextPreview(event.text, 18) || null;
  }
  if (kind === "click_element" || kind === "click_point") {
    const label = event.label != null ? String(event.label).trim() : "";
    return label ? truncateText(label, 22) : "Click";
  }
  if (kind === "open_app") return truncateText(event.name ?? "Open", 22);
  if (kind === "drag") return "Drag";
  return null;
}

/** Model badge: VLM assist when the planner assist answered, JEV when the
 *  JEV system-one route answered, else the model label. */
export function formatModelBadge(meta = {}) {
  const model =
    typeof meta.model === "string"
      ? meta.model
      : typeof meta.modelLabel === "string"
        ? meta.modelLabel
        : "";
  const isJevModel = /^jev/i.test(model);
  const vlm =
    meta.plannerVlm === true ||
    meta.vlm === true ||
    meta.reason === "planner_vlm" ||
    (model !== "" && !isJevModel && /vl|qwen|gemini|vision/i.test(model));
  if (vlm) return "VLM assist";
  if (isJevModel || model === "") return "JEV";
  return truncateText(model, 20);
}

function isRedactedMarker(text) {
  return typeof text === "string" && REDACTED_MARKER.test(text.trim());
}

function rawParam(record, key) {
  const raw = isObject(record?.intent?.params)
    ? record.intent.params
    : isObject(record?.params)
      ? record.params
      : null;
  return raw && raw[key] !== undefined ? raw[key] : undefined;
}

function findStateElement(state, target) {
  if (target == null || !isObject(state)) return null;
  const elements = Array.isArray(state.elements) ? state.elements : [];
  return (
    elements.find(
      (el) => isObject(el) && (el.id === target || el.target === target),
    ) ?? null
  );
}

/** Build the semantic overlay event from one executed/failed/refused attempt.
 *  Runs inside recordAttempt before any await, so it stays cheap and pure. */
export function buildActionOverlayEvent({
  record = null,
  step = null,
  state = null,
  attemptSeq = null,
  meta = null,
} = {}) {
  const kind =
    record?.kind ?? record?.action ?? step?.action ?? step?.kind ?? null;
  const target =
    record?.target ??
    record?.params?.target ??
    rawParam(record, "target") ??
    step?.target ??
    null;
  const element = findStateElement(state, target);
  const refused = record?.refused === true || record?.status === "refused";
  const failed = record?.failed === true || record?.status === "failed";
  const outcome = refused ? "refused" : failed ? "failed" : "executed";
  const rawText = rawParam(record, "text");
  const text =
    kind === "type_text" &&
    typeof rawText === "string" &&
    !isRedactedMarker(rawText)
      ? rawText
      : null;
  const label =
    element?.label ??
    rawParam(record, "label") ??
    record?.params?.label ??
    null;
  const bbox =
    rawParam(record, "bbox") ?? element?.bbox ?? record?.params?.bbox ?? null;
  const x = finiteOrNull(rawParam(record, "x") ?? record?.x);
  const y = finiteOrNull(rawParam(record, "y") ?? record?.y);
  const chord =
    rawParam(record, "chord") ??
    rawParam(record, "key") ??
    record?.chord ??
    null;
  const event = {
    type: "action",
    id: attemptSeq != null ? `a${attemptSeq}` : null,
    attemptSeq,
    kind,
    action: step?.action ?? record?.action ?? kind,
    outcome,
    reason: record?.reason ?? step?.refusal ?? null,
    app: state?.app ?? state?.window_title ?? state?.windowTitle ?? null,
    label,
    target,
    bbox,
    x,
    y,
    chord,
    text,
    secure: shouldMaskTypedText({
      privacyMask: true,
      label: label ?? null,
      element,
      secure: element?.secure === true,
    }),
    dx: finiteOrNull(rawParam(record, "dx")),
    dy: finiteOrNull(rawParam(record, "dy")),
    name: rawParam(record, "name") ?? null,
    title: rawParam(record, "title") ?? null,
    binary: rawParam(record, "binary") ?? null,
    command: isRedactedMarker(rawParam(record, "command"))
      ? null
      : (rawParam(record, "command") ?? null),
    stepsCount: Array.isArray(record?.intent?.params?.steps)
      ? record.intent.params.steps.length
      : null,
    provider: meta?.provider ?? null,
    model: meta?.model ?? null,
    plannerVlm: meta?.plannerVlm === true || meta?.vlm === true,
  };
  const dragFrom = rawParam(record, "from") ?? record?.from ?? null;
  const dragTo = rawParam(record, "to") ?? record?.to ?? null;
  if (kind === "drag" && isObject(dragFrom) && isObject(dragTo)) {
    event.from = dragFrom;
    event.to = dragTo;
  }
  const point = bboxCenter(bbox);
  if (point) {
    event.point = { x: point.x, y: point.y };
  } else if (x !== null && y !== null) {
    event.point = { x, y };
  }
  return event;
}

export function buildVerifyOverlayEvent(target = {}, verification = {}) {
  const verified = verification?.verified === true;
  const attemptSeq = target?.attemptSeq ?? null;
  if (attemptSeq == null) return null;
  return {
    type: "verify",
    id: `a${attemptSeq}`,
    attemptSeq,
    verified,
    reason: String(verification?.reason ?? "unverified").slice(0, 40),
  };
}

/** Shape one semantic event into the wire payload the helper renders. Returns
 *  null when the event carries nothing to display. */
export function shapeOverlayEvent(
  event,
  options = DEFAULT_OVERLAY_OPTIONS,
  { goal = "" } = {},
) {
  if (!isObject(event)) return null;
  const opts = normalizeOverlayOptions({ ...options, enabled: true });
  const type = event.type;
  if (type === "active") {
    return {
      type: "active",
      goal: opts.showGoal ? truncateText(event.goal ?? goal, 60) : "",
      badge: opts.showModelTag ? formatModelBadge(event) : "",
      durationMs: opts.durationMs,
    };
  }
  if (type === "idle") return { type: "idle" };
  if (type === "verify") {
    if (event.id == null) return null;
    return {
      type: "verify",
      id: String(event.id),
      verified: event.verified === true,
      reason: truncateText(event.reason ?? "", 40),
    };
  }
  if (type === "action") {
    const kind = String(event.kind ?? event.action ?? "").trim();
    if (!kind) return null;
    const masked = shouldMaskTypedText({
      privacyMask: opts.privacyMask,
      label: event.label ?? null,
      secure: event.secure === true,
    });
    const previewText =
      kind === "type_text" && typeof event.text === "string"
        ? masked
          ? "•••"
          : sanitizeTextPreview(event.text, 24)
        : "";
    const keycaps =
      kind === "key" ? formatKeyChord(event.chord ?? event.key) : [];
    const chip = formatActionChip({
      ...event,
      masked,
      keycaps,
    });
    const point = isObject(event.point) ? event.point : null;
    const clickKind = kind === "click_element" || kind === "click_point";
    const payload = {
      type: "action",
      id: event.id != null ? String(event.id) : "",
      caption: opts.showGoal ? truncateText(goal, 60) : "",
      badge: opts.showModelTag ? formatModelBadge(event) : "",
      sentence: formatActionSentence({
        ...event,
        ...(kind === "drag" && isObject(event.to)
          ? { x: event.to.x, y: event.to.y }
          : {}),
        masked,
        keycaps,
      }),
      status:
        event.outcome === "refused"
          ? "refused"
          : event.outcome === "failed"
            ? "failed"
            : "executed",
      reason: event.reason ? truncateText(event.reason, 36) : "",
      app: typeof event.app === "string" ? truncateText(event.app, 28) : "",
      point: point ? { x: Number(point.x), y: Number(point.y) } : null,
      chip: chip ?? "",
      keycaps,
      text: previewText,
      masked,
      trail: opts.cursorTrails && clickKind && point != null,
      ripple: opts.clickRipples && clickKind && point != null,
      keyHud:
        opts.keystrokeHud &&
        (kind === "key" || kind === "type_text") &&
        (keycaps.length > 0 || previewText !== ""),
      durationMs: opts.durationMs,
      trailDurationMs: opts.trailDurationMs,
      refusal: event.outcome === "refused",
    };
    if (kind === "drag" && isObject(event.from) && isObject(event.to)) {
      payload.drag = {
        from: { x: Number(event.from.x), y: Number(event.from.y) },
        to: { x: Number(event.to.x), y: Number(event.to.y) },
      };
    }
    return payload;
  }
  return null;
}

/** Rate limiter for high-frequency pointer events. Keeps one event per
 *  interval window without dropping the last one. */
export function createMoveCoalescer({
  minIntervalMs = MOVE_COALESCE_MS,
  now = () => Date.now(),
} = {}) {
  let last = -Infinity;
  return {
    shouldEmit() {
      const t = now();
      if (t - last < minIntervalMs) return false;
      last = t;
      return true;
    },
    reset() {
      last = -Infinity;
    },
  };
}

/**
 * Compile the Swift overlay helper once into a hash-keyed cache binary,
 * mirroring the capsule and esc-stop helper caches.
 */
export function ensureOverlayBinary({
  sourcePath = OVERLAY_SOURCE_PATH,
  cacheRoot = join(tmpdir(), "braid-controller-overlay"),
  swiftc = "swiftc",
  compile = null,
  run = null,
} = {}) {
  const bytes = readFileSync(sourcePath);
  const key = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  const binary = join(cacheRoot, `overlay-${key}`);
  if (existsSync(binary)) return { binary, compiled: false, key };
  mkdirSync(dirname(binary), { recursive: true });
  const tempOut = `${binary}.tmp-${process.pid}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  const args = [
    "-O",
    "-o",
    tempOut,
    sourcePath,
    "-framework",
    "Cocoa",
    "-framework",
    "CoreGraphics",
  ];
  let result;
  try {
    if (typeof compile === "function") {
      result = compile(sourcePath, tempOut, swiftc);
    } else if (typeof run === "function") {
      result = run({ args, swiftc });
    } else {
      result = spawnSync(swiftc, args, { encoding: "utf8" });
      if (result.error) {
        throw new Error(result.error.message ?? String(result.error));
      }
    }
  } catch (err) {
    rmSync(tempOut, { force: true });
    throw new Error(
      `controller overlay: swiftc could not start: ${err?.message ?? err}`,
      { cause: err },
    );
  }
  if (!result || Number(result.status ?? 1) !== 0) {
    rmSync(tempOut, { force: true });
    const status = result?.status;
    const detail = String(result?.stderr ?? "").trim();
    throw new Error(
      `controller overlay: swiftc failed${
        status != null ? ` with exit ${status}` : ""
      }${detail ? `: ${detail}` : ""}`,
    );
  }
  renameSync(tempOut, binary);
  return { binary, compiled: true, key };
}

export function overlayArgsFor(options = {}) {
  const opts = normalizeOverlayOptions(options);
  const flag = (value) => (value ? "1" : "0");
  return [
    "--position",
    opts.position,
    "--key-hud-position",
    opts.keyHudPosition,
    "--duration-ms",
    String(opts.durationMs),
    "--trail-duration-ms",
    String(opts.trailDurationMs),
    "--cursor-trails",
    flag(opts.cursorTrails),
    "--click-ripples",
    flag(opts.clickRipples),
    "--keystroke-hud",
    flag(opts.keystrokeHud),
    "--show-goal",
    flag(opts.showGoal),
    "--show-model-tag",
    flag(opts.showModelTag),
    "--privacy-mask",
    flag(opts.privacyMask),
  ];
}

function createLineReader(onMessage) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  return {
    push(chunk) {
      pending += decoder.write(chunk);
      let index = pending.indexOf("\n");
      while (index !== -1) {
        const line = pending.slice(0, index).replace(/\r$/, "");
        pending = pending.slice(index + 1);
        if (line.trim()) {
          try {
            onMessage(JSON.parse(line));
          } catch {
            // A malformed line never breaks framing of later lines.
          }
        }
        index = pending.indexOf("\n");
      }
    },
  };
}

function inertOverlay(options) {
  return {
    enabled: false,
    options,
    ready: Promise.resolve(null),
    emit() {
      return false;
    },
    close() {
      return Promise.resolve();
    },
  };
}

/**
 * Create the live overlay emitter. When `options.enabled` is not true the
 * emitter is inert and every call is a cheap no-op. When the helper cannot be
 * compiled or spawned the emitter stays inert and reports through `log`: the
 * control loop must never fail because a presentation layer failed.
 */
export function createOverlay({
  options = {},
  sourcePath = OVERLAY_SOURCE_PATH,
  cacheRoot = undefined,
  swiftc = undefined,
  compile = null,
  run = null,
  spawnImpl = spawn,
  log = () => {},
  readyTimeoutMs = READY_TIMEOUT_MS,
} = {}) {
  const opts = normalizeOverlayOptions(options);
  if (!opts.enabled) return inertOverlay(opts);
  let binary;
  try {
    const built = ensureOverlayBinary({
      sourcePath,
      ...(cacheRoot !== undefined ? { cacheRoot } : {}),
      ...(swiftc !== undefined ? { swiftc } : {}),
      ...(compile !== null ? { compile } : {}),
      ...(run !== null ? { run } : {}),
    });
    binary = built.binary;
  } catch (err) {
    log(`overlay disabled: ${err?.message ?? err}`);
    return inertOverlay(opts);
  }
  let child;
  try {
    child = spawnImpl(binary, overlayArgsFor(opts), {
      stdio: ["pipe", "pipe", "pipe"],
      detached: false,
    });
  } catch (err) {
    log(`overlay disabled: spawn failed: ${err?.message ?? err}`);
    return inertOverlay(opts);
  }
  let alive = true;
  let readyResolve;
  const ready = new Promise((resolveReady) => {
    readyResolve = resolveReady;
  });
  let readySettled = false;
  const settleReady = (value) => {
    if (readySettled) return;
    readySettled = true;
    readyResolve(value);
  };
  const readyTimer = setTimeout(() => settleReady(null), readyTimeoutMs);
  if (typeof readyTimer.unref === "function") readyTimer.unref();
  let onEvent = null;
  const reader = createLineReader((message) => {
    if (message?.type === "ready") {
      settleReady(message);
      return;
    }
    if (typeof onEvent === "function") {
      try {
        onEvent(message);
      } catch {
        // A throwing status handler never breaks the overlay pipe.
      }
    }
  });
  child.stdout?.on("data", (chunk) => reader.push(chunk));
  child.stderr?.on("data", () => {});
  child.stdin?.on("error", () => {
    // EPIPE after a helper exit must never escape into the control loop.
    alive = false;
  });
  child.on("error", (err) => {
    alive = false;
    settleReady(null);
    log(`overlay helper error: ${err?.message ?? err}`);
  });
  child.on("exit", () => {
    alive = false;
    settleReady(null);
  });
  const coalescer = createMoveCoalescer();
  let goal = "";
  const emitter = {
    enabled: true,
    options: opts,
    binary,
    child,
    ready,
    emit(event) {
      if (!alive || !child?.stdin || child.stdin.destroyed) return false;
      if (event?.type === "active") goal = String(event.goal ?? "");
      if (event?.kind === "mousemove") {
        if (!coalescer.shouldEmit()) return false;
      }
      const payload = shapeOverlayEvent(event, opts, { goal });
      if (!payload) return false;
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`);
        return true;
      } catch {
        alive = false;
        return false;
      }
    },
    onEvent(handler) {
      onEvent = typeof handler === "function" ? handler : null;
    },
    close({ timeoutMs = CLOSE_GRACE_MS } = {}) {
      return new Promise((resolveClose) => {
        if (!alive && child.exitCode !== null) {
          resolveClose();
          return;
        }
        alive = false;
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(killTimer);
          resolveClose();
        };
        const killTimer = setTimeout(() => {
          try {
            child.kill("SIGTERM");
          } catch {
            // already gone
          }
          setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // already gone
            }
            done();
          }, 250).unref?.();
        }, timeoutMs);
        if (typeof killTimer.unref === "function") killTimer.unref();
        child.once("exit", done);
        try {
          child.stdin.write(`${JSON.stringify({ type: "quit" })}\n`);
          child.stdin.end();
        } catch {
          try {
            child.stdin.end();
          } catch {
            // ignore
          }
        }
      });
    },
  };
  return emitter;
}

/** Run the helper's coordinate self-test and return its exit status. */
export function runOverlaySelfTest({
  sourcePath = OVERLAY_SOURCE_PATH,
  cacheRoot = undefined,
  swiftc = undefined,
  spawnSyncImpl = spawnSync,
} = {}) {
  const built = ensureOverlayBinary({
    sourcePath,
    ...(cacheRoot !== undefined ? { cacheRoot } : {}),
    ...(swiftc !== undefined ? { swiftc } : {}),
  });
  const result = spawnSyncImpl(built.binary, ["--self-test-coords"], {
    encoding: "utf8",
  });
  return {
    status: result.status ?? 1,
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
    binary: built.binary,
  };
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

/** Scripted presentation sequence for the standalone demo command. */
export async function runOverlayDemo({
  options = {},
  log = console.log,
  demoSteps = null,
} = {}) {
  const opts = normalizeOverlayOptions({ ...options, enabled: true });
  const overlay = createOverlay({ options: opts, log });
  if (!overlay.enabled) return { ok: false, reason: "overlay_unavailable" };
  const ready = await overlay.ready;
  const screen = ready?.screens?.[0] ?? { x: 0, y: 0, w: 1440, h: 900 };
  const px = (fx) => Math.round(screen.x + screen.w * fx);
  const py = (fy) => Math.round(screen.y + screen.h * fy);
  const goal = "Demo: open Calculator and multiply 380000 by 1.15";
  const steps = Array.isArray(demoSteps)
    ? demoSteps
    : [
        { delayMs: 350, event: { type: "active", goal } },
        {
          delayMs: 550,
          event: {
            type: "action",
            id: "a1",
            kind: "click_element",
            app: "Calculator",
            label: "Calculator",
            point: { x: px(0.34), y: py(0.32) },
            provider: "local",
            model: "jev",
          },
        },
        { delayMs: 380, event: { type: "verify", id: "a1", verified: true } },
        {
          delayMs: 420,
          event: { type: "action", id: "a2", kind: "key", chord: "cmd+space" },
        },
        {
          delayMs: 480,
          event: {
            type: "action",
            id: "a3",
            kind: "type_text",
            text: "Привет, мир! Проверка 123",
          },
        },
        {
          delayMs: 650,
          event: {
            type: "action",
            id: "a4",
            kind: "click_element",
            app: "Calculator",
            label: "Multiply",
            point: { x: px(0.46), y: py(0.46) },
            provider: "agent-zero",
            model: "vlm-assist",
            plannerVlm: true,
          },
        },
        {
          delayMs: 460,
          event: { type: "verify", id: "a4", verified: true },
        },
        {
          delayMs: 520,
          event: {
            type: "action",
            id: "a5",
            kind: "key",
            chord: "shift+cmd+z",
            provider: "local",
            model: "jev",
          },
        },
        {
          delayMs: 480,
          event: {
            type: "action",
            id: "a6",
            kind: "type_text",
            text: "hunter2-secret",
            label: "Password",
            secure: true,
            provider: "local",
            model: "jev",
          },
        },
        {
          delayMs: 700,
          event: {
            type: "action",
            id: "a7",
            kind: "click_element",
            app: "System Settings",
            label: "Allow",
            point: { x: px(0.62), y: py(0.58) },
            outcome: "refused",
            reason: "safety_floor",
            provider: "local",
            model: "jev",
          },
        },
        {
          delayMs: 540,
          event: {
            type: "action",
            id: "a8",
            kind: "drag",
            from: { x: px(0.4), y: py(0.62) },
            to: { x: px(0.56), y: py(0.68) },
            provider: "local",
            model: "jev",
          },
        },
        { delayMs: 1050, event: { type: "idle" } },
      ];
  try {
    for (const step of steps) {
      if (step.delayMs > 0) await sleep(step.delayMs);
      if (step.event) overlay.emit(step.event);
    }
    await sleep(700);
  } finally {
    await overlay.close();
  }
  return { ok: true, steps: steps.length };
}

function parseCliArgs(argv) {
  const out = {
    demo: false,
    selfTestCoords: false,
    durationMs: undefined,
    position: undefined,
    keyHudPosition: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--demo") out.demo = true;
    else if (arg === "--self-test-coords") out.selfTestCoords = true;
    else if (arg === "--duration-ms") out.durationMs = Number(argv[++i]);
    else if (arg === "--position") out.position = argv[++i];
    else if (arg === "--key-hud-position") out.keyHudPosition = argv[++i];
  }
  return out;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.selfTestCoords) {
    const result = runOverlaySelfTest();
    process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    process.exit(result.status);
  }
  if (args.demo) {
    const options = {
      enabled: true,
      ...(Number.isFinite(args.durationMs)
        ? { durationMs: args.durationMs }
        : {}),
      ...(args.position ? { position: args.position } : {}),
      ...(args.keyHudPosition ? { keyHudPosition: args.keyHudPosition } : {}),
    };
    const result = await runOverlayDemo({
      options,
      log: (line) => console.error(line),
    });
    if (!result.ok) {
      console.error("overlay demo: helper unavailable");
      process.exit(1);
    }
    process.exit(0);
  }
  process.stdout.write(
    `${[
      "controller overlay helper",
      "",
      "Usage:",
      "  node controller/overlay.mjs --demo [--duration-ms N] [--position top-center] [--key-hud-position bottom-center]",
      "  node controller/overlay.mjs --self-test-coords",
      "",
      "The live controller enables the overlay with --overlay on `run --live`",
      "or overlay.enabled: true in the controller config.",
    ].join("\n")}\n`,
  );
  process.exit(0);
}

const invokedDirectly =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main().catch((err) => {
    console.error(String(err?.stack ?? err));
    process.exit(1);
  });
}
