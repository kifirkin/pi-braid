// Pure folding helpers for the Skydive Cockpit realtime surface. The daemon
// hub keeps a bounded ring of normalized desk events and these functions
// derive the mission tree, action cards and telemetry from that ring without
// inventing state: when a run is idle the snapshot says idle, and when a step
// has no verification event it stays running or unverified rather than guessed.

export const MAX_DESK_EVENTS = 500;
export const SNAPSHOT_EVENT_LIMIT = 200;
export const MAX_ACTION_POINTS = 100;

export const DESK_EVENT_TYPES = new Set([
  "run.started",
  "run.queued",
  "run.paused",
  "run.resumed",
  "run.stopped",
  "run.settled",
  "run.interrupted",
  "run.phase",
  "confirm.requested",
  "confirm.resolved",
  "confirm.expired",
  "tracking.updated",
  "planner.decision",
  "planner.error",
  "perceive.error",
  "action.executed",
  "verify.result",
  "telemetry.updated",
  "mission.updated",
  "takeover.changed",
  "safety.mode",
  "speed.changed",
  "steer.sent",
  "desk.resync",
]);

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finiteNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function shortString(value, max = 200) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  return text.length > max ? text.slice(0, max) : text;
}

/**
 * Normalize one raw desk event into the fixed envelope. Unknown or malformed
 * input yields null instead of throwing; payload is always a plain object.
 */
export function normalizeDeskEvent(raw, defaults = {}) {
  if (!isObject(raw)) return null;
  const type = typeof raw.type === "string" ? raw.type.trim() : "";
  if (!type) return null;
  const seq = Number.isInteger(raw.seq) ? raw.seq : defaults.seq;
  const at = finiteNumber(raw.at) ?? finiteNumber(defaults.at) ?? 0;
  const runId =
    typeof raw.runId === "string" && raw.runId.trim()
      ? raw.runId
      : typeof defaults.runId === "string" && defaults.runId.trim()
        ? defaults.runId
        : null;
  const payload = isObject(raw.payload) ? raw.payload : {};
  return { seq: Number.isInteger(seq) ? seq : 0, at, runId, type, payload };
}

/** Append to a bounded ring, keeping chronological order and dropping the
 *  oldest entries past max. Returns a new array. */
export function appendEvent(events, event, max = MAX_DESK_EVENTS) {
  const list = Array.isArray(events) ? events : [];
  const normalized = normalizeDeskEvent(event);
  if (!normalized) return [...list];
  const next = [...list, normalized];
  while (next.length > max) next.shift();
  return next;
}

/** Click/target point extraction from an action payload. Returns normalized
 *  0..1000 coordinates when the payload supplies a screen/window size, or the
 *  explicit norm object; otherwise norm stays null rather than guessed. */
export function extractPoint(payload) {
  if (!isObject(payload)) return null;
  const rawPoint = isObject(payload.point) ? payload.point : null;
  const x = finiteNumber(rawPoint?.x ?? payload.x);
  const y = finiteNumber(rawPoint?.y ?? payload.y);
  if (x === null || y === null) return null;
  const explicitNorm = isObject(payload.norm)
    ? payload.norm
    : isObject(rawPoint?.norm)
      ? rawPoint.norm
      : null;
  let nx = finiteNumber(explicitNorm?.x ?? rawPoint?.nx);
  let ny = finiteNumber(explicitNorm?.y ?? rawPoint?.ny);
  if (nx === null || ny === null) {
    const screen = isObject(payload.screen) ? payload.screen : null;
    const width = finiteNumber(screen?.width ?? screen?.w);
    const height = finiteNumber(screen?.height ?? screen?.h);
    if (width !== null && height !== null && width > 0 && height > 0) {
      nx = clamp(Math.round((x / width) * 1000), 0, 1000);
      ny = clamp(Math.round((y / height) * 1000), 0, 1000);
    } else {
      nx = null;
      ny = null;
    }
  } else {
    nx = clamp(Math.round(nx), 0, 1000);
    ny = clamp(Math.round(ny), 0, 1000);
  }
  return { x: Math.round(x), y: Math.round(y), nx, ny };
}

