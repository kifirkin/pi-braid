import { SKILL_KINDS } from "./game-skills.mjs";

export const PLANNER_ACTION_TYPES = Object.freeze([
  "type_text",
  "key",
  "click_element",
  "click_point",
  "open_app",
  "launch_binary",
  "run_shell",
  "scroll",
  "focus_window",
  "wait",
  "sequence",
  "game_skill",
  "stop_game_skill",
  "ask",
  "done",
]);

export const GAME_SKILL_FORBIDDEN_KEYS = Object.freeze([
  "bash",
  "shell",
  "command",
  "cmd",
  "exec",
  "execute",
  "spawn",
  "binary",
  "script",
  "eval",
  "run",
  "args",
  "cwd",
  "env",
]);

const MODIFIER_ORDER = ["cmd", "ctrl", "alt", "shift"];
const MODIFIER_ALIASES = Object.freeze({
  command: "cmd",
  meta: "cmd",
  option: "alt",
  opt: "alt",
  control: "ctrl",
});
const KEY_ALIASES = Object.freeze({
  return: "enter",
  esc: "escape",
  page_up: "pageup",
  page_down: "pagedown",
});
const BASE_KEYS = new Set([
  "enter",
  "escape",
  "tab",
  "space",
  "backspace",
  "delete",
  "up",
  "down",
  "left",
  "right",
  "home",
  "end",
  "pageup",
  "pagedown",
]);
const DIRECTIONAL_KEYS = new Set(["up", "down", "left", "right"]);
const hasControlChars = (value) => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 31 || code === 127) return true;
  }
  return false;
};
const ALLOWED_AFTER_KEYS = new Set(["enter", "tab", "escape"]);

const isPlainObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const clampInt = (value, min, max) =>
  Math.min(max, Math.max(min, Math.round(value)));

const fail = (reason) => ({ ok: false, reason });

function withReason(proposal, raw) {
  if (raw.reason !== undefined && raw.reason !== null) {
    proposal.reason = String(raw.reason).slice(0, 200);
  }
  return { ok: true, proposal };
}

function resolveElements(context) {
  if (Array.isArray(context.elements)) return context.elements;
  if (Array.isArray(context.screen_state?.elements)) {
    return context.screen_state.elements;
  }
  return undefined;
}

function findElement(elements, id) {
  if (!Array.isArray(elements)) return null;
  return elements.find((item) => item && String(item.id) === id) ?? null;
}

function findElementByLabel(elements, labelRaw) {
  if (!Array.isArray(elements) || typeof labelRaw !== "string") return null;
  const wanted = labelRaw.trim();
  if (!wanted) return null;
  const lower = wanted.toLowerCase();
  const matches = elements.filter(
    (item) =>
      item &&
      typeof item.label === "string" &&
      item.label.trim().toLowerCase() === lower,
  );
  if (matches.length === 0) return null;
  // Prefer interactive/pressable controls over static labels that repeat a
  // button's text on screen.
  return (
    matches.find((m) => m.pressable === true) ??
    matches.find((m) =>
      /button|menuitem|link|tab|checkbox|radio|switch/.test(
        String(m.role ?? "").toLowerCase(),
      ),
    ) ??
    matches[0]
  );
}

/** Resolve a click_element spec carrying element_id, target, or label. */
function resolveElementClick(item, context) {
  const elements = resolveElements(context);
  const idRaw = item.element_id ?? item.target;
  if (typeof idRaw === "string" && idRaw.trim()) {
    const found = findElement(elements, idRaw.trim());
    if (!found) return fail("planner_unknown_element");
    return {
      ok: true,
      proposal: {
        target: String(found.id),
        label: found.label ?? item.label ?? null,
      },
    };
  }
  const labelRaw = typeof item.label === "string" ? item.label : null;
  if (labelRaw && labelRaw.trim()) {
    const found = findElementByLabel(elements, labelRaw);
    if (!found) return fail("planner_unknown_element_label");
    return {
      ok: true,
      proposal: {
        target: String(found.id),
        label: found.label ?? labelRaw.trim(),
      },
    };
  }
  return fail("element_id_required");
}

function normalizeAfterKeyValue(raw) {
  const value = raw.after_key ?? raw.afterKey;
  if (value === undefined || value === null || value === "none") {
    return { ok: true, afterKey: null };
  }
  if (typeof value === "string" && ALLOWED_AFTER_KEYS.has(value)) {
    return { ok: true, afterKey: value };
  }
  return fail("invalid_after_key");
}

