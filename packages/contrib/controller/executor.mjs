// Action executor for the JEV desktop loop: normalizes a controller decision
// into a typed action intent, runs the final safety floor, records an
// idempotent ledger and verifies the effect against the next frame. No OS
// sender ships here: an injected sender is the only place an event can leave
// the machine, and with no sender configured the executor refuses.
import { createHash } from "node:crypto";
import { redactParams } from "./audit.mjs";
import { isValidAxPath } from "./perception/perception.mjs";
import { createRunShellTool, resolveMacAppName } from "./tools.mjs";
import { normalizeAfterKey } from "./string-helper.mjs";
import {
  checkLaunchBinarySafety,
  formatLaunchPreview,
  validateLaunchBinaryParams,
} from "./launch-intent.mjs";
import {
  boundedObservedSnippet,
  typedTextMatchLevel,
} from "./thin-text-verify.mjs";
import {
  launchBinaryPolicy,
  resolveSafetyPolicy,
  shellCommandPolicy,
} from "./safety-policy.mjs";
import {
  normalizeGameSkill,
  normalizeStopGameSkill,
} from "./planner-schema.mjs";

export const INTENT_KINDS = [
  "click_element",
  "click_point",
  "type_text",
  "key",
  "scroll",
  "open_app",
  "focus_window",
  "read_screen",
  "ask",
  "stop",
  "run_shell",
  "launch_binary",
  "game_skill",
  "stop_game_skill",
];

export const REFUSAL_CODES = [
  "unknown_action",
  "invalid_action_params",
  "outcome_not_act",
  "ask_not_executable",
  "confirmation_required",
  "confirmation_expired",
  "stale_frame",
  "stale_state",
  "target_missing",
  "duplicate",
  "safety_floor_dangerous_target",
  "safety_floor_forbidden_label",
  "safety_floor_forbidden_text",
  "safety_floor_forbidden_name",
  "no_sender_configured",
  "shell_disabled",
  "shell_command_missing",
  "shell_confirmation_unavailable",
  "shell_error",
];

// Actions that ask nothing of the desktop; verification is trivially true and
// no next frame is needed.
export const NO_EFFECT_KINDS = new Set(["read_screen", "ask", "stop", "wait"]);

export const DEFAULT_SAFETY_WORDS = [
  "send",
  "delete",
  "trash",
  "pay",
  "purchase",
  "install",
  "uninstall",
  "password",
  "permission",
  "Удалить",
  "Отправить",
  "Оплатить",
  "Установить",
  "Стереть",
];

function positivePid(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 1 ? n : null;
}

export const DEFAULT_SAFETY_TEXT_PATTERNS = [
  "rm\\s+-rf",
  "sudo\\s",
  "password\\s*[:=]",
];

const CHECKBOX_ROLES = new Set(["checkbox", "switch"]);
const ELEMENT_ID_PATTERN = /^e\d+$/;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveSafety(safety) {
  return resolveSafetyPolicy(safety);
}

/** Stable fingerprint of a frame state, identical to controller.stateHash.
 *  The digest is cached by state JSON so repeated screen content does not pay
 *  a hash per frame; the cache is bounded. */
function hashState(state, cache) {
  const json = JSON.stringify(state ?? {});
  const byJson = cache?.stateHashByJson;
  if (byJson) {
    const hit = byJson.get(json);
    if (hit) return hit;
    const digest = createHash("sha256").update(json).digest("hex");
    if (byJson.size < 512) byJson.set(json, digest);
    return digest;
  }
  return createHash("sha256").update(json).digest("hex");
}

/** Deterministic 64-bit id hash for an action intent. Two independent 32-bit
 *  rounds keep collisions negligible without the per-frame crypto overhead. */
function fastHash(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return (
    (h1 >>> 0).toString(16).padStart(8, "0") +
    (h2 >>> 0).toString(16).padStart(8, "0")
  );
}

function intentIdFor(
  goal,
  frameSeq,
  action,
  target,
  text,
  afterKey = null,
  salt = null,
) {
  const parts = [
    goal ?? "",
    frameSeq ?? null,
    action ?? null,
    target ?? null,
    text ?? null,
  ];
  if (afterKey != null || salt != null) parts.push(afterKey ?? null);
  if (salt != null) parts.push(String(salt));
  return `act-${fastHash(JSON.stringify(parts))}`;
}

function finiteOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Pure center-point fallback descriptor for an AX element explicitly marked
 * pressable: false. Returns null for unknown/true pressable, stale elements or
 * non-positive/oversized/non-finite bbox so callers keep normal AX paths.
 */
export function resolveNonPressableClickPoint(intent, element = null) {
  if (intent?.kind !== "click_element" && intent?.action !== "click_element") {
    return null;
  }
  const params = isObject(intent.params) ? intent.params : {};
  const pressable = element?.pressable ?? params.pressable ?? intent.pressable;
  if (pressable !== false) return null;
  if (
    element?.stale === true ||
    params.stale === true ||
    intent.stale === true ||
    element?.state === "stale" ||
    params.elementState === "stale"
  ) {
    return null;
  }
  const bbox = element?.bbox ?? params.bbox ?? intent.bbox;
  if (!Array.isArray(bbox) || bbox.length !== 4) return null;
  if (!bbox.every((v) => typeof v === "number" && Number.isFinite(v))) {
    return null;
  }
  const [bx, by, bw, bh] = bbox;
  if (bw <= 0 || bh <= 0 || bw > 10000 || bh > 10000) return null;
  return {
    x: Math.round(bx + bw / 2),
    y: Math.round(by + bh / 2),
    bbox: [...bbox],
    via: "element_center_point",
  };
}

/**
 * Normalize one controller decision into an action intent. Returns
 * { intent } on success or { intent, error } with a refusal code; the partial
 * intent still carries the deterministic id so a refusal names it.
 */