/** Normalize a [x, y, w, h] bbox into pixel plus 0..1000 normalized form. */
export function extractBox(payload) {
  if (!isObject(payload)) return null;
  const raw = Array.isArray(payload.bbox) ? payload.bbox : null;
  if (!raw || raw.length < 4) return null;
  const [bx, by, bw, bh] = raw.map(finiteNumber);
  if (![bx, by, bw, bh].every((value) => value !== null)) return null;
  const screen = isObject(payload.screen) ? payload.screen : null;
  const width = finiteNumber(screen?.width ?? screen?.w);
  const height = finiteNumber(screen?.height ?? screen?.h);
  let norm = null;
  if (width !== null && height !== null && width > 0 && height > 0) {
    norm = {
      x: clamp(Math.round((bx / width) * 1000), 0, 1000),
      y: clamp(Math.round((by / height) * 1000), 0, 1000),
      w: clamp(Math.round((bw / width) * 1000), 0, 1000),
      h: clamp(Math.round((bh / height) * 1000), 0, 1000),
    };
  }
  return {
    x: Math.round(bx),
    y: Math.round(by),
    w: Math.round(bw),
    h: Math.round(bh),
    norm,
  };
}

function actionTitle(payload) {
  const kind =
    shortString(payload.action) ?? shortString(payload.kind) ?? "action";
  const label =
    shortString(payload.label) ??
    shortString(payload.target) ??
    shortString(payload.title);
  if (label) return `${kind}: ${label}`;
  const chord = shortString(payload.chord);
  if (chord) return `${kind}: ${chord}`;
  return kind;
}

function outcomeStatus(outcome) {
  if (outcome === "refused") return "refused";
  if (outcome === "failed") return "failed";
  return "running";
}

function runsForEvents(events, runId) {
  if (!runId) return events;
  return events.filter(
    (event) => event && (event.runId == null || event.runId === runId),
  );
}

function buildTreeFromEvents(scoped) {
  const byStep = new Map();
  const nodes = [];
  for (const event of scoped) {
    if (!isObject(event)) continue;
    if (event.type === "action.executed") {
      const payload = isObject(event.payload) ? event.payload : {};
      const stepIndex = Number.isInteger(payload.stepIndex)
        ? payload.stepIndex
        : null;
      const key = stepIndex !== null ? `step-${stepIndex}` : `seq-${event.seq}`;
      const existing = byStep.get(key);
      const node = {
        id: key,
        stepIndex,
        seq: event.seq,
        subStep: payload.subStep === true,
        title: actionTitle(payload),
        action: shortString(payload.action) ?? shortString(payload.kind),
        kind: shortString(payload.kind) ?? shortString(payload.action),
        target:
          shortString(payload.target) ?? shortString(payload.label) ?? null,
        label: shortString(payload.label),
        status: outcomeStatus(payload.outcome),
        outcome: shortString(payload.outcome) ?? "executed",
        reason: shortString(payload.reason, 160),
        verification: null,
        point: extractPoint(payload),
        box: extractBox(payload),
        model: shortString(payload.model, 80),
        provider: shortString(payload.provider, 80),
        latencyMs: finiteNumber(payload.latencyMs),
        at: event.at,
        substeps: existing?.substeps ?? [],
      };
      if (existing) {
        const index = nodes.indexOf(existing);
        if (index >= 0) nodes[index] = node;
        byStep.set(key, node);
      } else {
        nodes.push(node);
        byStep.set(key, node);
      }
      continue;
    }
    if (event.type === "verify.result") {
      const payload = isObject(event.payload) ? event.payload : {};
      const stepIndex = Number.isInteger(payload.stepIndex)
        ? payload.stepIndex
        : null;
      const key = stepIndex !== null ? `step-${stepIndex}` : null;
      const node = key ? byStep.get(key) : null;
      const verified = payload.verified === true;
      const reason = shortString(payload.reason, 160) ?? "unverified";
      if (node) {
        node.verified = verified;
        node.verification = reason;
        node.reason = node.reason ?? reason;
        if (node.status !== "refused" && node.status !== "failed") {
          node.status = verified ? "verified" : "failed";
        }
      } else if (stepIndex !== null) {
        const created = {
          id: key,
          stepIndex,
          seq: event.seq,
          subStep: payload.subStep === true,
          title: verified
            ? `Verified step ${stepIndex}`
            : `Unverified step ${stepIndex}`,
          action: null,
          kind: "verify",
          target: null,
          label: null,
          status: verified ? "verified" : "failed",
          outcome: verified ? "executed" : "unverified",
          reason,
          verified,
          verification: reason,
          point: null,
          box: null,
          model: null,
          provider: null,
          latencyMs: null,
          at: event.at,
          substeps: [],
        };
        nodes.push(created);
        byStep.set(key, created);
      }
    }
  }
  return nodes;
}