function normalizeTextValue(raw) {
  const text = raw.text;
  if (
    typeof text !== "string" ||
    text.length < 1 ||
    text.length > 500 ||
    text.trim().length === 0 ||
    text.includes("\0")
  ) {
    return fail("invalid_text");
  }
  const after = normalizeAfterKeyValue(raw);
  if (!after.ok) return after;
  return { ok: true, text, afterKey: after.afterKey };
}

function normalizeModifiers(raw) {
  let list = [];
  if (raw.modifiers !== undefined && raw.modifiers !== null) {
    if (!Array.isArray(raw.modifiers)) return fail("invalid_modifiers");
    list = raw.modifiers;
  } else if (raw.modifier !== undefined && raw.modifier !== null) {
    list = [raw.modifier];
  }
  const seen = new Set();
  for (const entry of list) {
    if (typeof entry !== "string") return fail("invalid_modifiers");
    const lower = entry.trim().toLowerCase();
    const canonical = MODIFIER_ALIASES[lower] ?? lower;
    if (!MODIFIER_ORDER.includes(canonical)) {
      return fail("invalid_modifiers");
    }
    seen.add(canonical);
  }
  return {
    ok: true,
    modifiers: MODIFIER_ORDER.filter((name) => seen.has(name)),
  };
}

function normalizeKeyStep(raw) {
  if (!isPlainObject(raw) || typeof raw.key !== "string") {
    return fail("invalid_key");
  }
  const lower = raw.key.trim().toLowerCase();
  const baseKey = KEY_ALIASES[lower] ?? lower;
  if (
    !BASE_KEYS.has(baseKey) &&
    !(baseKey.length === 1 && /[a-z0-9]/.test(baseKey))
  ) {
    return fail("invalid_key");
  }
  const mods = normalizeModifiers(raw);
  if (!mods.ok) return mods;
  const holdRaw = raw.hold_ms ?? raw.holdMs;
  let holdMs;
  if (holdRaw === undefined || holdRaw === null) {
    holdMs = DIRECTIONAL_KEYS.has(baseKey) ? 120 : 30;
  } else if (typeof holdRaw === "number" && Number.isFinite(holdRaw)) {
    holdMs = clampInt(holdRaw, 5, 3000);
  } else {
    return fail("invalid_hold_ms");
  }
  return {
    ok: true,
    step: {
      kind: "key",
      key: [...mods.modifiers, baseKey].join("+"),
      holdMs,
    },
  };
}

function cleanBoundedObject(value, { maxBytes, maxDepth, forbiddenKeys }) {
  const forbidden = new Set(forbiddenKeys);
  let nodes = 0;
  function walk(raw, depth) {
    if (nodes > 2000) return { ok: false };
    nodes += 1;
    if (depth > maxDepth) return { ok: false };
    if (raw === null || raw === undefined) return { ok: true, value: null };
    if (typeof raw === "string") {
      if (raw.length > 2000 || raw.includes("\0")) return { ok: false };
      return { ok: true, value: raw };
    }
    if (typeof raw === "number") {
      if (!Number.isFinite(raw)) return { ok: false };
      return { ok: true, value: raw };
    }
    if (typeof raw === "boolean") return { ok: true, value: raw };
    if (Array.isArray(raw)) {
      if (raw.length > 200) return { ok: false };
      const out = [];
      for (const item of raw) {
        const cleaned = walk(item, depth + 1);
        if (!cleaned.ok) return { ok: false };
        out.push(cleaned.value);
      }
      return { ok: true, value: out };
    }
    if (isPlainObject(raw)) {
      const keys = Object.keys(raw);
      if (keys.length > 64) return { ok: false };
      const out = {};
      for (const key of keys) {
        if (forbidden.has(key.toLowerCase())) return { ok: false };
        if (key.length > 64) return { ok: false };
        const cleaned = walk(raw[key], depth + 1);
        if (!cleaned.ok) return { ok: false };
        out[key] = cleaned.value;
      }
      return { ok: true, value: out };
    }
    return { ok: false };
  }
  const walked = walk(value, 0);
  if (!walked.ok) return { ok: false };
  let encoded;
  try {
    encoded = JSON.stringify(walked.value);
  } catch {
    return { ok: false };
  }
  if (typeof encoded !== "string" || encoded.length > maxBytes) {
    return { ok: false };
  }
  return { ok: true, value: walked.value };
}