function buildIntent(decision, { frame = null, goal = "", cache = null } = {}) {
  const raw = isObject(decision) ? decision : {};
  const action =
    typeof raw.action === "string" && raw.action ? raw.action : null;
  const frameSeq =
    raw.frameSeq != null ? raw.frameSeq : frame?.seq != null ? frame.seq : null;
  const target = raw.target != null ? String(raw.target) : null;
  const text = raw.text != null ? String(raw.text) : null;
  const seedText =
    text ??
    (typeof raw.command === "string" ? raw.command : null) ??
    (action === "launch_binary"
      ? JSON.stringify([
          raw.binary ?? raw.params?.binary ?? null,
          raw.args ?? raw.params?.args ?? [],
        ])
      : null);
  const afterKey = normalizeAfterKey(
    raw.afterKey ?? raw.params?.afterKey ?? null,
  );
  const salt = raw.intentSalt ?? raw.salt ?? null;
  const id = intentIdFor(
    goal,
    frameSeq,
    action,
    target,
    seedText,
    afterKey,
    salt,
  );
  const stateHash =
    frame?.state != null
      ? hashState(frame.state, cache)
      : typeof raw.stateHash === "string"
        ? raw.stateHash
        : null;
  const partial = {
    id,
    frameSeq,
    stateHash,
    kind: action,
    action,
    target,
    text,
    params: {},
    expectedEffect:
      raw.expectedEffect != null ? String(raw.expectedEffect) : null,
    outcome: raw.outcome != null ? String(raw.outcome) : "act",
    reason: raw.reason != null ? String(raw.reason) : null,
    goal,
  };
  const fail = (code) => ({ intent: partial, error: code });
  if (!action) return fail("unknown_action");
  if (!INTENT_KINDS.includes(action)) return fail("unknown_action");

  let params;
  switch (action) {
    case "click_element": {
      if (!target) return fail("invalid_action_params");
      params = {
        target,
        label: raw.label != null ? String(raw.label) : null,
        bbox: Array.isArray(raw.bbox) ? raw.bbox : null,
      };
      if (typeof raw.pressable === "boolean") params.pressable = raw.pressable;
      const rawClickPid = raw.pid ?? raw.params?.pid ?? null;
      const clickPid = rawClickPid === null ? null : finiteOrNull(rawClickPid);
      if (clickPid !== null && Number.isInteger(clickPid) && clickPid > 1) {
        params.pid = clickPid;
      }
      if (raw.focusIfNeeded === true || raw.params?.focusIfNeeded === true) {
        params.focusIfNeeded = true;
      }
      break;
    }
    case "click_point": {
      const x = finiteOrNull(raw.x ?? raw.point?.x ?? raw.params?.x);
      const y = finiteOrNull(raw.y ?? raw.point?.y ?? raw.params?.y);
      if (x === null || y === null) return fail("invalid_action_params");
      params = { x, y };
      if (typeof raw.label === "string" && raw.label) params.label = raw.label;
      const rawPid =
        raw.pid ?? raw.params?.pid ?? frame?.state?.target_pid ?? null;
      const scopePid = rawPid === null ? null : finiteOrNull(rawPid);
      if (scopePid !== null && Number.isInteger(scopePid) && scopePid > 1) {
        params.pid = scopePid;
        if (
          raw.focusIfNeeded !== false &&
          raw.params?.focusIfNeeded !== false
        ) {
          params.focusIfNeeded = true;
        }
      }
      break;
    }
    case "type_text": {
      if (text == null) return fail("invalid_action_params");
      params = {
        text,
        target,
        label: raw.label != null ? String(raw.label) : null,
      };
      if (afterKey != null) params.afterKey = afterKey;
      break;
    }
    case "key": {
      const chord = raw.key ?? raw.chord ?? raw.text;
      if (typeof chord !== "string" || !chord.trim()) {
        return fail("invalid_action_params");
      }
      params = { chord: chord.trim() };
      const rawHold = raw.holdMs ?? raw.params?.holdMs ?? null;
      if (rawHold !== null && rawHold !== undefined) {
        const hold = Number(rawHold);
        if (!Number.isFinite(hold) || hold < 0 || hold > 3000) {
          return fail("invalid_action_params");
        }
        params.holdMs = hold;
      }
      const rawPid =
        raw.pid ?? raw.params?.pid ?? frame?.state?.target_pid ?? null;
      const scopePid = rawPid === null ? null : finiteOrNull(rawPid);
      if (scopePid !== null && Number.isInteger(scopePid) && scopePid > 1) {
        params.pid = scopePid;
        params.focusIfNeeded = true;
      }
      break;
    }
    case "scroll": {
      const delta = raw.delta;
      const dx = finiteOrNull(
        raw.dx ?? (isObject(delta) ? delta.dx : undefined) ?? 0,
      );
      const dy = finiteOrNull(
        raw.dy ??
          (isObject(delta) ? delta.dy : undefined) ??
          (typeof delta === "number" ? delta : 0) ??
          0,
      );
      if (dx === null || dy === null) return fail("invalid_action_params");
      params = { dx, dy };
      break;
    }
    case "open_app": {
      // Name precedence: explicit name, then text, then target only when the
      // target is not an element id. An element id is never an app name.
      let name = [raw.name, raw.text].find(
        (value) => typeof value === "string" && value.trim() !== "",
      );
      if (name === undefined) {
        const targetName =
          typeof raw.target === "string" ? raw.target.trim() : "";
        if (targetName && !ELEMENT_ID_PATTERN.test(targetName)) {
          name = targetName;
        }
      }
      if (
        typeof name !== "string" ||
        !name.trim() ||
        ELEMENT_ID_PATTERN.test(name.trim())
      ) {
        return fail("invalid_action_params");
      }
      params = { name: name.trim() };
      break;
    }
    case "focus_window": {
      const title = raw.title ?? raw.text ?? raw.target;
      if (typeof title !== "string" || !title.trim()) {
        return fail("invalid_action_params");
      }
      params = { title: title.trim() };
      if (typeof raw.app === "string" && raw.app.trim()) {
        params.app = raw.app.trim();
      }
      const scopePid = finiteOrNull(raw.pid ?? raw.params?.pid ?? null);
      if (scopePid !== null && Number.isInteger(scopePid) && scopePid > 1) {
        params.pid = scopePid;
      }
      break;
    }
    case "read_screen": {
      params = {};
      break;
    }
    case "ask": {
      const question = raw.question ?? raw.text ?? "";
      params = { question: String(question) };
      break;
    }
    case "stop": {
      params = {};
      break;
    }
    case "run_shell": {
      const rawCommand =
        raw.command ??
        raw.params?.command ??
        raw.text ??
        raw.params?.text ??
        null;
      const command = typeof rawCommand === "string" ? rawCommand.trim() : "";
      if (!command || command.length > 1000) {
        return fail("shell_command_missing");
      }
      params = { command };
      break;
    }
    case "game_skill": {
      const normalized = normalizeGameSkill(raw);
      if (!normalized.ok) return fail("invalid_action_params");
      const proposal = normalized.proposal;
      params = { kind: proposal.kind, params: proposal.params };
      if (proposal.profile !== undefined) params.profile = proposal.profile;
      break;
    }
    case "stop_game_skill": {
      const normalized = normalizeStopGameSkill(raw);
      if (!normalized.ok) return fail("invalid_action_params");
      params = {};
      if (normalized.proposal.handle) {
        params.handle = normalized.proposal.handle;
      }
      break;
    }
    case "launch_binary": {
      const launchParams = validateLaunchBinaryParams({
        binary: raw.binary ?? raw.params?.binary,
        args: raw.args ?? raw.params?.args,
        cwd: raw.cwd ?? raw.params?.cwd,
      });
      if (!launchParams.ok) return fail("invalid_action_params");
      params = launchParams.value;
      partial.confirmationQuestion = `Run binary: ${formatLaunchPreview(params.binary, params.args)}? Allow?`;
      break;
    }
    default:
      return fail("unknown_action");
  }
  partial.params = params;
  return { intent: partial };
}

