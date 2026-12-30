// Fire-and-forget game reflex skill engine. Pure, dependency-injected runner:
// tests pass a fake helper returning in-memory luma frames so every skill runs
// offline with zero hardware. Skills are generic mechanisms only; game-specific
// offsets arrive from caller profiles. Every skill loop yields through async
// sleeps and checks cancellation at each step; held keys are always released
// through helper.panicRelease() on stop, timeout and error.
export const SKILL_KINDS = Object.freeze([
  "key_macro",
  "hold_drive",
  "tile_sequence",
  "box_drag_select",
]);

export const DEFAULT_STREAM_FPS = 8;
export const DEFAULT_MAX_CONCURRENT_SKILLS = 2;
export const DEFAULT_KEY_WATCHDOG_MS = 3000;

export class GameSkillError extends Error {
  constructor(message, code = "GAME_SKILL_ERROR") {
    super(message);
    this.name = "GameSkillError";
    this.code = code;
  }
}

const isPlainObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const clampInt = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
};

const clampNum = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safePanic(helper, entry) {
  if (!helper || typeof helper.panicRelease !== "function") {
    return Promise.resolve();
  }
  return Promise.resolve()
    .then(() => helper.panicRelease())
    .catch((err) => {
      if (entry) entry.telemetry.panicErrors += 1;
      return { ok: false, error: String(err?.message ?? err) };
    });
}

/** Decode a helper frame response into { bytes, width, height, bounds, resp }. */
export function decodeLuma(response) {
  if (!response || typeof response !== "object") {
    throw new GameSkillError("game skill: frame response missing", "NO_FRAME");
  }
  if (response.ok === false) {
    throw new GameSkillError(
      `game skill: frame failed: ${response.error ?? "unknown"}`,
      "FRAME_FAILED",
    );
  }
  let bytes = null;
  if (response.luma instanceof Uint8Array) bytes = response.luma;
  else if (Array.isArray(response.luma)) bytes = Uint8Array.from(response.luma);
  else if (typeof response.lumaBase64 === "string") {
    bytes = Buffer.from(response.lumaBase64, "base64");
  } else if (typeof response.luma === "string") {
    bytes = Buffer.from(response.luma, "base64");
  } else if (response.pixels instanceof Uint8Array) bytes = response.pixels;
  else if (Array.isArray(response.pixels))
    bytes = Uint8Array.from(response.pixels);
  if (!bytes) {
    throw new GameSkillError("game skill: frame has no luma bytes", "NO_LUMA");
  }
  const width = Number(response.width ?? response.pixelWidth ?? 0);
  const height = Number(response.height ?? response.pixelHeight ?? 0);
  if (width <= 0 || height <= 0 || bytes.length < width * height) {
    throw new GameSkillError(
      "game skill: luma frame dimensions invalid",
      "BAD_LUMA",
    );
  }
  return {
    bytes,
    width,
    height,
    bounds: response.bounds ?? null,
    resp: response,
  };
}

function resolveRoi(frame, roi) {
  if (
    Array.isArray(roi) &&
    roi.length === 4 &&
    roi.every((n) => Number.isFinite(Number(n)))
  ) {
    const [rx, ry, rw, rh] = roi.map(Number);
    const x0 = clampInt(rx, 0, frame.width - 1, 0);
    const y0 = clampInt(ry, 0, frame.height - 1, 0);
    const x1 = clampInt(rx + rw, x0 + 1, frame.width, frame.width);
    const y1 = clampInt(ry + rh, y0 + 1, frame.height, frame.height);
    return { x0, y0, x1, y1 };
  }
  return { x0: 0, y0: 0, x1: frame.width, y1: frame.height };
}

/** Mean luma over roi [x,y,w,h] in luma-frame pixels (whole frame if omitted). */
export function roiMean(frame, roi = null) {
  const { x0, y0, x1, y1 } = resolveRoi(frame, roi);
  let sum = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    const row = y * frame.width;
    for (let x = x0; x < x1; x++) {
      sum += frame.bytes[row + x];
      count += 1;
    }
  }
  return count > 0 ? sum / count : 0;
}