function nestSubsteps(flat) {
  const roots = [];
  let lastTop = null;
  for (const node of flat) {
    if (node.subStep && lastTop) {
      lastTop.substeps.push(node);
    } else {
      roots.push(node);
      lastTop = node;
    }
  }
  return roots;
}

/** Build the honest mission/run tree from real run state and desk events. The
 *  tree is derived from recorded actions and verification results; it never
 *  invents objectives the run did not have. */
export function buildMission({
  events = [],
  activeRun = null,
  lastRun = null,
  pendingConfirm = null,
} = {}) {
  const run = isObject(activeRun) ? activeRun : null;
  const prior = !run && isObject(lastRun) ? lastRun : null;
  const sourceRun = run ?? prior;
  const runId = sourceRun?.runId ?? null;
  const scoped = runsForEvents(Array.isArray(events) ? events : [], runId);
  const flat = buildTreeFromEvents(scoped);
  const tree = nestSubsteps(flat);
  const verified = flat.filter((node) => node.status === "verified").length;
  const reportedSteps = Number.isInteger(sourceRun?.steps)
    ? sourceRun.steps
    : null;
  let status = "idle";
  if (run) {
    if (pendingConfirm) status = "awaiting_confirmation";
    else if (run.paused === true) status = "paused";
    else
      status =
        typeof run.status === "string" && run.status ? run.status : "running";
  } else if (prior) {
    status =
      typeof prior.status === "string" && prior.status ? prior.status : "done";
  }
  return {
    runId,
    title: shortString(sourceRun?.goal, 400) ?? null,
    source: shortString(sourceRun?.source, 64) ?? null,
    status,
    active: Boolean(run),
    idle: !sourceRun,
    startedAt: finiteNumber(sourceRun?.startedAt),
    settledAt: finiteNumber(prior?.settledAt),
    reason: shortString(sourceRun?.reason, 160),
    counts: {
      steps:
        reportedSteps !== null
          ? Math.max(reportedSteps, flat.length)
          : flat.length,
      recorded: flat.length,
      topLevelActions: tree.length,
      verified,
    },
    derivedFrom: "actions",
    steps: flat,
    tree,
  };
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = clamp(
    Math.floor((sorted.length - 1) * p),
    0,
    sorted.length - 1,
  );
  return Math.round(sorted[index]);
}

/** Compute real telemetry from recorded events plus the run snapshot. Game
 *  fields appear only when a telemetry.updated event supplied them. */
export function computeTelemetry({
  events = [],
  activeRun = null,
  lastRun = null,
  pendingConfirm = null,
  safetyMode = "strict",
  queue = [],
  gameSkills = null,
} = {}) {
  const list = Array.isArray(events) ? events : [];
  const latencies = [];
  const models = [];
  let model = null;
  let provider = null;
  let verifyTotal = 0;
  let verifyPassed = 0;
  let game = null;
  for (const event of list) {
    if (!isObject(event)) continue;
    const payload = isObject(event.payload) ? event.payload : {};
    if (event.type === "planner.decision" || event.type === "action.executed") {
      const ms = finiteNumber(payload.latencyMs);
      if (ms !== null && ms >= 0) latencies.push(ms);
    }
    if (event.type === "planner.decision") {
      const eventModel = shortString(payload.model, 100);
      const eventProvider = shortString(payload.provider, 100);
      if (eventModel) {
        model = eventModel;
        if (!models.includes(eventModel)) models.push(eventModel);
      }
      if (eventProvider) provider = eventProvider;
    }
    if (event.type === "verify.result") {
      verifyTotal += 1;
      if (payload.verified === true) verifyPassed += 1;
    }
    if (event.type === "telemetry.updated" && isObject(payload)) {
      game = { ...(isObject(game) ? game : {}), ...payload };
    }
  }
  const active = isObject(activeRun) ? activeRun : null;
  const prior = !active && isObject(lastRun) ? lastRun : null;
  const source = active ?? prior;
  return {
    model,
    provider,
    models,
    avgLatencyMs:
      latencies.length > 0
        ? Math.round(
            latencies.reduce((sum, value) => sum + value, 0) / latencies.length,
          )
        : null,
    p50LatencyMs: percentile(latencies, 0.5),
    latencySamples: latencies.length,
    verifyTotal,
    verifyPassed,
    verifyPassRate: verifyTotal > 0 ? verifyPassed / verifyTotal : null,
    safetyMode: safetyMode === "yolo" ? "yolo" : "strict",
    steps: Number.isInteger(source?.steps) ? source.steps : 0,
    events: list.length,
    queueDepth: Array.isArray(queue) ? queue.length : 0,
    awaitingConfirmation: Boolean(pendingConfirm),
    activeRunId: active?.runId ?? null,
    lastRunId: prior?.runId ?? null,
    game,
    skills: Array.isArray(gameSkills) ? gameSkills : null,
  };
}