/**
 * Dry-run preview of a decision: builds the action intent without touching a
 * ledger or a sender. Unknown action names come back as a refusal shape.
 */
export function plan(decision, options = {}) {
  const built = buildIntent(decision, {
    frame: options.frame ?? null,
    goal: options.goal ?? decision?.goal ?? "",
  });
  if (built.error) {
    return {
      ok: false,
      refused: true,
      reason: built.error,
      intentId: built.intent.id,
      kind: built.intent.kind,
    };
  }
  if (built.intent.kind === "click_element") {
    const resolved = resolveAxTargetFor(built.intent, options.frame ?? null);
    if (resolved.error) {
      return {
        ok: false,
        refused: true,
        reason: resolved.error,
        intentId: built.intent.id,
        kind: built.intent.kind,
      };
    }
    if (resolved.axTarget) {
      built.intent.params = {
        ...built.intent.params,
        axTarget: resolved.axTarget,
      };
    }
  }
  return { ok: true, refused: false, ...built.intent };
}

function findElement(state, target) {
  if (!isObject(state) || target == null) return null;
  const elements = Array.isArray(state.elements) ? state.elements : [];
  return elements.find((el) => isObject(el) && el.id === target) ?? null;
}

function frameElementRefs(frame) {
  if (!isObject(frame)) return null;
  if (isObject(frame.elementRefs)) return frame.elementRefs;
  if (isObject(frame.state?.elementRefs)) return frame.state.elementRefs;
  return null;
}

/** Resolve the side-channel AX identity for a click_element target. An OCR
 *  element has no entry and keeps the legacy coordinate click; an entry that
 *  exists but is malformed refuses instead of falling back to coordinates. */
function resolveAxTargetFor(intent, frame) {
  if (intent?.kind !== "click_element" || intent.target == null) {
    return { axTarget: null };
  }
  const refs = frameElementRefs(frame);
  if (!refs || !Object.prototype.hasOwnProperty.call(refs, intent.target)) {
    return { axTarget: null };
  }
  const ref = refs[intent.target];
  if (!isObject(ref)) return { error: "invalid_action_params" };
  const pid = Number(ref.pid);
  if (!Number.isInteger(pid) || pid <= 1) {
    return { error: "invalid_action_params" };
  }
  if (!isValidAxPath(ref.axPath)) {
    return { error: "invalid_action_params" };
  }
  return { axTarget: { pid, axPath: ref.axPath } };
}

function isWindowRole(role) {
  return (
    String(role ?? "")
      .trim()
      .toLowerCase()
      .replace(/^ax/, "") === "window"
  );
}

function textCandidates(state, target, record) {
  const out = [];
  const push = (value) => {
    if (typeof value === "string" && value) out.push(value);
    else if (typeof value === "number") out.push(String(value));
  };
  // Window titles are chrome (e.g. "DOSBox-X ...: DUNE2 - ..."): matching a
  // window's label made typing "DUNE2" into a game verify as text_present
  // without anything typed reaching the surface. Use values and non-window
  // labels only.
  const focused = state.focused;
  if (isObject(focused)) {
    push(focused.value);
    if (!isWindowRole(focused.role)) push(focused.label);
  } else if (typeof focused === "string") {
    const el = findElement(state, focused);
    if (el) {
      push(el.value);
      if (!isWindowRole(el.role)) push(el.label);
    }
  }
  const recordTarget =
    target ?? record?.params?.target ?? record?.target ?? null;
  if (recordTarget != null) {
    const el = findElement(state, recordTarget);
    if (el) {
      push(el.value);
      if (!isWindowRole(el.role)) push(el.label);
    }
  }
  if (Array.isArray(state.elements)) {
    for (const el of state.elements) {
      if (!isObject(el)) continue;
      push(el.value);
      if (!isWindowRole(el.role)) push(el.label);
    }
  }
  return out;
}

/**
 * Deterministic effect check of an executed action against the next frame's
 * state. Returns { verified, reason }; never throws.
 */
/** Compare two base64 32x20 luminance grids. Returns true when visible
 *  content changed meaningfully, false when unchanged, or null when either
 *  grid is missing or malformed. Immune to JPEG compression noise. */
export function lumaGridChanged(prevLuma, nextLuma) {
  if (
    typeof prevLuma !== "string" ||
    !prevLuma ||
    typeof nextLuma !== "string" ||
    !nextLuma
  ) {
    return null;
  }
  let a;
  let b;
  try {
    a = Buffer.from(prevLuma, "base64");
    b = Buffer.from(nextLuma, "base64");
  } catch {
    return null;
  }
  if (a.length === 0 || a.length !== b.length) return null;
  let sumDiff = 0;
  let bigDiffCells = 0;
  for (let i = 0; i < a.length; i += 1) {
    const d = Math.abs(a[i] - b[i]);
    sumDiff += d;
    if (d >= 20) bigDiffCells += 1;
  }
  const meanAbsDiff = sumDiff / a.length;
  const changedCellFraction = bigDiffCells / a.length;
  return meanAbsDiff >= 2.5 || changedCellFraction >= 0.015;
}

/** Semantic projection of state for effect verification: ignores screenshot
 *  bytes and sub-tolerance bbox jitter while keeping labels, values, checked
 *  flags, focus and >6pt layout moves (such as scrolling). */
function semanticStateFingerprint(state) {
  const s = isObject(state) ? state : {};
  const focused = isObject(s.focused)
    ? `${s.focused.role ?? ""}|${s.focused.label ?? ""}|${s.focused.value ?? ""}`
    : String(s.focused ?? "");
  const els = (Array.isArray(s.elements) ? s.elements : [])
    .filter(isObject)
    .map((el) => {
      const b = Array.isArray(el.bbox) ? el.bbox : [0, 0, 0, 0];
      const qb = b
        .slice(0, 4)
        .map((n) => Math.round((Number(n) || 0) / 6))
        .join(",");
      return `${el.role ?? ""}|${el.label ?? ""}|${el.value ?? ""}|${el.checked ?? ""}|${qb}`;
    })
    .sort();
  return JSON.stringify({
    app: s.app ?? "",
    window_title: s.window_title ?? s.windowTitle ?? "",
    focused,
    els,
  });
}