/** Darkness centroid (fraction 0..1 across the ROI) and column mean stats. */
export function darknessCentroid(frame, roi = null) {
  const { x0, y0, x1, y1 } = resolveRoi(frame, roi);
  const cols = Math.max(1, x1 - x0);
  const rows = Math.max(1, y1 - y0);
  const means = [];
  let weighted = 0;
  let weightSum = 0;
  for (let x = x0; x < x1; x++) {
    let colSum = 0;
    for (let y = y0; y < y1; y++) colSum += frame.bytes[y * frame.width + x];
    const mean = colSum / rows;
    means.push(mean);
    const darkness = Math.max(0, 255 - mean);
    const center = (x - x0 + 0.5) / cols;
    weighted += darkness * center;
    weightSum += darkness;
  }
  const centroid = weightSum > 0 ? weighted / weightSum : 0.5;
  return { centroid, means };
}

export function createSkillEngine({
  helper,
  clock = Date.now,
  sleep = defaultSleep,
  maxConcurrent = DEFAULT_MAX_CONCURRENT_SKILLS,
  defaultFrameMaxEdge = 320,
} = {}) {
  if (!helper || typeof helper !== "object") {
    throw new GameSkillError(
      "game skills: helper with frame/input methods is required",
      "HELPER_REQUIRED",
    );
  }
  const limit = clampInt(maxConcurrent, 1, 16, DEFAULT_MAX_CONCURRENT_SKILLS);
  const skills = new Map();
  let handleCounter = 0;

  async function wait(entry, ms) {
    let remaining = Math.max(0, Number(ms) || 0);
    while (remaining > 0 && !entry.cancelled) {
      const slice = Math.min(remaining, 250);
      await sleep(slice);
      remaining -= slice;
    }
    return !entry.cancelled;
  }

  async function fetchFrame(entry, opts = {}) {
    if (entry.cancelled) {
      throw new GameSkillError("stopped", "CANCELLED");
    }
    if (typeof helper.frame !== "function") {
      throw new GameSkillError(
        "game skills: helper.frame is not available",
        "NO_FRAME_METHOD",
      );
    }
    const response = await helper.frame({
      format: "luma",
      maxEdge: opts.maxEdge ?? defaultFrameMaxEdge,
      ...(opts.roi ? { roi: opts.roi } : {}),
    });
    entry.telemetry.frames += 1;
    return decodeLuma(response);
  }

  function evaluateStopWhen(frame, stopWhen, baseline) {
    if (!isPlainObject(stopWhen)) return null;
    const mean = roiMean(frame, stopWhen.roi ?? null);
    if (
      typeof stopWhen.meanLumaBelow === "number" &&
      mean < stopWhen.meanLumaBelow
    ) {
      return { stop: true, reason: "mean_luma_below", mean };
    }
    if (
      typeof stopWhen.meanLumaAbove === "number" &&
      mean > stopWhen.meanLumaAbove
    ) {
      return { stop: true, reason: "mean_luma_above", mean };
    }
    if (
      typeof stopWhen.diffFromBaselineAbove === "number" &&
      baseline !== null &&
      Math.abs(mean - baseline) > stopWhen.diffFromBaselineAbove
    ) {
      return { stop: true, reason: "diff_from_baseline", mean };
    }
    return { stop: false, mean };
  }

  async function runKeyMacro(entry) {
    const params = isPlainObject(entry.params) ? entry.params : {};
    const steps = Array.isArray(params.steps) ? params.steps : [];
    if (steps.length === 0) {
      throw new GameSkillError(
        "key_macro: steps array required",
        "INVALID_PARAMS",
      );
    }
    if (steps.length > 200) {
      throw new GameSkillError("key_macro: too many steps", "INVALID_PARAMS");
    }
    const repeat = clampInt(params.repeat, 1, 50, 1);
    const stopWhen = isPlainObject(params.stopWhen) ? params.stopWhen : null;
    const maxEdge = clampInt(params.maxEdge, 16, 1280, defaultFrameMaxEdge);
    let baseline = null;
    if (stopWhen && typeof stopWhen.diffFromBaselineAbove === "number") {
      const frame = await fetchFrame(entry, { maxEdge });
      baseline = roiMean(frame, stopWhen.roi ?? null);
    }
    let stepsExecuted = 0;
    let stopReason = "completed";
    let downOccurred = false;
    for (let r = 0; r < repeat; r++) {
      for (const step of steps) {
        if (entry.cancelled) {
          stopReason = entry.cancelReason ?? "stopped";
          return { stopReason, progress: 1, telemetry: { stepsExecuted } };
        }
        if (!isPlainObject(step)) {
          throw new GameSkillError(
            "key_macro: step must be an object",
            "INVALID_STEP",
          );
        }
        const type = String(step.type ?? "key");
        const count = clampInt(step.count, 1, 100, 1);
        for (let c = 0; c < count; c++) {
          if (entry.cancelled) {
            stopReason = entry.cancelReason ?? "stopped";
            return { stopReason, progress: 1, telemetry: { stepsExecuted } };
          }
          switch (type) {
            case "key":
            case "tap":
              await helper.keyTap(
                step.key,
                Array.isArray(step.modifiers) ? step.modifiers : [],
                step.holdMs !== undefined ? { holdMs: step.holdMs } : {},
              );
              break;
            case "down":
              await helper.keyDown(step.key);
              downOccurred = true;
              entry.holdsKeys = true;
              break;
            case "up":
              await helper.keyUp(step.key);
              break;
            case "wait":
              await wait(entry, clampInt(step.ms, 0, 60000, 100));
              break;
            case "click": {
              const x = Number(step.x);
              const y = Number(step.y);
              if (!Number.isFinite(x) || !Number.isFinite(y)) {
                throw new GameSkillError(
                  "key_macro: click needs x and y",
                  "INVALID_STEP",
                );
              }
              await helper.moveTo(x, y);
              await helper.mouseDown(x, y);
              await wait(entry, clampInt(step.ms, 0, 1000, 30));
              await helper.mouseUp(x, y);
              break;
            }
            case "drag": {
              const x0 = Number(step.x);
              const y0 = Number(step.y);
              const x1 = Number(step.x1);
              const y1 = Number(step.y1);
              if (![x0, y0, x1, y1].every(Number.isFinite)) {
                throw new GameSkillError(
                  "key_macro: drag needs x, y, x1, y1",
                  "INVALID_STEP",
                );
              }
              await helper.drag(x0, y0, x1, y1, {
                steps: step.steps,
                durationMs: step.durationMs ?? step.ms,
              });
              break;
            }
            default:
              throw new GameSkillError(
                `key_macro: unknown step type ${type}`,
                "INVALID_STEP",
              );
          }
          stepsExecuted += 1;
        }
        entry.progress = Math.min(
          0.99,
          (stepsExecuted + 1) / Math.max(1, steps.length * repeat),
        );
        if (entry.cancelled) {
          stopReason = entry.cancelReason ?? "stopped";
          return { stopReason, progress: 1, telemetry: { stepsExecuted } };
        }
        if (stopWhen) {
          const frame = await fetchFrame(entry, { maxEdge });
          const check = evaluateStopWhen(frame, stopWhen, baseline);
          entry.telemetry.lastMeanLuma = check.mean;
          if (check.stop) {
            return {
              stopReason: check.reason,
              progress: 1,
              telemetry: { stepsExecuted, lastMeanLuma: check.mean },
            };
          }
        }
      }
    }
    return { stopReason, progress: 1, telemetry: { stepsExecuted } };
  }

  async function runHoldDrive(entry) {
    const params = isPlainObject(entry.params) ? entry.params : {};
    const throttleKey = String(params.throttleKey ?? "up");
    const brakeKey = String(params.brakeKey ?? "down");
    const leftKey = String(params.leftKey ?? "left");
    const rightKey = String(params.rightKey ?? "right");
    const maxMs = clampInt(params.maxMs, 100, 300000, 30000);
    const tickMs = clampInt(params.tickMs, 20, 2000, 120);
    const deadband = clampNum(params.deadband, 0, 0.5, 0.08);
    const maxEdge = clampInt(params.maxEdge, 16, 1280, defaultFrameMaxEdge);
    const steerRoi = Array.isArray(params.steerRoi) ? params.steerRoi : null;
    const targetMeanX = Number.isFinite(Number(params.targetMeanX))
      ? clampNum(params.targetMeanX, 0, 1, 0.5)
      : 0.5;
    const steerEvaluator =
      typeof params.steerEvaluator === "function"
        ? params.steerEvaluator
        : typeof entry.steerEvaluator === "function"
          ? entry.steerEvaluator
          : null;
    const startedAt = clock();
    let leftHeld = false;
    let rightHeld = false;
    let brakeHeld = false;
    let lastSteer = 0;
    let ticks = 0;
    let stopReason = "completed";
    await helper.keyDown(throttleKey);
    entry.holdsKeys = true;
    entry.telemetry.throttleHeld = true;
    try {
      while (!entry.cancelled) {
        const elapsed = clock() - startedAt;
        if (elapsed >= maxMs) {
          stopReason = "timeout";
          break;
        }
        let frame = null;
        if (steerEvaluator) {
          if (typeof helper.frame === "function") {
            try {
              frame = await fetchFrame(entry, { maxEdge, roi: steerRoi });
            } catch {
              frame = null;
            }
          }
        } else {
          frame = await fetchFrame(entry, { maxEdge, roi: steerRoi });
        }
        let steer = 0;
        let wantBrake = false;
        if (steerEvaluator) {
          const verdict = await steerEvaluator(frame, {
            elapsedMs: elapsed,
            tick: ticks,
            targetMeanX,
          });
          if (typeof verdict === "number") {
            steer = clampNum(verdict, -1, 1, 0);
          } else if (isPlainObject(verdict)) {
            steer = clampNum(verdict.steer, -1, 1, 0);
            wantBrake = verdict.brake === true;
          }
        } else if (frame) {
          const { centroid } = darknessCentroid(frame, steerRoi);
          steer = clampNum((centroid - targetMeanX) / 0.5, -1, 1, 0);
          entry.telemetry.centroid = Number(centroid.toFixed(4));
        }
        lastSteer = steer;
        if (wantBrake && !brakeHeld) {
          await helper.keyDown(brakeKey);
          brakeHeld = true;
        } else if (!wantBrake && brakeHeld) {
          await helper.keyUp(brakeKey);
          brakeHeld = false;
        }
        const wantLeft = steer < -deadband;
        const wantRight = steer > deadband;
        if (wantLeft !== leftHeld) {
          await (wantLeft ? helper.keyDown(leftKey) : helper.keyUp(leftKey));
          leftHeld = wantLeft;
        }
        if (wantRight !== rightHeld) {
          await (wantRight ? helper.keyDown(rightKey) : helper.keyUp(rightKey));
          rightHeld = wantRight;
        }
        ticks += 1;
        entry.telemetry.ticks = ticks;
        entry.telemetry.steer = Number(steer.toFixed(3));
        entry.telemetry.leftHeld = leftHeld;
        entry.telemetry.rightHeld = rightHeld;
        entry.progress = Math.min(0.99, elapsed / maxMs);
        const remaining = maxMs - (clock() - startedAt);
        if (remaining <= 0) {
          stopReason = "timeout";
          break;
        }
        await wait(entry, Math.min(tickMs, remaining));
      }
      if (entry.cancelled) stopReason = entry.cancelReason ?? "stopped";
    } finally {
      // Always release throttle, steering and brake keys.
      if (brakeHeld) {
        try {
          await helper.keyUp(brakeKey);
        } catch {
          // panicRelease below is the safety floor.
        }
      }
      if (leftHeld) {
        try {
          await helper.keyUp(leftKey);
        } catch {
          // panicRelease below is the safety floor.
        }
      }
      if (rightHeld) {
        try {
          await helper.keyUp(rightKey);
        } catch {
          // panicRelease below is the safety floor.
        }
      }
      await safePanic(helper, entry);
      entry.telemetry.throttleHeld = false;
    }
    return {
      stopReason,
      progress: 1,
      telemetry: {
        ticks,
        steer: Number(lastSteer.toFixed(3)),
        maxMs,
        tickMs,
      },
    };
  }

  async function runTileSequence(entry) {
    const params = isPlainObject(entry.params) ? entry.params : {};
    const moves = Array.isArray(params.moves) ? params.moves : [];
    if (moves.some((m) => !["up", "down", "left", "right"].includes(m))) {
      throw new GameSkillError(
        "tile_sequence: moves must be up/down/left/right",
        "INVALID_PARAMS",
      );
    }
    if (moves.length > 500) {
      throw new GameSkillError(
        "tile_sequence: too many moves",
        "INVALID_PARAMS",
      );
    }
    const keyMap = isPlainObject(params.keyMap) ? params.keyMap : {};
    const keyFor = (move) => String(keyMap[move] ?? move);
    const stepMs = clampInt(params.stepMs, 10, 2000, 140);
    const guard = isPlainObject(params.guard) ? params.guard : null;
    const stopOnChange = isPlainObject(params.stopOnChange)
      ? params.stopOnChange
      : null;
    const maxEdge = clampInt(params.maxEdge, 16, 1280, defaultFrameMaxEdge);
    const guardRoi = Array.isArray(guard?.roi) ? guard.roi : null;
    const changeRoi = Array.isArray(stopOnChange?.roi)
      ? stopOnChange.roi
      : null;
    let baselineMean = null;
    if (guard || stopOnChange) {
      const first = await fetchFrame(entry, { maxEdge });
      baselineMean = roiMean(first, changeRoi ?? guardRoi ?? null);
    }
    const threshold = clampNum(stopOnChange?.threshold, 0, 255, 20);
    let executed = 0;
    let stopReason = "completed";
    for (let i = 0; i < moves.length; i++) {
      if (entry.cancelled) {
        stopReason = entry.cancelReason ?? "stopped";
        break;
      }
      await helper.keyTap(keyFor(moves[i]), [], {});
      executed += 1;
      entry.telemetry.executedMoves = executed;
      entry.telemetry.currentMove = moves[i];
      entry.progress = Math.min(0.99, executed / Math.max(1, moves.length));
      await wait(entry, stepMs);
      if (entry.cancelled) {
        stopReason = entry.cancelReason ?? "stopped";
        break;
      }
      if (guard || stopOnChange) {
        const frame = await fetchFrame(entry, { maxEdge });
        if (guard && typeof guard.forbiddenLumaBelow === "number") {
          const mean = roiMean(frame, guardRoi ?? null);
          entry.telemetry.lastMeanLuma = mean;
          if (mean < guard.forbiddenLumaBelow) {
            stopReason = "guard";
            break;
          }
        }
        if (stopOnChange) {
          const mean = roiMean(frame, changeRoi ?? guardRoi ?? null);
          entry.telemetry.lastMeanLuma = mean;
          if (
            baselineMean !== null &&
            Math.abs(mean - baselineMean) > threshold
          ) {
            stopReason = "screen_changed";
            break;
          }
        }
      }
    }
    return {
      stopReason,
      progress: 1,
      telemetry: {
        executedMoves: executed,
        remainingMoves: moves.slice(executed),
      },
    };
  }

  async function runBoxDragSelect(entry) {
    const params = isPlainObject(entry.params) ? entry.params : {};
    const boxes = Array.isArray(params.boxes) ? params.boxes : [];
    if (boxes.length === 0 || boxes.length > 50) {
      throw new GameSkillError(
        "box_drag_select: 1..50 boxes required",
        "INVALID_PARAMS",
      );
    }
    for (const box of boxes) {
      if (
        !Array.isArray(box) ||
        box.length !== 4 ||
        !box.every((n) => Number.isFinite(Number(n)))
      ) {
        throw new GameSkillError(
          "box_drag_select: each box must be [x0,y0,x1,y1]",
          "INVALID_PARAMS",
        );
      }
    }
    const settleMs = clampInt(params.settleMs, 0, 5000, 250);
    const durationMs = clampInt(params.durationMs, 0, 5000, 200);
    const steps = clampInt(params.steps, 1, 200, 12);
    let completed = 0;
    for (const box of boxes) {
      if (entry.cancelled) break;
      const [x0, y0, x1, y1] = box.map(Number);
      await helper.drag(x0, y0, x1, y1, { steps, durationMs });
      completed += 1;
      entry.telemetry.boxesCompleted = completed;
      entry.progress = Math.min(
        0.95,
        completed / (boxes.length + (params.clickAfter ? 1 : 0)),
      );
      await wait(entry, settleMs);
    }
    let clicked = false;
    if (!entry.cancelled && isPlainObject(params.clickAfter)) {
      const x = Number(params.clickAfter.x);
      const y = Number(params.clickAfter.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new GameSkillError(
          "box_drag_select: clickAfter needs x and y",
          "INVALID_PARAMS",
        );
      }
      await helper.moveTo(x, y);
      await helper.mouseDown(x, y);
      await wait(entry, 30);
      await helper.mouseUp(x, y);
      clicked = true;
    }
    const stopReason = entry.cancelled
      ? (entry.cancelReason ?? "stopped")
      : "completed";
    return {
      stopReason,
      progress: 1,
      telemetry: { boxesCompleted: completed, clicked },
    };
  }

  async function executeSkill(entry) {
    switch (entry.kind) {
      case "key_macro":
        return runKeyMacro(entry);
      case "hold_drive":
        return runHoldDrive(entry);
      case "tile_sequence":
        return runTileSequence(entry);
      case "box_drag_select":
        return runBoxDragSelect(entry);
      default:
        throw new GameSkillError(
          `game skills: unknown kind ${entry.kind}`,
          "UNKNOWN_SKILL_KIND",
        );
    }
  }

  async function runSkill(entry) {
    try {
      const result = await executeSkill(entry);
      const stopReason = result?.stopReason ?? "completed";
      if (isPlainObject(result?.telemetry)) {
        entry.telemetry = { ...entry.telemetry, ...result.telemetry };
      }
      if (entry.cancelled) {
        entry.status = "stopped";
        entry.stopReason = entry.cancelReason ?? stopReason;
      } else if (
        stopReason === "stopped" ||
        stopReason === "cancelled" ||
        stopReason === "stopped_by_owner"
      ) {
        entry.status = "stopped";
        entry.stopReason = stopReason;
      } else {
        entry.status = "done";
        entry.stopReason = stopReason;
      }
      entry.progress = 1;
    } catch (err) {
      if (entry.cancelled) {
        entry.status = "stopped";
        entry.stopReason = entry.cancelReason ?? "stopped";
      } else {
        entry.status = "error";
        entry.lastError = String(err?.message ?? err).slice(0, 500);
        entry.stopReason = "error";
        await safePanic(helper, entry);
      }
    } finally {
      if (entry.holdsKeys || entry.kind === "hold_drive") {
        await safePanic(helper, entry);
      }
      entry.endedAt = clock();
      entry.finished = true;
      entry.promise = null;
    }
  }

  function snapshot(entry) {
    if (!entry) return null;
    return {
      handle: entry.handle,
      kind: entry.kind,
      status: entry.status,
      progress: entry.progress,
      telemetry: { ...entry.telemetry },
      ...(entry.lastError ? { lastError: entry.lastError } : {}),
      ...(entry.stopReason ? { stopReason: entry.stopReason } : {}),
      startedAt: entry.startedAt,
      endedAt: entry.endedAt,
    };
  }

  function activeCount() {
    let count = 0;
    for (const entry of skills.values()) {
      if (entry.status === "running") count += 1;
    }
    return count;
  }

  function startSkill({ kind, params, profile, steerEvaluator } = {}) {
    if (!SKILL_KINDS.includes(kind)) {
      return {
        handle: null,
        kind: kind ?? null,
        status: "rejected",
        error: "unknown_skill_kind",
        startedAt: clock(),
      };
    }
    if (!isPlainObject(params)) {
      return {
        handle: null,
        kind,
        status: "rejected",
        error: "invalid_params",
        startedAt: clock(),
      };
    }
    if (activeCount() >= limit) {
      return {
        handle: null,
        kind,
        status: "rejected",
        error: "max_concurrent_skills",
        startedAt: clock(),
      };
    }
    const handle = `skill-${++handleCounter}`;
    const entry = {
      handle,
      kind,
      status: "running",
      progress: 0,
      telemetry: {
        frames: 0,
        panicErrors: 0,
      },
      lastError: null,
      stopReason: null,
      startedAt: clock(),
      endedAt: null,
      cancelled: false,
      cancelReason: null,
      holdsKeys: false,
      finished: false,
      params,
      profile: profile ?? null,
      steerEvaluator:
        typeof steerEvaluator === "function" ? steerEvaluator : null,
      promise: null,
    };
    skills.set(handle, entry);
    entry.promise = Promise.resolve().then(() => runSkill(entry));
    return {
      handle,
      kind,
      status: "running",
      startedAt: entry.startedAt,
    };
  }

  function getSkill(handle) {
    return snapshot(skills.get(String(handle)));
  }

  function listSkills() {
    return [...skills.values()].map(snapshot);
  }

  async function stopSkill(handle, reason = "stopped") {
    const entry = skills.get(String(handle));
    if (!entry) return { ok: false, error: "not_found" };
    if (entry.status !== "running") return snapshot(entry);
    entry.cancelled = true;
    entry.cancelReason = reason;
    entry.status = "stopped";
    entry.stopReason = reason;
    entry.progress = 1;
    entry.endedAt = entry.endedAt ?? clock();
    await safePanic(helper, entry);
    return snapshot(entry);
  }

  async function stopAllSkills(reason = "stopped") {
    const stopped = [];
    let anyRunning = false;
    for (const entry of skills.values()) {
      if (entry.status === "running") {
        anyRunning = true;
        entry.cancelled = true;
        entry.cancelReason = reason;
        entry.status = "stopped";
        entry.stopReason = reason;
        entry.progress = 1;
        entry.endedAt = entry.endedAt ?? clock();
        stopped.push(entry);
      }
    }
    if (anyRunning || stopped.length > 0) {
      await safePanic(helper, stopped[0] ?? null);
    } else {
      await safePanic(helper, null);
    }
    return stopped.map(snapshot);
  }

  async function waitForIdle(timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const running = [...skills.values()].filter(
        (entry) => entry.promise !== null,
      );
      if (running.length === 0) return true;
      await Promise.allSettled(running.map((entry) => entry.promise));
      if (
        [...skills.values()].every(
          (entry) => entry.finished || entry.status !== "running",
        )
      ) {
        return true;
      }
    }
    return false;
  }

  function close() {
    return stopAllSkills("engine_closed");
  }

  return {
    startSkill,
    getSkill,
    stopSkill,
    stopAllSkills,
    listSkills,
    waitForIdle,
    close,
    activeCount,
    maxConcurrent: limit,
  };
}