function verdictFor(payload) {
  const verified = payload.verified === true;
  const reason = shortString(payload.reason, 80) ?? "unverified";
  const label = reason.replace(/_/g, " ").toUpperCase();
  return { label, tone: verified ? "ok" : "warn" };
}

/** Map one desk event to a feed card description shared by tests and the
 *  client-side renderer's expectations. Unknown events become a generic
 *  system card instead of throwing. */
export function eventToFeedItem(event) {
  const normalized = normalizeDeskEvent(event);
  if (!normalized) return null;
  const payload = normalized.payload;
  const base = {
    seq: normalized.seq,
    at: normalized.at,
    runId: normalized.runId,
    type: normalized.type,
    kind: "system",
    tag: "EVENT",
    text: "",
    code: null,
    verdict: null,
    model: null,
    latencyMs: null,
    point: null,
    stepIndex: null,
    subStep: false,
  };
  if (normalized.type === "planner.decision") {
    return {
      ...base,
      kind: "thought",
      tag: "THOUGHT",
      text:
        shortString(payload.reason, 500) ??
        shortString(payload.question, 300) ??
        shortString(payload.action, 80) ??
        "Planner decision",
      model: shortString(payload.model, 100),
      provider: shortString(payload.provider, 100),
      latencyMs: finiteNumber(payload.latencyMs),
      stepIndex: Number.isInteger(payload.stepIndex) ? payload.stepIndex : null,
    };
  }
  if (normalized.type === "action.executed") {
    const outcome = shortString(payload.outcome) ?? "executed";
    const actionJson = {
      action:
        shortString(payload.action) ?? shortString(payload.kind) ?? "action",
      ...(shortString(payload.target)
        ? { target: shortString(payload.target) }
        : {}),
      ...(shortString(payload.label)
        ? { label: shortString(payload.label) }
        : {}),
      ...(shortString(payload.chord)
        ? { chord: shortString(payload.chord) }
        : {}),
      ...(shortString(payload.text) ? { text: shortString(payload.text) } : {}),
      ...(shortString(payload.command)
        ? { command: shortString(payload.command) }
        : {}),
      ...(isObject(payload.params) ? { params: payload.params } : {}),
    };
    return {
      ...base,
      kind: "action",
      tag: payload.subStep === true ? "SUBSTEP" : "ACTION",
      text: actionTitle(payload),
      code: JSON.stringify(actionJson),
      verdict: {
        label: outcome.toUpperCase(),
        tone:
          outcome === "executed"
            ? "ok"
            : outcome === "refused"
              ? "warn"
              : "muted",
      },
      model: shortString(payload.model, 100),
      latencyMs: finiteNumber(payload.latencyMs),
      point: extractPoint(payload),
      box: extractBox(payload),
      stepIndex: Number.isInteger(payload.stepIndex) ? payload.stepIndex : null,
      subStep: payload.subStep === true,
      chord: shortString(payload.chord, 40),
    };
  }
  if (normalized.type === "verify.result") {
    return {
      ...base,
      kind: "verify",
      tag: "VERIFY",
      text: shortString(payload.reason, 160) ?? "unverified",
      verdict: verdictFor(payload),
      stepIndex: Number.isInteger(payload.stepIndex) ? payload.stepIndex : null,
      subStep: payload.subStep === true,
    };
  }
  if (
    normalized.type === "confirm.requested" ||
    normalized.type === "confirm.resolved" ||
    normalized.type === "confirm.expired"
  ) {
    const tag =
      normalized.type === "confirm.requested"
        ? "CRITICAL CONFIRM"
        : normalized.type === "confirm.resolved"
          ? "CONFIRM RESOLVED"
          : "CONFIRM EXPIRED";
    const proposed = isObject(payload.proposed) ? payload.proposed : null;
    const text =
      normalized.type === "confirm.requested"
        ? (shortString(payload.goal, 300) ?? "Approval needed")
        : normalized.type === "confirm.resolved"
          ? payload.ok === true
            ? "Allowed once"
            : "Denied"
          : `Expired: ${shortString(payload.reason, 80) ?? "ttl"}`;
    return {
      ...base,
      kind: "system",
      tag,
      text,
      code: proposed ? JSON.stringify(proposed) : null,
      point: null,
      model: null,
    };
  }
  if (normalized.type.startsWith("run.")) {
    let text = normalized.type;
    if (normalized.type === "run.started") {
      text = `Mission started: ${shortString(payload.goal, 240) ?? "goal"}`;
    } else if (normalized.type === "run.settled") {
      text = `Run settled: ${shortString(payload.status, 60) ?? "done"}${
        shortString(payload.reason)
          ? ` (${shortString(payload.reason, 80)})`
          : ""
      }`;
    } else if (normalized.type === "run.paused") {
      text = "Run paused";
    } else if (normalized.type === "run.resumed") {
      text = "Run resumed";
    } else if (normalized.type === "run.stopped") {
      text = `Stop requested${
        shortString(payload.reason)
          ? ` (${shortString(payload.reason, 80)})`
          : ""
      }`;
    } else if (normalized.type === "run.queued") {
      text = `Queued: ${shortString(payload.goal, 200) ?? "goal"}`;
    } else if (normalized.type === "run.interrupted") {
      text = `Run interrupted: ${shortString(payload.reason, 80) ?? "interrupted"}`;
    } else if (normalized.type === "run.phase") {
      text = `Run phase: ${shortString(payload.status, 60) ?? "unknown"}${
        shortString(payload.reason)
          ? ` (${shortString(payload.reason, 80)})`
          : ""
      }`;
    }
    return { ...base, kind: "system", tag: "RUN", text };
  }
  if (
    normalized.type === "planner.error" ||
    normalized.type === "perceive.error"
  ) {
    return {
      ...base,
      kind: "system",
      tag: "ERROR",
      text:
        shortString(payload.message, 240) ??
        shortString(payload.reason, 120) ??
        normalized.type,
    };
  }
  if (normalized.type === "steer.sent") {
    return {
      ...base,
      kind: "system",
      tag: "STEER",
      text: shortString(payload.text, 300) ?? "Steer instruction",
    };
  }
  return {
    ...base,
    kind: "system",
    tag: "SYSTEM",
    text: shortString(payload.text, 300) ?? normalized.type,
  };
}