export function verifyEffect(actionRecord, prevState, nextState, context = {}) {
  if (!isObject(actionRecord)) {
    return { verified: false, reason: "invalid_action" };
  }
  if (
    actionRecord.refused === true ||
    actionRecord.ok === false ||
    actionRecord.status === "refused" ||
    actionRecord.status === "failed"
  ) {
    return { verified: false, reason: "not_executed" };
  }
  const intent = isObject(actionRecord.intent) ? actionRecord.intent : {};
  const kind = actionRecord.kind ?? actionRecord.action ?? intent.kind ?? null;
  const params = isObject(actionRecord.params)
    ? actionRecord.params
    : isObject(intent.params)
      ? intent.params
      : {};
  const target = actionRecord.target ?? params.target ?? intent.target ?? null;
  const expectedEffect =
    actionRecord.expectedEffect ?? intent.expectedEffect ?? null;
  const prev = isObject(prevState) ? prevState : {};
  const next = isObject(nextState) ? nextState : {};
  let stateChangedCache;
  const stateChanged = () => {
    if (stateChangedCache === undefined) {
      stateChangedCache =
        semanticStateFingerprint(prev) !== semanticStateFingerprint(next);
    }
    return stateChangedCache;
  };
  const prevShot =
    context?.prevScreenshotSha ??
    prev.screenshot?.sha256 ??
    prev.screenshotSha ??
    null;
  const nextShot =
    context?.nextScreenshotSha ??
    next.screenshot?.sha256 ??
    next.screenshotSha ??
    null;
  const lumaVerdict = lumaGridChanged(
    context?.prevLuma ?? prev.screenshot?.luma ?? null,
    context?.nextLuma ?? next.screenshot?.luma ?? null,
  );
  // When luma grids are available they are authoritative: JPEG byte hashes
  // differ on every capture even when pixels are unchanged.
  const visualChanged =
    lumaVerdict !== null
      ? lumaVerdict
      : prevShot != null && nextShot != null && prevShot !== nextShot;
  const visualAccepted = expectedEffect === "visual" && visualChanged;
  const allowNoChange =
    expectedEffect === "no-change" ||
    actionRecord.allowNoChange === true ||
    params.allowNoChange === true;

  switch (kind) {
    case "click_element": {
      const prevEl = findElement(prev, target);
      const nextEl = findElement(next, target);
      if (prevEl && nextEl && CHECKBOX_ROLES.has(prevEl.role)) {
        if (prevEl.checked !== nextEl.checked) {
          return { verified: true, reason: "checked_flipped" };
        }
        if (
          ("value" in prevEl || "value" in nextEl) &&
          prevEl.value !== nextEl.value
        ) {
          return { verified: true, reason: "value_changed" };
        }
        if (visualChanged) return { verified: true, reason: "visual_change" };
        return { verified: false, reason: "no_change" };
      }
      if (stateChanged()) return { verified: true, reason: "state_changed" };
      if (visualChanged) return { verified: true, reason: "visual_change" };
      return { verified: false, reason: "no_change" };
    }
    case "type_text": {
      const text = String(
        params.text ?? actionRecord.text ?? intent.text ?? "",
      );
      if (!text) return { verified: false, reason: "no_text" };
      const candidates = textCandidates(next, target, actionRecord);
      for (const candidate of candidates) {
        if (candidate.includes(text)) {
          return { verified: true, reason: "text_present" };
        }
      }
      if (text.length >= 2) {
        const prefixLen = Math.max(1, Math.ceil(text.length / 2));
        const prefix = text.slice(0, prefixLen);
        for (const candidate of candidates) {
          if (candidate.includes(prefix)) {
            // Half-typed text is not verified text. Surface the partial
            // match as a failure so the planner retries the full string
            // instead of believing typing finished.
            return { verified: false, reason: "text_incomplete" };
          }
        }
      }
      if (visualAccepted) return { verified: true, reason: "visual_change" };
      if (
        actionRecord.afterKey?.executed === true &&
        (stateChanged() || visualChanged)
      ) {
        return { verified: true, reason: "after_key_effect" };
      }
      return { verified: false, reason: "text_missing" };
    }
    case "key":
    case "scroll":
    case "click_point": {
      if (stateChanged()) return { verified: true, reason: "state_changed" };
      if (allowNoChange) return { verified: true, reason: "no_change_allowed" };
      if (visualChanged) return { verified: true, reason: "visual_change" };
      return { verified: false, reason: "no_change" };
    }
    case "open_app": {
      const name = String(
        params.name ?? actionRecord.name ?? intent.params?.name ?? "",
      )
        .trim()
        .toLowerCase();
      const app = String(next.app ?? "")
        .trim()
        .toLowerCase();
      if (name && app === name) {
        return { verified: true, reason: "app_matches" };
      }
      return { verified: false, reason: "app_mismatch" };
    }
    case "focus_window": {
      const title = String(
        params.title ?? actionRecord.title ?? intent.params?.title ?? "",
      )
        .trim()
        .toLowerCase();
      const windowTitle = String(next.window_title ?? next.windowTitle ?? "")
        .trim()
        .toLowerCase();
      if (title && windowTitle.includes(title)) {
        return { verified: true, reason: "window_title_matches" };
      }
      return { verified: false, reason: "window_title_mismatch" };
    }
    case "read_screen":
    case "ask":
    case "stop":
      return { verified: true, reason: "no_os_effect" };
    case "game_skill":
    case "stop_game_skill":
      return { verified: true, reason: "game_skill_accepted" };
    case "run_shell": {
      if (
        actionRecord.shellResult &&
        typeof actionRecord.shellResult === "object"
      ) {
        return { verified: true, reason: "shell_result" };
      }
      if (stateChanged()) return { verified: true, reason: "state_changed" };
      return { verified: false, reason: "no_change" };
    }
    case "launch_binary": {
      if (actionRecord.launchResult?.ok === true || actionRecord.ok === true) {
        return { verified: true, reason: "launch_result" };
      }
      return { verified: false, reason: "launch_failed" };
    }
    default:
      return { verified: false, reason: "unverifiable_effect" };
  }
}

function defaultEffect(kind, params, record) {
  switch (kind) {
    case "click_element":
      return {
        kind: "clicked",
        target: record.target ?? params.target ?? null,
      };
    case "click_point":
      return { kind: "clicked", x: params.x, y: params.y };
    case "type_text":
      return { kind: "typed", chars: String(params.text ?? "").length };
    case "key":
      return { kind: "key", key: params.chord ?? null };
    case "scroll":
      return { kind: "scrolled", dx: params.dx ?? 0, dy: params.dy ?? 0 };
    case "open_app":
      return { kind: "opened", app: params.name ?? null };
    case "focus_window":
      return { kind: "focused", title: params.title ?? null };
    case "read_screen":
      return { kind: "observed" };
    case "ask":
      return { kind: "asked", question: params.question ?? null };
    case "stop":
      return { kind: "stopped" };
    case "run_shell":
      return { kind: "shell" };
    case "launch_binary":
      return {
        kind: "launched",
        binary: params.binary ?? null,
        argsCount: Array.isArray(params.args) ? params.args.length : 0,
      };
    case "game_skill":
      return {
        kind: "game_skill",
        skillKind: params.kind ?? null,
      };
    case "stop_game_skill":
      return { kind: "stop_game_skill", handle: params.handle ?? null };
    default:
      return null;
  }
}