/** Validate a game_skill action spec (shared by planner validation and the
 *  executor). Params are a bounded plain object with no shell/command fields. */
export function normalizeGameSkill(raw) {
  if (!isPlainObject(raw)) return fail("not_object");
  const kindRaw = raw.kind ?? raw.skill;
  if (typeof kindRaw !== "string" || !SKILL_KINDS.includes(kindRaw.trim())) {
    return fail("invalid_skill_kind");
  }
  const kind = kindRaw.trim();
  const paramsRaw = raw.params === undefined ? {} : raw.params;
  if (!isPlainObject(paramsRaw)) return fail("invalid_skill_params");
  const params = cleanBoundedObject(paramsRaw, {
    maxBytes: 4096,
    maxDepth: 4,
    forbiddenKeys: GAME_SKILL_FORBIDDEN_KEYS,
  });
  if (!params.ok) return fail("invalid_skill_params");
  const proposal = { action: "game_skill", kind, params: params.value };
  if (raw.profile !== undefined && raw.profile !== null) {
    if (!isPlainObject(raw.profile)) return fail("invalid_skill_profile");
    const profile = cleanBoundedObject(raw.profile, {
      maxBytes: 2048,
      maxDepth: 4,
      forbiddenKeys: GAME_SKILL_FORBIDDEN_KEYS,
    });
    if (!profile.ok) return fail("invalid_skill_profile");
    proposal.profile = profile.value;
  }
  return { ok: true, proposal };
}

export function normalizeStopGameSkill(raw) {
  if (!isPlainObject(raw)) return fail("not_object");
  const handleRaw = raw.handle ?? raw.id;
  if (handleRaw === undefined || handleRaw === null || handleRaw === "") {
    return { ok: true, proposal: { action: "stop_game_skill" } };
  }
  if (typeof handleRaw !== "string" || handleRaw.length > 80) {
    return fail("invalid_skill_handle");
  }
  const handle = handleRaw.trim();
  if (!/^[a-zA-Z0-9._-]+$/.test(handle)) {
    return fail("invalid_skill_handle");
  }
  return { ok: true, proposal: { action: "stop_game_skill", handle } };
}

function validateSequence(raw, context, maxSequenceSteps) {
  if (!Array.isArray(raw.steps) || raw.steps.length < 1) {
    return fail("invalid_sequence_steps");
  }
  if (raw.steps.length > maxSequenceSteps) {
    return fail("invalid_sequence_steps");
  }
  const maxDurationRaw = context.maxSequenceDurationMs;
  const maxDuration =
    typeof maxDurationRaw === "number" && Number.isFinite(maxDurationRaw)
      ? maxDurationRaw
      : 4000;
  const steps = [];
  let total = 0;
  for (const item of raw.steps) {
    if (!isPlainObject(item)) return fail("sequence_forbidden_step");
    const itemKind = item.kind ?? item.action;
    if (itemKind === "key") {
      const keyResult = normalizeKeyStep(item);
      if (!keyResult.ok) return keyResult;
      steps.push(keyResult.step);
      total += keyResult.step.holdMs + 20;
    } else if (itemKind === "type_text") {
      const textResult = normalizeTextValue(item);
      if (!textResult.ok) return textResult;
      const step = { kind: "type_text", text: textResult.text };
      if (textResult.afterKey) step.afterKey = textResult.afterKey;
      steps.push(step);
      total += 20 + (textResult.afterKey ? 100 : 0);
    } else if (itemKind === "wait") {
      if (typeof item.ms !== "number" || !Number.isFinite(item.ms)) {
        return fail("invalid_wait_ms");
      }
      const ms = clampInt(item.ms, 20, 5000);
      steps.push({ kind: "wait", ms });
      total += 20 + ms;
    } else if (
      itemKind === "click_element" &&
      context.allowClickSequence === true
    ) {
      const resolved = resolveElementClick(item, context);
      if (!resolved.ok) return resolved;
      const found = findElement(
        resolveElements(context),
        resolved.proposal.target,
      );
      if (!found) return fail("planner_unknown_element");
      steps.push({
        kind: "click_element",
        target: String(found.id),
        element_id: String(found.id),
        ...(found.label ? { label: String(found.label) } : {}),
      });
      total += 150;
    } else {
      return fail("sequence_forbidden_step");
    }
  }
  if (total > maxDuration) return fail("sequence_too_long");
  return { steps, total };
}