/** SSE wire frame for the /v1/desk/events stream (default message event). */
export function formatSseFrame(event) {
  const normalized = normalizeDeskEvent(event);
  if (!normalized) return "";
  return `id: ${normalized.seq}\ndata: ${JSON.stringify(normalized)}\n\n`;
}

/** Build the /v1/desk/state JSON shape from real daemon state. */
export function buildDeskSnapshot({
  daemonVersion = "0.0.0",
  status = null,
  activeRun = null,
  lastRun = null,
  queue = [],
  pendingConfirm = null,
  events = [],
  lastSeq = 0,
  oldestSeq = 1,
  safetyMode = "strict",
  capabilities = {},
  gameSkills = null,
  screen = null,
} = {}) {
  const list = Array.isArray(events) ? events.slice(-SNAPSHOT_EVENT_LIMIT) : [];
  const mission = buildMission({
    events: list,
    activeRun,
    lastRun,
    pendingConfirm,
  });
  const telemetry = computeTelemetry({
    events: list,
    activeRun,
    lastRun,
    pendingConfirm,
    safetyMode,
    queue,
    gameSkills,
  });
  const actions = list
    .map((event) =>
      event.type === "action.executed" ? eventToFeedItem(event) : null,
    )
    .filter(Boolean)
    .slice(-MAX_ACTION_POINTS);
  const feed = list.map((event) => eventToFeedItem(event)).filter(Boolean);
  return {
    ok: true,
    daemonVersion,
    generatedAt: Date.now(),
    status,
    activeRun: activeRun ?? null,
    lastRun: lastRun ?? null,
    queue: Array.isArray(queue) ? queue : [],
    pendingConfirm: pendingConfirm ?? null,
    mission,
    telemetry,
    feed,
    actions,
    events: list,
    eventsCursor: { lastSeq, oldestSeq },
    capabilities: {
      gameFrames: capabilities.gameFrames === true,
      mjpegUrl: capabilities.mjpegUrl ?? "/v1/game/frames.mjpeg",
      screenUrl: capabilities.screenUrl ?? "/v1/desk/screen.jpg",
      gameSkillsUrl: capabilities.gameSkillsUrl ?? "/v1/game/skills",
    },
    screen: isObject(screen) ? screen : null,
  };
}