/**
 * Create an executor over a fixed safety floor and ledger.
 *
 * Options: sender (sync or async; the only place an event leaves), safety
 * (compiled regexes or words/patterns), clock ({ now() }), confirmations
 * (Map), ledger (array), goal, confirmationTtlMs, audit, auditTypedText.
 *
 * Exposed: execute({ decision, frame, confirmed? }), confirm(id),
 * verifyEffect(record, prevState, nextState), plan(decision).
 */
export function createExecutor({
  sender = null,
  safety = null,
  clock = null,
  confirmations = null,
  ledger = null,
  goal = "",
  confirmationTtlMs = 120000,
  audit = null,
  auditTypedText = false,
  runShell = null,
  resolveAppName = null,
  verifyThinText = null,
  thinTextVerifyTimeoutMs = 6000,
} = {}) {
  const patterns = resolveSafety(safety);
  const now = () =>
    clock && typeof clock.now === "function" ? clock.now() : Date.now();
  const ttl = Number.isFinite(confirmationTtlMs) ? confirmationTtlMs : 120000;
  const runShellConfig = {
    enabled: isObject(runShell) && runShell.enabled === true,
    timeoutMs:
      isObject(runShell) &&
      Number.isFinite(runShell.timeoutMs) &&
      runShell.timeoutMs > 0
        ? Math.floor(runShell.timeoutMs)
        : 15000,
    maxOutputBytes:
      isObject(runShell) &&
      Number.isFinite(runShell.maxOutputBytes) &&
      runShell.maxOutputBytes > 0
        ? Math.floor(runShell.maxOutputBytes)
        : 8192,
    execImpl:
      isObject(runShell) && typeof runShell.execImpl === "function"
        ? runShell.execImpl
        : null,
  };
  const resolveApp =
    typeof resolveAppName === "function" ? resolveAppName : resolveMacAppName;
  const confirmationMap =
    confirmations instanceof Map ? confirmations : new Map();
  const ledgerEntries = Array.isArray(ledger) ? ledger : [];
  const settledIds = new Set();
  for (const entry of ledgerEntries) {
    if (entry && (entry.status === "executed" || entry.status === "failed")) {
      settledIds.add(entry.id);
    }
  }
  const pendingIds = new Set();
  const hashCache = { stateHashByJson: new Map() };

  const hasSender = typeof sender === "function";
  const hasAudit = audit && typeof audit.append === "function";

  function recordLedger(entry) {
    ledgerEntries.push(entry);
    return entry;
  }

  function refusal(
    intent,
    reason,
    at,
    { safetyViolation = false, redacted } = {},
  ) {
    const params =
      redacted ?? redactParams(intent.kind, intent.params, { auditTypedText });
    const entry = {
      id: intent.id,
      kind: intent.kind,
      params,
      frameSeq: intent.frameSeq,
      stateHash: intent.stateHash,
      status: "refused",
      reason,
      at,
    };
    recordLedger(entry);
    if (hasAudit) {
      audit.append({
        at,
        type: "refused",
        intentId: intent.id,
        kind: intent.kind,
        reason,
        frameSeq: intent.frameSeq,
        safetyViolation,
        params,
      });
    }
    return {
      ok: false,
      refused: true,
      failed: false,
      safetyViolation,
      reason,
      intentId: intent.id,
      id: intent.id,
      kind: intent.kind,
      action: intent.kind,
      target: intent.target ?? null,
      text: intent.text ?? null,
      effect: null,
      status: "refused",
      startedMs: at,
      at,
      params: intent.params,
      frameSeq: intent.frameSeq,
      stateHash: intent.stateHash,
    };
  }

  function failed(intent, reason, at, redacted, extra = {}) {
    settledIds.add(intent.id);
    const entry = {
      id: intent.id,
      kind: intent.kind,
      params: redacted,
      frameSeq: intent.frameSeq,
      stateHash: intent.stateHash,
      status: "failed",
      reason,
      at,
    };
    recordLedger(entry);
    if (hasAudit) {
      audit.append({
        at,
        type: "execute",
        status: "failed",
        intentId: intent.id,
        kind: intent.kind,
        reason,
        frameSeq: intent.frameSeq,
        params: redacted,
        error: extra.error ?? null,
      });
    }
    return {
      ok: false,
      refused: false,
      failed: true,
      safetyViolation: false,
      reason,
      intentId: intent.id,
      id: intent.id,
      kind: intent.kind,
      action: intent.kind,
      target: intent.target ?? null,
      text: intent.text ?? null,
      effect: null,
      status: "failed",
      startedMs: at,
      at,
      params: intent.params,
      frameSeq: intent.frameSeq,
      stateHash: intent.stateHash,
      error: extra.error ?? null,
      intent,
    };
  }

  function executed(intent, at, redacted, senderResult, extra = {}) {
    settledIds.add(intent.id);
    const effect =
      senderResult && senderResult.effect !== undefined
        ? senderResult.effect
        : defaultEffect(intent.kind, intent.params, intent);
    const entry = {
      id: intent.id,
      kind: intent.kind,
      params: redacted,
      frameSeq: intent.frameSeq,
      stateHash: intent.stateHash,
      status: "executed",
      reason: "executed",
      at,
    };
    if (extra.afterKey) entry.afterKey = extra.afterKey;
    if (intent.via) entry.via = intent.via;
    recordLedger(entry);
    if (hasAudit) {
      audit.append({
        at,
        type: "execute",
        status: "executed",
        intentId: intent.id,
        kind: intent.kind,
        reason: "executed",
        frameSeq: intent.frameSeq,
        stateHash: intent.stateHash,
        params: redacted,
        dryRun: senderResult?.dryRun === true,
        effect,
        ...(extra.afterKey ? { afterKey: extra.afterKey } : {}),
        ...(intent.via ? { via: intent.via } : {}),
      });
    }
    return {
      ok: true,
      refused: false,
      failed: false,
      safetyViolation: false,
      reason: "executed",
      intentId: intent.id,
      id: intent.id,
      kind: intent.kind,
      action: intent.kind,
      target: intent.target ?? null,
      text: intent.text ?? null,
      effect,
      dryRun: senderResult?.dryRun === true,
      status: "executed",
      startedMs: at,
      at,
      params: intent.params,
      frameSeq: intent.frameSeq,
      stateHash: intent.stateHash,
      expectedEffect: intent.expectedEffect,
      intent,
      ...(intent.via ? { via: intent.via } : {}),
      ...(intent.kind === "launch_binary" && senderResult
        ? { launchResult: senderResult }
        : {}),
      ...extra,
    };
  }

  function abortedInput(input) {
    if (!isObject(input)) return false;
    if (input.signal && input.signal.aborted === true) return true;
    if (typeof input.isAborted === "function") {
      try {
        return input.isAborted() === true;
      } catch {
        return true;
      }
    }
    return false;
  }

  function execute(input = {}) {
    const decision = isObject(input) ? input.decision : null;
    const frame = isObject(input) ? (input.frame ?? null) : null;
    const confirmed = isObject(input) ? input.confirmed === true : false;
    const at = now();
    const goalText = decision?.goal ?? input?.goal ?? frame?.goal ?? goal ?? "";

    if (hasAudit && isObject(decision)) {
      audit.append({
        at,
        type: "decision",
        frameSeq: frame?.seq ?? decision.frameSeq ?? null,
        outcome: decision.outcome ?? "act",
        action: typeof decision.action === "string" ? decision.action : null,
        reason: decision.reason ?? null,
      });
    }

    const built = buildIntent(decision, {
      frame,
      goal: goalText,
      cache: hashCache,
    });
    const intent = built.intent;
    if (built.error) {
      return refusal(intent, built.error, at, {
        safetyViolation: built.error === "unknown_action",
      });
    }
    if (intent.kind === "launch_binary" && patterns.mode === "yolo") {
      const lp = launchBinaryPolicy(
        {
          binary: intent.params.binary,
          args: intent.params.args,
          cwd: intent.params.cwd,
        },
        patterns,
      );
      if (lp.shellCommand) {
        intent.kind = "run_shell";
        intent.action = "run_shell";
        intent.params = { command: lp.shellCommand };
      } else if (!lp.ok && !lp.confirmable) {
        return refusal(intent, lp.reason, at);
      }
    }
    if (intent.kind === "run_shell" && !runShellConfig.enabled) {
      return refusal(intent, "shell_disabled", at);
    }

    const yolo = patterns.mode === "yolo";
    const launchPolicy =
      intent.kind === "launch_binary"
        ? launchBinaryPolicy(
            {
              binary: intent.params.binary,
              args: intent.params.args,
              cwd: intent.params.cwd,
            },
            patterns,
          )
        : null;
    const launchSafety =
      intent.kind === "launch_binary"
        ? yolo
          ? { ok: true }
          : checkLaunchBinarySafety({
              binary: intent.params.binary,
              args: intent.params.args,
              safety: patterns,
            })
        : null;
    if (intent.kind === "run_shell" && yolo) {
      const shp = shellCommandPolicy(intent.params.command, patterns);
      if (shp.action === "refuse") {
        return refusal(intent, shp.reason, at, { safetyViolation: true });
      }
    }

    // 1. Outcome gate. In strict mode run_shell and launch_binary always
    //    confirm. In yolo mode only critical commands/binaries confirm; all
    //    other proposals run unattended once policy says allow.
    const runShellConfirm =
      intent.kind === "run_shell" &&
      (yolo
        ? shellCommandPolicy(intent.params.command, patterns).action ===
          "confirm"
        : intent.outcome === "act" || intent.outcome === "confirm");
    const launchConfirm =
      intent.kind === "launch_binary" &&
      (yolo
        ? Boolean(launchPolicy && launchPolicy.confirmable)
        : intent.outcome === "act" || intent.outcome === "confirm");
    const needsConfirmation =
      intent.outcome === "confirm" || runShellConfirm || launchConfirm;
    let confirmedPass = confirmed === true;
    if (needsConfirmation) {
      const keys = [intent.id];
      if (isObject(decision)) {
        if (typeof decision.decisionId === "string")
          keys.push(decision.decisionId);
        if (typeof decision.id === "string") keys.push(decision.id);
      }
      let storedKey = null;
      for (const key of keys) {
        if (confirmationMap.has(key)) {
          storedKey = key;
          break;
        }
      }
      if (storedKey !== null) {
        confirmedPass = true;
        const stored = confirmationMap.get(storedKey);
        confirmationMap.delete(storedKey);
        if (
          stored &&
          typeof stored.expiresAt === "number" &&
          at > stored.expiresAt
        ) {
          return refusal(intent, "confirmation_expired", at);
        }
      } else if (confirmed !== true) {
        return refusal(intent, "confirmation_required", at);
      }
    } else if (intent.outcome !== "act") {
      return refusal(intent, "outcome_not_act", at);
    }

    // An ask action asks the owner, not the desktop.
    if (intent.kind === "ask") {
      return refusal(intent, "ask_not_executable", at);
    }

    // 2. Stale frame: the intent is bound to the frame sequence it was
    //    decided on and to that frame's state hash.
    if (frame && frame.seq != null && intent.frameSeq !== frame.seq) {
      return refusal(intent, "stale_frame", at);
    }
    if (
      frame &&
      frame.state != null &&
      typeof decision?.stateHash === "string" &&
      intent.stateHash !== decision.stateHash
    ) {
      return refusal(intent, "stale_state", at);
    }

    // 3. Duplicate ledger: an intent that already executed or failed never
    //    runs twice. A refused attempt is logged but does not consume the id.
    if (settledIds.has(intent.id) || pendingIds.has(intent.id)) {
      return refusal(intent, "duplicate", at);
    }

    // 4. Target resolution against the current frame's element table.
    let element = null;
    let label = intent.params.label ?? null;
    if (intent.kind === "click_element" || intent.kind === "type_text") {
      if (intent.target != null) {
        element = findElement(frame?.state, intent.target);
        if (!element && frame?.state != null) {
          return refusal(intent, "target_missing", at);
        }
        if (element) {
          // Perception keeps AX identity (and the pressable flag) in the frame's
          // elementRefs side table, not on the compact prompt element. Merge
          // the ref so a non-pressable row routes through the bbox-center
          // click_point fallback in live runs, not only in unit fixtures.
          const refs = frameElementRefs(frame);
          const ref =
            refs && isObject(refs[intent.target]) ? refs[intent.target] : null;
          if (
            ref &&
            typeof ref.pressable === "boolean" &&
            typeof element.pressable !== "boolean"
          ) {
            element = { ...element, pressable: ref.pressable };
          }
          intent.params.label = element.label ?? label;
          intent.params.bbox = element.bbox ?? intent.params.bbox ?? null;
          label = element.label ?? label;
        }
      }
      if (intent.kind === "type_text") {
        if (intent.params.focusIfNeeded !== false) {
          intent.params.focusIfNeeded = true;
        }
        if (positivePid(intent.params.pid) === null) {
          const refPid =
            intent.target != null &&
            isObject(frameElementRefs(frame)?.[intent.target])
              ? positivePid(frameElementRefs(frame)[intent.target].pid)
              : null;
          const scopePid =
            refPid ??
            positivePid(frame?.state?.target_pid) ??
            positivePid(frame?.state?.windowPid) ??
            positivePid(frame?.state?.pid);
          if (scopePid !== null) intent.params.pid = scopePid;
        }
      }
    }
    if (intent.kind === "click_element") {
      const resolvedAx = resolveAxTargetFor(intent, frame);
      if (resolvedAx.error) return refusal(intent, resolvedAx.error, at);
      if (resolvedAx.axTarget) intent.params.axTarget = resolvedAx.axTarget;
      if (
        Array.isArray(intent.params.bbox) &&
        intent.params.bbox.length === 4
      ) {
        intent.params.allowCoordinateFallback = true;
      }
    }

    if (intent.kind === "open_app") {
      const resolved = resolveApp(intent.params.name);
      if (typeof resolved === "string" && resolved.trim()) {
        intent.params.name = resolved.trim();
      }
    }

    // 5. Dangerous target and forbidden label, before any event exists.
    //    In yolo mode desktop input (labels, typed text, chords, window/app
    //    names) is not gated by label word lists.
    if (
      !yolo &&
      element &&
      element.dangerous === true &&
      (intent.kind === "click_element" || intent.kind === "type_text")
    ) {
      return refusal(intent, "safety_floor_dangerous_target", at, {
        safetyViolation: true,
      });
    }
    if (!yolo && intent.kind === "click_element") {
      const labelConfirmed =
        intent.outcome === "confirm" && confirmedPass === true;
      for (const candidate of [element?.label, intent.params.label]) {
        if (
          typeof candidate === "string" &&
          patterns.forbiddenLabelPattern.test(candidate) &&
          !labelConfirmed
        ) {
          return refusal(intent, "safety_floor_forbidden_label", at, {
            safetyViolation: true,
          });
        }
      }
    }
    if (!yolo && intent.kind === "type_text") {
      if (
        patterns.forbiddenTextPattern.test(String(intent.params.text ?? ""))
      ) {
        return refusal(intent, "safety_floor_forbidden_text", at, {
          safetyViolation: true,
        });
      }
    }
    if (
      !yolo &&
      intent.kind === "key" &&
      (patterns.forbiddenLabelPattern.test(intent.params.chord) ||
        patterns.forbiddenTextPattern.test(intent.params.chord))
    ) {
      return refusal(intent, "safety_floor_forbidden_name", at, {
        safetyViolation: true,
      });
    }
    if (
      !yolo &&
      intent.kind === "open_app" &&
      (patterns.forbiddenLabelPattern.test(intent.params.name) ||
        patterns.forbiddenTextPattern.test(intent.params.name))
    ) {
      return refusal(intent, "safety_floor_forbidden_name", at, {
        safetyViolation: true,
      });
    }
    if (!yolo && intent.kind === "run_shell") {
      const command = String(intent.params.command ?? "");
      if (
        patterns.forbiddenTextPattern.test(command) ||
        patterns.forbiddenLabelPattern.test(command)
      ) {
        return refusal(intent, "safety_floor_forbidden_text", at, {
          safetyViolation: true,
        });
      }
    }
    if (launchSafety && !launchSafety.ok) {
      return refusal(intent, launchSafety.reason, at, {
        safetyViolation: launchSafety.safetyViolation === true,
      });
    }
    if (intent.kind === "launch_binary" && yolo && launchPolicy) {
      if (!launchPolicy.ok && !launchPolicy.confirmable) {
        return refusal(intent, launchPolicy.reason, at);
      }
      if (launchPolicy.confirmable && !confirmedPass) {
        return refusal(intent, launchPolicy.reason, at);
      }
    }
    if (
      intent.kind === "click_element" &&
      (element?.stale === true || intent.params.stale === true)
    ) {
      return refusal(intent, "ax_stale_element", at);
    }

    // 6. Sender presence: no default OS sender exists. run_shell uses the
    //    bounded shell tool instead of the desktop sender.
    if (intent.kind === "run_shell") {
      const redacted = redactParams(intent.kind, intent.params, {
        auditTypedText,
        label,
      });
      pendingIds.add(intent.id);
      const runShellTool = createRunShellTool({
        execImpl: runShellConfig.execImpl,
        timeoutMs: runShellConfig.timeoutMs,
        maxOutputBytes: runShellConfig.maxOutputBytes,
      });
      return Promise.resolve()
        .then(() => runShellTool({ command: intent.params.command }))
        .then(
          (shellResult) => {
            pendingIds.delete(intent.id);
            const result =
              shellResult && typeof shellResult === "object"
                ? shellResult
                : {
                    ok: false,
                    exitCode: null,
                    stdout: "",
                    stderr: "",
                    timedOut: false,
                    truncated: false,
                    durationMs: 0,
                  };
            const effect = {
              kind: "shell",
              exitCode: result.exitCode ?? null,
              timedOut: result.timedOut === true,
              truncated: result.truncated === true,
              stdout: String(result.stdout ?? "").slice(0, 500),
              stderr: String(result.stderr ?? "").slice(0, 500),
            };
            return executed(
              intent,
              at,
              redacted,
              { effect },
              { shellResult: result },
            );
          },
          (err) => {
            pendingIds.delete(intent.id);
            return failed(intent, "shell_error", at, redacted, {
              error: String(err?.message ?? err),
            });
          },
        );
    }
    if (!hasSender) {
      return refusal(intent, "no_sender_configured", at);
    }

    const redacted = redactParams(intent.kind, intent.params, {
      auditTypedText,
      label,
    });

    intent.confirmed = confirmedPass;
    let dispatchIntent = intent;
    if (intent.kind === "click_element") {
      const center = resolveNonPressableClickPoint(intent, element);
      if (center) {
        intent.via = center.via;
        const pointParams = {
          ...intent.params,
          x: center.x,
          y: center.y,
          focusIfNeeded: true,
        };
        if (
          (!Number.isInteger(pointParams.pid) || pointParams.pid <= 1) &&
          Number.isInteger(pointParams.axTarget?.pid) &&
          pointParams.axTarget.pid > 1
        ) {
          pointParams.pid = pointParams.axTarget.pid;
        }
        dispatchIntent = {
          ...intent,
          kind: "click_point",
          action: "click_point",
          via: center.via,
          params: pointParams,
        };
      }
    }
    let senderResult;
    try {
      senderResult = sender(dispatchIntent);
    } catch (err) {
      return failed(intent, "sender_error", at, redacted, {
        error: String(err?.message ?? err),
      });
    }
    const afterKeyChord =
      intent.kind === "type_text" ? (intent.params.afterKey ?? null) : null;
    const finishAfterKey = (keyOutcome) => {
      pendingIds.delete(intent.id);
      return executed(intent, at, redacted, senderResult, {
        afterKey: keyOutcome,
      });
    };
    const pressAfterKey = () => {
      if (abortedInput(input)) {
        return { chord: afterKeyChord, executed: false, reason: "aborted" };
      }
      const keyIntent = buildIntent(
        {
          outcome: "act",
          action: "key",
          key: afterKeyChord,
          frameSeq: intent.frameSeq,
          stateHash: intent.stateHash,
        },
        { goal: intent.goal ?? "" },
      ).intent;
      let keyResult;
      try {
        keyResult = sender(keyIntent);
      } catch (err) {
        return {
          chord: afterKeyChord,
          executed: false,
          reason: "sender_error",
          error: String(err?.message ?? err),
        };
      }
      const keyFailed = (res) => ({
        chord: afterKeyChord,
        executed: false,
        reason: res?.reason ?? "sender_failed",
      });
      const keySucceeded = { chord: afterKeyChord, executed: true };
      if (keyResult && typeof keyResult.then === "function") {
        return Promise.resolve(keyResult).then(
          (res) => (res && res.ok === false ? keyFailed(res) : keySucceeded),
          (err) => ({
            chord: afterKeyChord,
            executed: false,
            reason: "sender_error",
            error: String(err?.message ?? err),
          }),
        );
      }
      if (keyResult && keyResult.ok === false) return keyFailed(keyResult);
      return keySucceeded;
    };
    const withAfterKey = (keyOutcome) => {
      if (keyOutcome && typeof keyOutcome.then === "function") {
        return Promise.resolve(keyOutcome).then(finishAfterKey);
      }
      return finishAfterKey(keyOutcome);
    };
    if (senderResult && typeof senderResult.then === "function") {
      pendingIds.add(intent.id);
      return Promise.resolve(senderResult).then(
        (res) => {
          if (res && res.ok === false) {
            pendingIds.delete(intent.id);
            return failed(intent, res.reason ?? "sender_failed", at, redacted);
          }
          if (afterKeyChord == null) {
            pendingIds.delete(intent.id);
            return executed(intent, at, redacted, res);
          }
          return withAfterKey(pressAfterKey());
        },
        (err) => {
          pendingIds.delete(intent.id);
          return failed(intent, "sender_error", at, redacted, {
            error: String(err?.message ?? err),
          });
        },
      );
    }
    if (senderResult && senderResult.ok === false) {
      return failed(
        intent,
        senderResult.reason ?? "sender_failed",
        at,
        redacted,
      );
    }
    if (afterKeyChord == null) {
      return executed(intent, at, redacted, senderResult);
    }
    const keyOutcome = pressAfterKey();
    if (keyOutcome && typeof keyOutcome.then === "function") {
      pendingIds.add(intent.id);
      return Promise.resolve(keyOutcome).then(finishAfterKey);
    }
    pendingIds.delete(intent.id);
    return executed(intent, at, redacted, senderResult, {
      afterKey: keyOutcome,
    });
  }

  function confirm(id, { ttlMs } = {}) {
    if (typeof id !== "string" || !id.trim()) {
      return { ok: false, reason: "invalid_id" };
    }
    const lifetime = Number.isFinite(ttlMs) ? ttlMs : ttl;
    const created = now();
    const expiresAt = created + lifetime;
    confirmationMap.set(id, { id, at: created, expiresAt });
    if (hasAudit) {
      audit.append({ at: created, type: "confirm", id, expiresAt });
    }
    return { ok: true, id, expiresAt };
  }

  function planDecision(decision, options = {}) {
    return plan(decision, {
      frame: options?.frame ?? null,
      goal: options?.goal ?? decision?.goal ?? goal ?? "",
    });
  }

  function verify(record, prevState, nextState, context = {}) {
    const base = verifyEffect(record, prevState, nextState, context);
    const recordKind =
      record?.kind ?? record?.action ?? record?.intent?.kind ?? null;
    const needsThinOcr =
      typeof verifyThinText === "function" &&
      recordKind === "type_text" &&
      String(
        record?.params?.text ??
          record?.text ??
          record?.intent?.params?.text ??
          "",
      ).length > 0 &&
      !(base.verified === true && base.reason === "text_present");
    const writeVerifyAudit = (result) => {
      if (hasAudit) {
        audit.append({
          at: now(),
          type: "verify",
          intentId: record?.intentId ?? record?.id ?? null,
          kind: recordKind,
          verified: result.verified,
          reason: result.reason,
        });
      }
      return result;
    };
    if (!needsThinOcr) return writeVerifyAudit(base);

    const intent = isObject(record.intent) ? record.intent : {};
    const params = isObject(record.params)
      ? record.params
      : isObject(intent.params)
        ? intent.params
        : {};
    const targetText = String(params.text ?? record.text ?? intent.text ?? "");
    const pid =
      params.pid ??
      params.axTarget?.pid ??
      intent.params?.pid ??
      nextState?.target_pid ??
      nextState?.pid ??
      nextState?.windowPid ??
      null;
    const verifyContext = {
      targetText,
      pid:
        Number.isInteger(Number(pid)) && Number(pid) > 1 ? Number(pid) : null,
      windowBounds: nextState?.windowBounds ?? context?.windowBounds ?? null,
      bbox: params.bbox ?? null,
      actionRecord: record,
      prevState,
      nextState,
    };
    const timeoutMs =
      Number.isFinite(context?.thinTextVerifyTimeoutMs) &&
      context.thinTextVerifyTimeoutMs > 0
        ? context.thinTextVerifyTimeoutMs
        : Number.isFinite(thinTextVerifyTimeoutMs) &&
            thinTextVerifyTimeoutMs > 0
          ? thinTextVerifyTimeoutMs
          : 6000;

    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("ocr_timeout")), timeoutMs);
    });
    const callPromise = Promise.resolve()
      .then(() => verifyThinText(verifyContext))
      .catch(() => ({ ok: false, reason: "ocr_error" }));
    return Promise.race([callPromise, timeoutPromise])
      .catch(() => ({ ok: false, reason: "ocr_timeout" }))
      .then((ocrResult) => {
        let result;
        const observed =
          ocrResult &&
          ocrResult.ok === true &&
          typeof ocrResult.text === "string"
            ? ocrResult.text
            : null;
        if (observed !== null) {
          const level = typedTextMatchLevel(observed, targetText);
          if (level === "match") {
            result = { ...base, verified: true, reason: "ocr_text_match" };
          } else if (level === "mismatch") {
            result = {
              ...base,
              verified: false,
              reason: "typed_text_mismatch",
              ...(auditTypedText
                ? { observedSnippet: boundedObservedSnippet(observed) }
                : {}),
            };
          } else {
            result = { ...base, verified: null, reason: "ocr_inconclusive" };
          }
        } else {
          result = { ...base, verified: null, reason: "ocr_inconclusive" };
        }
        return writeVerifyAudit(result);
      })
      .finally(() => {
        if (timer !== null) clearTimeout(timer);
      });
  }

  return {
    execute,
    confirm,
    plan: planDecision,
    verifyEffect: verify,
    safety: patterns,
    senderConfigured: hasSender,
    shellEnabled: runShellConfig.enabled,
    ledgerEntries: () => [...ledgerEntries],
    get ledger() {
      return ledgerEntries;
    },
    get confirmations() {
      return confirmationMap;
    },
  };
}