function validateInner(raw, context) {
  const action = raw.action;
  const elements = resolveElements(context);
  switch (action) {
    case "type_text": {
      const text = normalizeTextValue(raw);
      if (!text.ok) return text;
      const proposal = { action, text: text.text };
      if (text.afterKey) proposal.afterKey = text.afterKey;
      const targetRaw = raw.element_id ?? raw.target;
      if (targetRaw !== undefined && targetRaw !== null) {
        if (typeof targetRaw !== "string" || !targetRaw.trim()) {
          return fail("element_id_required");
        }
        const id = targetRaw.trim();
        if (Array.isArray(elements)) {
          const found = findElement(elements, id);
          if (!found) return fail("planner_unknown_element");
          proposal.target = String(found.id);
        } else {
          proposal.target = id;
        }
      }
      return { proposal };
    }
    case "key": {
      const key = normalizeKeyStep(raw);
      if (!key.ok) return key;
      return {
        proposal: {
          action,
          key: key.step.key,
          holdMs: key.step.holdMs,
        },
      };
    }
    case "click_element": {
      const resolved = resolveElementClick(raw, context);
      if (!resolved.ok) return resolved;
      return { proposal: { action, target: resolved.proposal.target } };
    }
    case "click_point": {
      const { x, y } = raw;
      const b = context.screenBounds ?? context.captureBounds ?? context.bounds;
      if (
        !isPlainObject(b) ||
        typeof x !== "number" ||
        !Number.isFinite(x) ||
        typeof y !== "number" ||
        !Number.isFinite(y)
      ) {
        return fail("invalid_point");
      }
      if (context.coordinateMode === "screen_points") {
        const bw = Number(b.width ?? b.w);
        const bh = Number(b.height ?? b.h);
        const bx = Number(b.x);
        const by = Number(b.y);
        if (
          ![bx, by, bw, bh].every(
            (v) => typeof v === "number" && Number.isFinite(v),
          ) ||
          bw <= 4 ||
          bh <= 4 ||
          x < 0 ||
          y < 0
        ) {
          return fail("invalid_point");
        }
        const minX = Math.round(bx) + 2;
        const maxX = Math.round(bx + bw) - 2;
        const minY = Math.round(by) + 2;
        const maxY = Math.round(by + bh) - 2;
        return {
          proposal: {
            action,
            x: clampInt(x, minX, maxX),
            y: clampInt(y, minY, maxY),
          },
        };
      }
      if (x < 0 || x > 1000 || y < 0 || y > 1000) {
        return fail("invalid_point");
      }
      if (
        ![b.x, b.y, b.width, b.height].every(
          (v) => typeof v === "number" && Number.isFinite(v),
        ) ||
        b.width <= 4 ||
        b.height <= 4
      ) {
        return fail("invalid_bounds");
      }
      const minX = Math.round(b.x) + 2;
      const maxX = Math.round(b.x + b.width) - 2;
      const minY = Math.round(b.y) + 2;
      const maxY = Math.round(b.y + b.height) - 2;
      const px = Math.min(
        maxX,
        Math.max(minX, Math.round(b.x + (x / 1000) * b.width)),
      );
      const py = Math.min(
        maxY,
        Math.max(minY, Math.round(b.y + (y / 1000) * b.height)),
      );
      return { proposal: { action, x: px, y: py } };
    }
    case "open_app": {
      const nameRaw =
        raw.name !== undefined && raw.name !== null ? raw.name : raw.app;
      if (typeof nameRaw !== "string") return fail("invalid_app_name");
      const name = nameRaw.trim();
      if (name.length < 1 || name.length > 80) return fail("invalid_app_name");
      return { proposal: { action, name } };
    }
    case "launch_binary": {
      const { binary } = raw;
      if (
        typeof binary !== "string" ||
        !binary.trim() ||
        binary.length > 512 ||
        hasControlChars(binary)
      ) {
        return fail("invalid_binary");
      }
      let args = [];
      if (raw.args !== undefined && raw.args !== null) {
        if (
          !Array.isArray(raw.args) ||
          raw.args.length > 32 ||
          raw.args.some(
            (arg) =>
              typeof arg !== "string" ||
              arg.length > 1000 ||
              hasControlChars(arg),
          )
        ) {
          return fail("invalid_args");
        }
        args = [...raw.args];
      }
      const proposal = {
        action,
        binary: binary.trim(),
        args,
        requiresConfirmation: true,
      };
      if (raw.cwd !== undefined && raw.cwd !== null) {
        if (typeof raw.cwd !== "string" || hasControlChars(raw.cwd)) {
          return fail("invalid_cwd");
        }
        proposal.cwd = raw.cwd;
      }
      return { proposal };
    }
    case "run_shell": {
      if (
        typeof raw.command !== "string" ||
        !raw.command.trim() ||
        raw.command.trim().length > 1000 ||
        raw.command.includes("\0")
      ) {
        return fail("invalid_command");
      }
      return {
        proposal: {
          action,
          command: raw.command.trim(),
          requiresConfirmation: true,
        },
      };
    }
    case "scroll": {
      const { dx, dy } = raw;
      if (
        typeof dx !== "number" ||
        !Number.isFinite(dx) ||
        typeof dy !== "number" ||
        !Number.isFinite(dy)
      ) {
        return fail("invalid_scroll");
      }
      const cx = Math.max(-10, Math.min(10, Math.round(dx)));
      const cy = Math.max(-10, Math.min(10, Math.round(dy)));
      if (cx === 0 && cy === 0) return fail("scroll_zero");
      return { proposal: { action, dx: cx, dy: cy } };
    }
    case "focus_window": {
      const titleRaw = raw.title ?? raw.name;
      if (typeof titleRaw !== "string") return fail("invalid_title");
      const title = titleRaw.trim();
      if (title.length < 1 || title.length > 120) return fail("invalid_title");
      const proposal = { action, title };
      if (typeof raw.app === "string" && raw.app.trim()) {
        proposal.app = raw.app.trim().slice(0, 120);
      }
      return { proposal };
    }
    case "wait": {
      if (typeof raw.ms !== "number" || !Number.isFinite(raw.ms)) {
        return fail("invalid_wait_ms");
      }
      return {
        proposal: { action, delayMs: clampInt(raw.ms, 100, 5000) },
      };
    }
    case "sequence": {
      const stepsRaw = context.maxSequenceSteps;
      const maxSteps =
        typeof stepsRaw === "number" &&
        Number.isFinite(stepsRaw) &&
        stepsRaw >= 1
          ? Math.floor(stepsRaw)
          : 12;
      const seq = validateSequence(raw, context, maxSteps);
      if (seq.ok === false) return seq;
      return {
        proposal: {
          action,
          steps: seq.steps,
          estimatedDurationMs: seq.total,
        },
      };
    }
    case "game_skill": {
      const normalized = normalizeGameSkill(raw);
      if (!normalized.ok) return normalized;
      return { proposal: normalized.proposal };
    }
    case "stop_game_skill": {
      const normalized = normalizeStopGameSkill(raw);
      if (!normalized.ok) return normalized;
      return { proposal: normalized.proposal };
    }
    case "ask": {
      if (typeof raw.question !== "string") return fail("invalid_question");
      const question = raw.question.trim();
      if (question.length < 3 || question.length > 400) {
        return fail("invalid_question");
      }
      return { proposal: { action, question } };
    }
    case "done": {
      if (typeof raw.evidence !== "string" || !raw.evidence.trim()) {
        return fail("evidence_required");
      }
      const answer = typeof raw.answer === "string" ? raw.answer.trim() : "";
      const evidence = raw.evidence.trim();
      if (answer.length < 1 || answer.length > 400)
        return fail("invalid_answer");
      if (evidence.length < 3 || evidence.length > 300) {
        return fail("invalid_evidence");
      }
      return { proposal: { action, answer, evidence } };
    }
    default:
      return fail("unknown_action");
  }
}

export function validatePlannerAction(raw, context = {}) {
  try {
    if (!isPlainObject(raw)) return fail("not_object");
    const ctx = isPlainObject(context) ? context : {};
    const result = validateInner(raw, ctx);
    if (result.ok === false) return result;
    return withReason(result.proposal, raw);
  } catch {
    // Bad model payloads must never throw into the planner loop.
    return fail("invalid_action");
  }
}
