// Live adapters for the desktop controller: thin JS wrappers over three Swift
// helpers (capture, ax, input) plus the executor's injected live sender and
// the capture/AX/OCR composition. Every helper compiles once into a temp
// cache keyed by its source sha; no binary is ever committed. Permission
// preflight lives in the helpers so nothing here can open a prompt, and the
// live sender stays behind an explicit enabled flag and a second safety floor.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { compileSafety } from "./config.mjs";
import { createPersistentOcrRunner } from "./perception/ocr-helper.mjs";
import { resolveNonPressableClickPoint } from "./executor.mjs";
import {
  checkLaunchBinarySafety,
  validateLaunchBinaryParams,
} from "./launch-intent.mjs";
import { createLaunchBinaryAdapter } from "./launch-adapter.mjs";
import {
  DEFAULT_LANGUAGES,
  buildState,
  isValidAxPath,
  normalizeWindowBounds,
  perceive,
} from "./perception/perception.mjs";

export const ADAPTERS_DIR = fileURLToPath(
  new URL("./adapters/", import.meta.url),
);

export const ADAPTER_SOURCES = {
  capture: join(ADAPTERS_DIR, "capture.swift"),
  ax: join(ADAPTERS_DIR, "ax.swift"),
  input: join(ADAPTERS_DIR, "input.swift"),
};

export const ADAPTER_FRAMEWORKS = {
  capture: [
    "ScreenCaptureKit",
    "CoreGraphics",
    "ImageIO",
    "UniformTypeIdentifiers",
    "AppKit",
  ],
  ax: ["AppKit", "ApplicationServices"],
  input: ["AppKit", "CoreGraphics", "ApplicationServices", "Carbon"],
};

export const MIN_SHORT_SIDE = 320;
export const DEFAULT_MAX_EDGE = 640;
export const DEFAULT_JPEG_QUALITY = 60;
export const DEFAULT_AX_MAX_DEPTH = 8;
export const DEFAULT_AX_MAX_NODES = 200;
export const DEFAULT_OCR_FALLBACK_BELOW = 5;

/** Typed adapter refusal; `code` names the cause (e.g. screen_recording_not_granted). */
export class LiveAdapterError extends Error {
  constructor(code, message) {
    super(message ?? `controller adapter: ${code}`);
    this.name = "LiveAdapterError";
    this.code = code;
  }
}

/** Temp cache root for the compiled helpers. */
export function adaptersCacheRoot() {
  return join(tmpdir(), "jev-controller-adapters");
}

/** Compiled binary path keyed by the source sha, so an edited helper
 *  recompiles and an unchanged one is reused. */
export function adapterBinaryPath({
  tool,
  sourcePath = null,
  cacheRoot = adaptersCacheRoot(),
} = {}) {
  const source = sourcePath ?? ADAPTER_SOURCES[tool];
  if (!source)
    throw new LiveAdapterError(
      "unknown_tool",
      `controller adapter: unknown helper ${tool}`,
    );
  const bytes = readFileSync(source);
  const key = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  return {
    binary: join(cacheRoot, `${tool}-${key}`),
    key,
    sourcePath: source,
    cacheRoot,
  };
}

/** Compile one helper once into the cache dir with swiftc. */
export function ensureAdapterBinary({
  tool,
  sourcePath = null,
  cacheRoot = adaptersCacheRoot(),
  swiftc = "swiftc",
} = {}) {
  const { binary, sourcePath: source } = adapterBinaryPath({
    tool,
    sourcePath,
    cacheRoot,
  });
  if (existsSync(binary)) return { binary, compiled: false };
  mkdirSync(dirname(binary), { recursive: true });
  const tempOut = `${binary}.tmp-${process.pid}`;
  const frameworks = ADAPTER_FRAMEWORKS[tool] ?? [];
  const args = [
    "-O",
    "-o",
    tempOut,
    source,
    ...frameworks.flatMap((name) => ["-framework", name]),
  ];
  const result = spawnSync(swiftc, args, { encoding: "utf8" });
  if (result.error) {
    throw new LiveAdapterError(
      "swiftc_unavailable",
      `controller adapter: swiftc could not start: ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    const detail = String(result.stderr ?? "").trim();
    throw new LiveAdapterError(
      "swiftc_failed",
      `controller adapter: swiftc failed with exit ${result.status}${detail ? `: ${detail}` : ""}`,
    );
  }
  renameSync(tempOut, binary);
  return { binary, compiled: true };
}

/** Wrap an injected runner or a lazy compiled-helper spawn behind one call
 *  shape: ({ args, input }) -> { status, stdout, stderr }. */
function makeRunner(
  tool,
  { run = null, binary = null, cacheRoot, swiftc, timeoutMs = 15000 } = {},
) {
  if (typeof run === "function") {
    return ({ args = [], input = null } = {}) => {
      const result = run({ tool, args, input });
      if (!result || typeof result !== "object") {
        throw new LiveAdapterError(
          "runner_invalid",
          `controller adapter: ${tool} runner returned no result`,
        );
      }
      return result;
    };
  }
  let resolved = binary;
  return ({ args = [], input = null } = {}) => {
    if (!resolved) {
      resolved = ensureAdapterBinary({ tool, cacheRoot, swiftc }).binary;
    }
    const result = spawnSync(resolved, args, {
      encoding: "utf8",
      input: input ?? undefined,
      timeout: timeoutMs,
    });
    if (result.error) {
      return {
        status: -1,
        stdout: "",
        stderr: String(result.error.message ?? result.error),
        signal: null,
        error: result.error.message,
      };
    }
    const signal =
      typeof result.signal === "string" && result.signal ? result.signal : null;
    return {
      status:
        result.status === null || result.status === undefined
          ? signal
            ? -1
            : 1
          : result.status,
      signal,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  };
}

function parseHelperJson(result, tool) {
  const stdout = String(result?.stdout ?? "").trim();
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    throw new LiveAdapterError(
      "invalid_helper_output",
      `controller adapter: ${tool} printed invalid JSON: ${err.message}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new LiveAdapterError(
      "invalid_helper_output",
      `controller adapter: ${tool} printed a non-object JSON result`,
    );
  }
  return parsed;
}

/** Parse a helper run: exit 0 returns the JSON; exit 3 maps to the typed
 *  permission error; any other failure carries the helper's error code. */
function assertHelperSuccess(tool, result) {
  const status = Number(result?.status ?? 1);
  if (status === 0) return parseHelperJson(result, tool);
  let parsed = null;
  const stdout = String(result?.stdout ?? "").trim();
  if (stdout) {
    try {
      parsed = JSON.parse(stdout);
    } catch {
      parsed = null;
    }
  }
  if (status === 3) {
    const code =
      tool === "capture"
        ? "screen_recording_not_granted"
        : "accessibility_not_granted";
    throw new LiveAdapterError(
      code,
      `controller adapter: ${tool} refused: ${code}`,
    );
  }
  const code =
    parsed && typeof parsed.error === "string" && parsed.error
      ? parsed.error
      : `${tool}_failed`;
  const detail =
    parsed && typeof parsed.detail === "string"
      ? parsed.detail
      : String(result?.stderr ?? "").trim();
  throw new LiveAdapterError(
    code,
    `controller adapter: ${tool} failed with exit ${status}${detail ? `: ${detail}` : ""}`,
  );
}

/** Run one helper's --status preflight. Never throws; reports availability so
 *  `live status` can print booleans even when a helper cannot compile. */
function runStatus(invoke, tool, fields) {
  const unavailable = (error) => {
    const out = { available: false };
    for (const field of fields) out[field] = false;
    out.error = error;
    return out;
  };
  let result;
  try {
    result = invoke({ args: ["--status"] });
  } catch (err) {
    return unavailable(String(err?.message ?? err));
  }
  const status = Number(result?.status ?? 1);
  let parsed = null;
  try {
    parsed = JSON.parse(String(result?.stdout ?? "").trim());
  } catch {
    parsed = null;
  }
  if (status !== 0 || !parsed || typeof parsed !== "object") {
    return unavailable(`status exited ${status}`);
  }
  const out = { available: true };
  for (const field of fields) out[field] = parsed[field] === true;
  return out;
}

function requireDimensions(parsed, tool) {
  const width = Number(parsed.width);
  const height = Number(parsed.height);
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    throw new LiveAdapterError(
      "invalid_dimensions",
      `controller adapter: ${tool} result needs positive integer width and height`,
    );
  }
  return { width, height };
}

function requireShortSide(width, height, tool) {
  const short = Math.min(width, height);
  if (short < MIN_SHORT_SIDE) {
    throw new LiveAdapterError(
      "short_side_below_minimum",
      `controller adapter: ${tool} short side ${short} is below ${MIN_SHORT_SIDE}`,
    );
  }
}

function verifyOutputFile(outPath, parsed, tool) {
  if (!existsSync(outPath)) {
    throw new LiveAdapterError(
      "output_missing",
      `controller adapter: ${tool} output file ${outPath} does not exist`,
    );
  }
  const data = readFileSync(outPath);
  if (data.length <= 0) {
    throw new LiveAdapterError(
      "output_empty",
      `controller adapter: ${tool} output file is empty`,
    );
  }
  const sha256 = createHash("sha256").update(data).digest("hex");
  if (typeof parsed.sha256 !== "string" || !parsed.sha256) {
    throw new LiveAdapterError(
      "invalid_helper_output",
      `controller adapter: ${tool} result needs sha256`,
    );
  }
  if (parsed.sha256 !== sha256) {
    throw new LiveAdapterError(
      "sha_mismatch",
      `controller adapter: ${tool} printed sha256 ${parsed.sha256} does not match file ${sha256}`,
    );
  }
  const bytes = Number(parsed.bytes);
  if (!Number.isFinite(bytes) || bytes !== data.length) {
    throw new LiveAdapterError(
      "bytes_mismatch",
      `controller adapter: ${tool} printed bytes ${parsed.bytes} do not match file ${data.length}`,
    );
  }
  return { bytes: data.length, sha256 };
}

function mimeForPath(path) {
  const ext = extname(String(path ?? "")).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  return "application/octet-stream";
}

/**
 * Capture adapter. `capture()` runs the live ScreenCaptureKit path and
 * returns { image: { path, sha256, mime, width, height } }; `transformFile`
 * runs the file mode on an existing image; `status()` wraps --status.
 */
export function createCaptureAdapter({
  run = null,
  maxEdge = DEFAULT_MAX_EDGE,
  jpegQuality = DEFAULT_JPEG_QUALITY,
  cacheRoot,
  swiftc,
  binary = null,
  timeoutMs = 15000,
} = {}) {
  const invoke = makeRunner("capture", {
    run,
    binary,
    cacheRoot,
    swiftc,
    timeoutMs,
  });
  const encodeArgs = (edge, quality) => [
    "--max-edge",
    String(edge ?? maxEdge),
    "--jpeg-quality",
    String(quality ?? jpegQuality),
  ];

  function status() {
    return runStatus(invoke, "capture", ["screenRecording"]);
  }

  function transformFile(
    inputPath,
    outPath,
    { maxEdge: edge, jpegQuality: quality } = {},
  ) {
    if (!inputPath || !outPath) {
      throw new LiveAdapterError(
        "invalid_paths",
        "controller adapter: capture transform needs input and out paths",
      );
    }
    const inputAbs = resolve(inputPath);
    const outAbs = resolve(outPath);
    const args = [
      "--input",
      inputAbs,
      "--out",
      outAbs,
      ...encodeArgs(edge, quality),
    ];
    const parsed = assertHelperSuccess("capture", invoke({ args }));
    const { width, height } = requireDimensions(parsed, "capture");
    requireShortSide(width, height, "capture");
    const verified = verifyOutputFile(outAbs, parsed, "capture");
    return {
      width,
      height,
      bytes: verified.bytes,
      ms: Number(parsed.ms),
      sha256: verified.sha256,
      path:
        typeof parsed.path === "string" && parsed.path ? parsed.path : outAbs,
      mode: parsed.mode === "live" ? "live" : "file",
      mime: mimeForPath(outAbs),
    };
  }

  function capture({
    outPath = null,
    maxEdge: edge,
    jpegQuality: quality,
    pid = null,
    app = null,
  } = {}) {
    let outAbs;
    if (outPath) {
      outAbs = resolve(outPath);
    } else {
      const dir = join(tmpdir(), "jev-controller-live-captures");
      mkdirSync(dir, { recursive: true });
      const stamp = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
      outAbs = join(dir, `capture-${stamp}.jpg`);
    }
    const args = ["--out", outAbs, ...encodeArgs(edge, quality)];
    if (pid != null) {
      const n = Number(pid);
      if (Number.isInteger(n) && n > 1) args.push("--pid", String(n));
    }
    if (typeof app === "string" && app.trim() !== "") {
      args.push("--app", app.trim());
    }
    const parsed = assertHelperSuccess("capture", invoke({ args }));
    const { width, height } = requireDimensions(parsed, "capture");
    requireShortSide(width, height, "capture");
    const verified = verifyOutputFile(outAbs, parsed, "capture");
    const winBounds = normalizeWindowBounds(parsed.windowBounds);
    return {
      image: {
        path: outAbs,
        sha256: verified.sha256,
        mime: mimeForPath(outAbs),
        width,
        height,
      },
      ...(winBounds ? { windowBounds: winBounds, captureScope: "window" } : {}),
    };
  }

  return { status, transformFile, capture };
}

/** Map one helper AX node ({ bbox: [x,y,w,h] }) into the perception axNodes
 *  shape ({ bbox: { x, y, w, h } }). Checkbox and switch value "1"/"0" become
 *  the checked flag perception uses for flip verification. */
export function mapAxNode(node) {
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    throw new LiveAdapterError(
      "invalid_ax_node",
      "controller adapter: AX node must be an object",
    );
  }
  const role = String(node.role ?? "").trim();
  const label = String(node.label ?? "");
  let bbox;
  if (Array.isArray(node.bbox) && node.bbox.length === 4) {
    const values = node.bbox.map(Number);
    if (!values.every(Number.isFinite)) {
      throw new LiveAdapterError(
        "invalid_ax_node",
        "controller adapter: AX node bbox needs four finite numbers",
      );
    }
    bbox = { x: values[0], y: values[1], w: values[2], h: values[3] };
  } else if (node.bbox && typeof node.bbox === "object") {
    const values = [node.bbox.x, node.bbox.y, node.bbox.w, node.bbox.h].map(
      Number,
    );
    if (!values.every(Number.isFinite)) {
      throw new LiveAdapterError(
        "invalid_ax_node",
        "controller adapter: AX node bbox needs finite x, y, w, h",
      );
    }
    bbox = { x: values[0], y: values[1], w: values[2], h: values[3] };
  } else {
    throw new LiveAdapterError(
      "invalid_ax_node",
      "controller adapter: AX node bbox missing",
    );
  }
  const mapped = {
    role,
    label,
    bbox,
    focused: node.focused === true,
    enabled: node.enabled !== false,
  };
  if (typeof node.checked === "boolean") mapped.checked = node.checked;
  if (typeof node.value === "string" && node.value.length > 0) {
    if (
      (role === "checkbox" || role === "switch") &&
      (node.value === "1" || node.value === "0") &&
      typeof node.checked !== "boolean"
    ) {
      mapped.checked = node.value === "1";
    } else {
      mapped.value = node.value;
    }
  }
  if (isValidAxPath(node.axPath)) mapped.axPath = node.axPath;
  if (typeof node.pressable === "boolean") mapped.pressable = node.pressable;
  return mapped;
}

/** Accessibility tree adapter: `dump()` maps the focused app's AX tree into
 *  perception's axNodes shape; `status()` wraps --status. */
export function createAxAdapter({
  run = null,
  maxDepth = DEFAULT_AX_MAX_DEPTH,
  maxNodes = DEFAULT_AX_MAX_NODES,
  timeoutMs = null,
  cacheRoot,
  swiftc,
  binary = null,
  runTimeoutMs = 15000,
} = {}) {
  const invoke = makeRunner("ax", {
    run,
    binary,
    cacheRoot,
    swiftc,
    timeoutMs: runTimeoutMs,
  });

  function status() {
    return runStatus(invoke, "ax", ["accessibilityTrusted"]);
  }

  function dump({
    maxDepth: depth,
    maxNodes: nodes,
    timeoutMs: callTimeoutMs,
    pid = null,
    app = null,
  } = {}) {
    let pidValue = null;
    if (pid != null) {
      const number = Number(pid);
      if (!Number.isInteger(number) || number <= 1) {
        throw new LiveAdapterError(
          "invalid_pid",
          "controller adapter: ax pid must be an integer > 1",
        );
      }
      pidValue = number;
    }
    let appValue = null;
    if (app != null) {
      if (typeof app !== "string" || !app.trim()) {
        throw new LiveAdapterError(
          "invalid_app",
          "controller adapter: ax app must be a non-empty string",
        );
      }
      appValue = app.trim();
    }
    if (pidValue !== null && appValue !== null) {
      throw new LiveAdapterError(
        "conflicting_target",
        "controller adapter: ax accepts pid or app, not both",
      );
    }
    const args = [
      "--max-depth",
      String(depth ?? maxDepth),
      "--max-nodes",
      String(nodes ?? maxNodes),
    ];
    const helperTimeout = callTimeoutMs ?? timeoutMs;
    if (helperTimeout != null) args.push("--timeout-ms", String(helperTimeout));
    if (pidValue !== null) args.push("--pid", String(pidValue));
    else if (appValue !== null) args.push("--app", appValue);
    const parsed = assertHelperSuccess("ax", invoke({ args }));
    if (!Array.isArray(parsed.nodes)) {
      throw new LiveAdapterError(
        "invalid_helper_output",
        "controller adapter: ax result needs nodes array",
      );
    }
    const width = Number(parsed.width);
    const height = Number(parsed.height);
    const dumpResult = {
      app: typeof parsed.app === "string" ? parsed.app : "",
      windowTitle:
        typeof parsed.windowTitle === "string" ? parsed.windowTitle : "",
      width: Number.isFinite(width) && width > 0 ? width : 0,
      height: Number.isFinite(height) && height > 0 ? height : 0,
      nodes: parsed.nodes.map(mapAxNode),
    };
    const pidNumber = Number(parsed.pid);
    const frontNumber = Number(parsed.frontmostPid);
    if (Number.isInteger(pidNumber) && pidNumber > 1)
      dumpResult.pid = pidNumber;
    if (Number.isInteger(frontNumber) && frontNumber > 1)
      dumpResult.frontmostPid = frontNumber;
    const bounds = normalizeWindowBounds(parsed.windowBounds);
    if (bounds) dumpResult.windowBounds = bounds;
    return dumpResult;
  }

  return { status, dump };
}

/** Input helper adapter: `status()` wraps --status; `sendPayload` runs one
 *  JSON action through stdin. */
export function createInputAdapter({
  run = null,
  cacheRoot,
  swiftc,
  binary = null,
  timeoutMs = 15000,
} = {}) {
  const invoke = makeRunner("input", {
    run,
    binary,
    cacheRoot,
    swiftc,
    timeoutMs,
  });
  function status() {
    return runStatus(invoke, "input", [
      "accessibilityTrusted",
      "postEventAccess",
    ]);
  }
  function sendPayload(payload) {
    return invoke({ input: JSON.stringify(payload) });
  }
  return { status, sendPayload };
}

function resolveSafetyPatterns(safety) {
  if (
    safety &&
    safety.forbiddenLabelPattern instanceof RegExp &&
    safety.forbiddenTextPattern instanceof RegExp
  ) {
    return {
      forbiddenLabelPattern: safety.forbiddenLabelPattern,
      forbiddenTextPattern: safety.forbiddenTextPattern,
    };
  }
  return compileSafety(safety && typeof safety === "object" ? safety : {});
}

function safetyRefusal(kind, intent, params, patterns) {
  const dangerous = intent.dangerous === true || params.dangerous === true;
  if (dangerous && (kind === "click_element" || kind === "type_text")) {
    return "safety_floor_dangerous_target";
  }
  if (kind === "click_element") {
    const labelConfirmed =
      intent.confirmed === true && intent.outcome === "confirm";
    for (const candidate of [params.label, intent.label]) {
      if (
        typeof candidate === "string" &&
        candidate &&
        patterns.forbiddenLabelPattern.test(candidate) &&
        !labelConfirmed
      ) {
        return "safety_floor_forbidden_label";
      }
    }
  }
  if (kind === "type_text") {
    const text = String(params.text ?? intent.text ?? "");
    if (patterns.forbiddenTextPattern.test(text))
      return "safety_floor_forbidden_text";
  }
  if (kind === "key") {
    const chord = String(params.chord ?? intent.chord ?? "");
    if (
      patterns.forbiddenLabelPattern.test(chord) ||
      patterns.forbiddenTextPattern.test(chord)
    ) {
      return "safety_floor_forbidden_name";
    }
  }
  if (kind === "open_app") {
    const name = String(params.name ?? "");
    if (
      patterns.forbiddenLabelPattern.test(name) ||
      patterns.forbiddenTextPattern.test(name)
    ) {
      return "safety_floor_forbidden_name";
    }
  }
  if (kind === "focus_window") {
    const title = String(params.title ?? "");
    if (
      patterns.forbiddenLabelPattern.test(title) ||
      patterns.forbiddenTextPattern.test(title)
    ) {
      return "safety_floor_forbidden_name";
    }
  }
  if (kind === "launch_binary") {
    const launchParams = validateLaunchBinaryParams({
      binary: params.binary ?? intent.binary,
      args: params.args ?? intent.args,
      cwd: params.cwd ?? intent.cwd,
    });
    if (!launchParams.ok) return launchParams.reason;
    const launchSafety = checkLaunchBinarySafety({
      ...launchParams.value,
      safety: patterns,
    });
    if (!launchSafety.ok) return launchSafety.reason;
    if (intent.confirmed !== true) return "confirmation_required";
  }
  return null;
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function readBbox(raw) {
  if (Array.isArray(raw) && raw.length === 4) {
    const values = raw.map(Number);
    return values.every(Number.isFinite) ? values : null;
  }
  if (raw && typeof raw === "object") {
    const values = [raw.x, raw.y, raw.w, raw.h].map(Number);
    return values.every(Number.isFinite) ? values : null;
  }
  return null;
}

function buildInputPayload(kind, intent, params) {
  switch (kind) {
    case "click_point": {
      const x = finiteNumber(params.x ?? intent.x);
      const y = finiteNumber(params.y ?? intent.y);
      if (x === null || y === null) return { error: "invalid_point" };
      const payload = applyInputScope({ kind, x, y }, params, intent);
      const rawAx = params.axTarget ?? intent.axTarget ?? null;
      if (rawAx && typeof rawAx === "object" && !Array.isArray(rawAx)) {
        const axPid = Number(rawAx.pid);
        if (
          Number.isInteger(axPid) &&
          axPid > 1 &&
          isValidAxPath(rawAx.axPath)
        ) {
          payload.axTarget = { pid: axPid, axPath: rawAx.axPath };
        }
      }
      return { payload };
    }
    case "click_element": {
      let axTarget = null;
      const rawAxTarget = params.axTarget ?? intent.axTarget ?? null;
      if (rawAxTarget != null) {
        if (typeof rawAxTarget !== "object" || Array.isArray(rawAxTarget)) {
          return { error: "invalid_ax_target" };
        }
        const pid = Number(rawAxTarget.pid);
        if (
          !Number.isInteger(pid) ||
          pid <= 1 ||
          !isValidAxPath(rawAxTarget.axPath)
        ) {
          return { error: "invalid_ax_target" };
        }
        axTarget = { pid, axPath: rawAxTarget.axPath };
      }
      const bbox = readBbox(params.bbox ?? intent.bbox);
      if ((params.pressable ?? intent.pressable) === false) {
        const center = resolveNonPressableClickPoint(
          {
            kind: "click_element",
            params: { ...params, bbox: bbox ?? params.bbox },
          },
          {
            pressable: false,
            bbox: bbox ?? null,
            stale: params.stale === true,
          },
        );
        if (center) {
          const payload = { kind: "click_point", x: center.x, y: center.y };
          if (axTarget) payload.axTarget = axTarget;
          applyInputScope(payload, params, intent);
          return { payload, via: center.via };
        }
      }
      let point = null;
      if (bbox) {
        const [bx, by, bw, bh] = bbox;
        point = {
          x: Math.round(bx + bw / 2),
          y: Math.round(by + bh / 2),
        };
      } else {
        const x = finiteNumber(params.x ?? intent.x);
        const y = finiteNumber(params.y ?? intent.y);
        if (x !== null && y !== null) point = { x, y };
      }
      if (axTarget) {
        const payload = { kind };
        if (point) {
          payload.x = point.x;
          payload.y = point.y;
        }
        if (bbox) payload.bbox = bbox;
        payload.axTarget = axTarget;
        if (params.allowCoordinateFallback === true) {
          payload.allowCoordinateFallback = true;
        }
        return { payload };
      }
      if (bbox) {
        return {
          payload: { kind, x: point.x, y: point.y, bbox },
        };
      }
      if (!point) return { error: "bbox_missing" };
      return { payload: { kind, x: point.x, y: point.y } };
    }
    case "type_text": {
      if (typeof params.text !== "string") return { error: "invalid_text" };
      return {
        payload: applyInputScope({ kind, text: params.text }, params, intent),
      };
    }
    case "key": {
      const chord = String(params.chord ?? "").trim();
      if (!chord) return { error: "unknown_key_chord" };
      const payload = { kind, chord };
      const rawHold = params.holdMs ?? intent.holdMs;
      if (rawHold !== undefined && rawHold !== null) {
        const hold = Number(rawHold);
        if (!Number.isFinite(hold) || hold < 0 || hold > 3000) {
          return { error: "invalid_hold_ms" };
        }
        payload.holdMs = hold;
      }
      return { payload: applyInputScope(payload, params, intent) };
    }
    case "scroll": {
      const dx = finiteNumber(params.dx ?? 0) ?? 0;
      const dy = finiteNumber(params.dy ?? 0) ?? 0;
      return { payload: { kind, dx, dy } };
    }
    case "open_app": {
      const name = String(params.name ?? "").trim();
      const path = typeof params.path === "string" ? params.path : null;
      if (!name && !path) return { error: "app_name_missing" };
      const payload = { kind, name };
      if (path) payload.path = path;
      return { payload };
    }
    case "focus_window": {
      const title = String(params.title ?? params.name ?? "").trim();
      const payload = { kind, title };
      if (typeof params.app === "string" && params.app)
        payload.app = params.app;
      if (params.allWindows === true) payload.allWindows = true;
      const scopePid = finiteNumber(
        params.pid ?? params.targetPid ?? intent.pid,
      );
      if (scopePid !== null && Number.isInteger(scopePid) && scopePid > 1) {
        payload.pid = scopePid;
      }
      return { payload };
    }
    case "read_screen":
      return { payload: { kind } };
    default:
      return { error: "unsupported_action" };
  }
}

/**
 * Live sender implementing the executor's sender(intent) contract. Disabled by
 * default: an intent returns { ok: false, refused: true, reason: "live_disabled" }
 * and the helper is never invoked. When enabled it re-checks the safety floor
 * on the intent (same config patterns as the executor) before any event, maps
 * the intent to one input.swift JSON action, and reports the helper result.
 */
export function createLiveSender({
  run = null,
  enabled = false,
  safety = null,
  cacheRoot,
  swiftc,
  binary = null,
  timeoutMs = 15000,
  launchBinary = null,
} = {}) {
  const patterns = resolveSafetyPatterns(safety);
  const invoke = makeRunner("input", {
    run,
    binary,
    cacheRoot,
    swiftc,
    timeoutMs,
  });
  let resolvedLaunch = null;

  function launchImpl() {
    if (!resolvedLaunch) {
      const source = launchBinary ?? createLaunchBinaryAdapter();
      resolvedLaunch =
        typeof source === "function" ? source : source.launchBinary;
    }
    return resolvedLaunch;
  }

  function sendLaunchBinary(normalized, params) {
    const validated = validateLaunchBinaryParams({
      binary: params.binary ?? normalized.binary,
      args: params.args ?? normalized.args,
      cwd: params.cwd ?? normalized.cwd,
    });
    if (!validated.ok) {
      return Promise.resolve({
        ok: false,
        refused: true,
        reason: validated.reason,
      });
    }
    const value = validated.value;
    const launchInput = {
      binary: value.binary,
      args: value.args,
      ...(value.cwd !== null ? { cwd: value.cwd } : {}),
    };
    return Promise.resolve()
      .then(() => launchImpl()(launchInput))
      .then(
        (result) => {
          if (result && result.ok === true) {
            return {
              ok: true,
              kind: "launch_binary",
              pid: result.pid ?? null,
              running: result.running === true,
              binary: result.binary ?? value.binary,
              argsCount: result.argsCount ?? value.args.length,
              ...(Number.isInteger(result.exitCode)
                ? { exitCode: result.exitCode }
                : {}),
            };
          }
          const reason = result?.error ?? "launch_spawn_failed";
          return {
            ok: false,
            refused: false,
            reason,
            error: reason,
            ...(Number.isInteger(result?.exitCode)
              ? { exitCode: result.exitCode }
              : {}),
            ...(result?.stderrTail
              ? { stderrTail: String(result.stderrTail).slice(-1000) }
              : {}),
          };
        },
        (err) => ({
          ok: false,
          refused: false,
          reason: "launch_spawn_failed",
          error: String(err?.message ?? err).slice(0, 200),
        }),
      );
  }

  function sender(intent) {
    if (enabled !== true) {
      return { ok: false, refused: true, reason: "live_disabled" };
    }
    const normalized = intent && typeof intent === "object" ? intent : {};
    const kind =
      typeof normalized.kind === "string" && normalized.kind
        ? normalized.kind
        : typeof normalized.action === "string" && normalized.action
          ? normalized.action
          : null;
    const params =
      normalized.params &&
      typeof normalized.params === "object" &&
      !Array.isArray(normalized.params)
        ? normalized.params
        : {};
    if (kind === "stop") {
      return { ok: true, kind: "stop", ms: 0 };
    }
    const refusal = safetyRefusal(kind, normalized, params, patterns);
    if (refusal) {
      return {
        ok: false,
        refused: true,
        safetyViolation: refusal !== "confirmation_required",
        reason: refusal,
      };
    }
    if (kind === "launch_binary") {
      return sendLaunchBinary(normalized, params);
    }
    const built = buildInputPayload(kind, normalized, params);
    if (built.error) {
      return { ok: false, refused: true, reason: built.error };
    }
    let result;
    try {
      result = invoke({ input: JSON.stringify(built.payload) });
    } catch (err) {
      return {
        ok: false,
        refused: false,
        reason: "input_error",
        error: String(err?.message ?? err),
      };
    }
    const signal =
      typeof result?.signal === "string" && result.signal
        ? result.signal
        : null;
    const status =
      result?.status === null || result?.status === undefined
        ? signal
          ? -1
          : 1
        : Number(result.status);
    let parsed = null;
    const stdout = String(result?.stdout ?? "").trim();
    if (stdout) {
      try {
        parsed = JSON.parse(stdout);
      } catch {
        parsed = null;
      }
    }
    if (status === 0 && parsed && parsed.ok === true) {
      return {
        ok: true,
        kind: typeof parsed.kind === "string" ? parsed.kind : kind,
        ms: typeof parsed.ms === "number" ? parsed.ms : null,
        ...(built.via ? { via: built.via } : {}),
        ...(typeof parsed.method === "string" && parsed.method
          ? { method: parsed.method }
          : {}),
      };
    }
    if (
      status === 3 ||
      parsed?.error === "accessibility_not_granted" ||
      parsed?.error === "screen_recording_not_granted"
    ) {
      return { ok: false, refused: false, reason: "accessibility_not_granted" };
    }
    const stderr = String(result?.stderr ?? "").trim();
    if (signal) {
      return {
        ok: false,
        refused: false,
        reason: `input_signal_${signal}`,
        signal,
        ...(stderr ? { error: stderr.slice(0, 300) } : {}),
      };
    }
    const reason =
      parsed && typeof parsed.error === "string" && parsed.error
        ? parsed.error
        : status === 0
          ? "helper_refused"
          : `input_failed_${status}`;
    if (!parsed?.error && stderr) {
      return { ok: false, refused: false, reason, error: stderr.slice(0, 300) };
    }
    return { ok: false, refused: false, reason };
  }

  sender.enabled = enabled === true;
  return sender;
}

function roundMs(value) {
  return Math.round(value * 100) / 100;
}

function applyInputScope(payload, params, intent) {
  const scopePid = finiteNumber(
    params.pid ?? params.targetPid ?? intent.pid ?? params.axTarget?.pid,
  );
  if (scopePid !== null && Number.isInteger(scopePid) && scopePid > 1) {
    payload.pid = scopePid;
    if (params.focusIfNeeded === true || intent.focusIfNeeded === true) {
      payload.focusIfNeeded = true;
    }
  }
  return payload;
}

function resolveCaptureResult(capture, target = {}) {
  let result;
  if (typeof capture === "function") result = capture(target);
  else if (capture && typeof capture.capture === "function")
    result = capture.capture(target);
  else result = capture;
  if (!result || typeof result !== "object") {
    throw new LiveAdapterError(
      "capture_missing",
      "controller live: capture returned no frame",
    );
  }
  const image = result.image ?? result;
  if (
    !image ||
    typeof image !== "object" ||
    typeof image.path !== "string" ||
    !image.path
  ) {
    throw new LiveAdapterError(
      "capture_missing",
      "controller live: capture frame needs image.path",
    );
  }
  if (typeof image.sha256 !== "string" || !image.sha256) {
    throw new LiveAdapterError(
      "capture_missing",
      "controller live: capture frame needs image.sha256",
    );
  }
  const width = Number(image.width);
  const height = Number(image.height);
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    throw new LiveAdapterError(
      "capture_missing",
      "controller live: capture frame needs image width and height",
    );
  }
  const capBounds = normalizeWindowBounds(
    result.windowBounds ?? image.windowBounds,
  );
  return {
    image: {
      path: image.path,
      sha256: image.sha256,
      mime:
        typeof image.mime === "string" && image.mime
          ? image.mime
          : mimeForPath(image.path),
      width,
      height,
    },
    ...(capBounds ? { windowBounds: capBounds, captureScope: "window" } : {}),
  };
}

function dumpSelectorArgs(pid, app) {
  const args = {};
  if (pid != null) {
    const number = Number(pid);
    if (!Number.isInteger(number) || number <= 1) {
      throw new LiveAdapterError(
        "invalid_pid",
        "controller live: pid must be an integer > 1",
      );
    }
    args.pid = number;
  }
  if (typeof app === "string" && app.trim() !== "") args.app = app.trim();
  return args;
}

function resolveAxResult(ax, { pid = null, app = "" } = {}) {
  const args = dumpSelectorArgs(pid, app);
  let result;
  if (typeof ax === "function") result = ax(args);
  else if (ax && typeof ax.dump === "function") result = ax.dump(args);
  else result = ax;
  if (!result || typeof result !== "object") {
    throw new LiveAdapterError(
      "ax_missing",
      "controller live: AX dump missing",
    );
  }
  const nodes = Array.isArray(result.nodes)
    ? result.nodes
    : Array.isArray(result.axNodes)
      ? result.axNodes
      : null;
  if (!nodes) {
    throw new LiveAdapterError(
      "ax_missing",
      "controller live: AX dump needs a nodes array",
    );
  }
  const pidNumber = Number(result.pid);
  const frontNumber = Number(result.frontmostPid);
  return {
    app: typeof result.app === "string" ? result.app : "",
    windowTitle:
      typeof result.windowTitle === "string" ? result.windowTitle : "",
    width: Number(result.width),
    height: Number(result.height),
    nodes,
    pid: Number.isInteger(pidNumber) && pidNumber > 1 ? pidNumber : null,
    frontmostPid:
      Number.isInteger(frontNumber) && frontNumber > 1 ? frontNumber : null,
    windowBounds: normalizeWindowBounds(result.windowBounds),
  };
}

function resolveLiveFrameInputs(capture, ax, target = {}) {
  const captureStarted = performance.now();
  const hasPid =
    target &&
    target.pid !== null &&
    target.pid !== undefined &&
    target.pid !== "";
  // Adapters enforce pid XOR app on ax dump; pid is authoritative when both
  // are given, while callers still pass target.app for the state label.
  const selector = hasPid
    ? { pid: target.pid, app: "" }
    : { pid: null, app: target?.app ?? "" };
  const captured = resolveCaptureResult(capture, selector);
  const captureMs = performance.now() - captureStarted;
  const axStarted = performance.now();
  const dumped = resolveAxResult(ax, selector);
  const axMs = performance.now() - axStarted;
  return { captured, captureMs, dumped, axMs };
}

// When capture returned a window-only image, OCR boxes are window-local in
// window points while AX boxes are already global. AX elements come first in
// buildState's merged list (OCR dedup only drops OCR records), so shift only
// elements after axCount and record window origin/size for click_point.
function applyWindowCaptureScope(state, axCount, capBounds) {
  if (!capBounds || !state || typeof state !== "object") return;
  const ox = Math.round(capBounds.x);
  const oy = Math.round(capBounds.y);
  const items = Array.isArray(state.elements) ? state.elements : [];
  for (let i = Math.max(0, axCount); i < items.length; i++) {
    const b = items[i]?.bbox;
    if (Array.isArray(b) && b.length >= 4) {
      items[i].bbox = [b[0] + ox, b[1] + oy, b[2], b[3]];
    }
  }
  state.screen = {
    width: Math.round(capBounds.w),
    height: Math.round(capBounds.h),
  };
  state.captureScope = "window";
  state.windowBounds = {
    x: capBounds.x,
    y: capBounds.y,
    w: capBounds.w,
    h: capBounds.h,
  };
}

function liveResult({
  state,
  image,
  screenshot,
  seq,
  captureMs,
  axMs,
  ocrMs,
  buildMs,
  started,
  elementRefs = null,
}) {
  const totalMs = performance.now() - started;
  const frame = {
    seq,
    tMs: roundMs(totalMs),
    state,
    image,
    screenshot,
  };
  if (elementRefs && Object.keys(elementRefs).length > 0) {
    frame.elementRefs = elementRefs;
  }
  return {
    state,
    frame,
    timing: {
      captureMs: roundMs(captureMs),
      axMs: roundMs(axMs),
      ocrMs: roundMs(ocrMs),
      buildMs: roundMs(buildMs),
      totalMs: roundMs(totalMs),
    },
  };
}

function perceiveLiveSync({
  capture = null,
  ax = null,
  ocr = null,
  app = "",
  windowTitle = "",
  pid = null,
  ocrFallbackBelow = DEFAULT_OCR_FALLBACK_BELOW,
  caps = {},
  languages = DEFAULT_LANGUAGES,
  fast = false,
  seq = 0,
} = {}) {
  const threshold = Number.isFinite(ocrFallbackBelow)
    ? ocrFallbackBelow
    : DEFAULT_OCR_FALLBACK_BELOW;
  const started = performance.now();
  const { captured, captureMs, dumped, axMs } = resolveLiveFrameInputs(
    capture,
    ax,
    { pid, app },
  );
  const image = captured.image;
  const capBounds = captured.windowBounds ?? null;
  const appName = app || dumped.app || "";
  const title = windowTitle || dumped.windowTitle || "";
  const axNodes = dumped.nodes;
  const screenshot = { path: image.path, sha256: image.sha256 };
  const screen = capBounds
    ? { width: Math.round(capBounds.w), height: Math.round(capBounds.h) }
    : dumped.width > 0 && dumped.height > 0
      ? { width: dumped.width, height: dumped.height }
      : { width: image.width, height: image.height };
  const ocrWidth = capBounds ? capBounds.w : image.width;
  const ocrHeight = capBounds ? capBounds.h : image.height;
  const elementRefs = {};
  const scope = {
    targetPid: dumped.pid,
    frontmostPid: dumped.frontmostPid,
    windowBounds: capBounds
      ? { x: 0, y: 0, w: capBounds.w, h: capBounds.h }
      : dumped.windowBounds,
    elementRefs,
  };

  let state;
  let ocrMs = 0;
  let buildMs = 0;
  if (axNodes.length < threshold) {
    const built = perceive({
      image: image.path,
      app: appName,
      windowTitle: title,
      width: ocrWidth,
      height: ocrHeight,
      screen,
      axNodes,
      screenshot,
      caps,
      languages,
      fast,
      runOcr: typeof ocr === "function" ? ocr : undefined,
      ...scope,
    });
    ocrMs = built.timing?.ocrMs ?? 0;
    buildMs = built.timing?.buildMs ?? 0;
    state = built.state;
  } else {
    const buildStarted = performance.now();
    state = buildState({
      app: appName,
      windowTitle: title,
      width: ocrWidth,
      height: ocrHeight,
      screen,
      ocrLines: [],
      axNodes,
      screenshot,
      caps,
      ...scope,
    });
    buildMs = performance.now() - buildStarted;
  }
  applyWindowCaptureScope(state, axNodes.length, capBounds);
  return liveResult({
    state,
    image,
    screenshot,
    seq,
    captureMs,
    axMs,
    ocrMs,
    buildMs,
    started,
    elementRefs,
  });
}

async function perceiveLiveViaRunner({
  capture = null,
  ax = null,
  ocrRunner = null,
  app = "",
  windowTitle = "",
  pid = null,
  ocrFallbackBelow = DEFAULT_OCR_FALLBACK_BELOW,
  caps = {},
  languages = DEFAULT_LANGUAGES,
  fast = false,
  seq = 0,
} = {}) {
  const threshold = Number.isFinite(ocrFallbackBelow)
    ? ocrFallbackBelow
    : DEFAULT_OCR_FALLBACK_BELOW;
  const started = performance.now();
  const { captured, captureMs, dumped, axMs } = resolveLiveFrameInputs(
    capture,
    ax,
    { pid, app },
  );
  const image = captured.image;
  const capBounds = captured.windowBounds ?? null;
  const appName = app || dumped.app || "";
  const title = windowTitle || dumped.windowTitle || "";
  const axNodes = dumped.nodes;
  const screenshot = { path: image.path, sha256: image.sha256 };
  const screen = capBounds
    ? { width: Math.round(capBounds.w), height: Math.round(capBounds.h) }
    : dumped.width > 0 && dumped.height > 0
      ? { width: dumped.width, height: dumped.height }
      : { width: image.width, height: image.height };
  const ocrWidth = capBounds ? capBounds.w : image.width;
  const ocrHeight = capBounds ? capBounds.h : image.height;
  const elementRefs = {};
  const scope = {
    targetPid: dumped.pid,
    frontmostPid: dumped.frontmostPid,
    windowBounds: capBounds
      ? { x: 0, y: 0, w: capBounds.w, h: capBounds.h }
      : dumped.windowBounds,
    elementRefs,
  };

  let state;
  let ocrMs = 0;
  let buildMs = 0;
  if (axNodes.length < threshold) {
    const ocrStarted = performance.now();
    const items = await ocrRunner.run([image.path], { fast, languages });
    ocrMs = performance.now() - ocrStarted;
    const item = Array.isArray(items) ? items[0] : null;
    if (!item) {
      throw new LiveAdapterError(
        "ocr_missing",
        "controller live: persistent OCR runner returned no result",
      );
    }
    if (!item.ok) {
      throw new LiveAdapterError(
        "ocr_failed",
        `controller live: OCR failed: ${item.error ?? "unknown error"}`,
      );
    }
    const buildStarted = performance.now();
    state = buildState({
      app: appName,
      windowTitle: title,
      width: capBounds ? ocrWidth : (item.width ?? image.width),
      height: capBounds ? ocrHeight : (item.height ?? image.height),
      screen,
      ocrLines: item.lines ?? [],
      axNodes,
      screenshot,
      caps,
      ...scope,
    });
    buildMs = performance.now() - buildStarted;
  } else {
    const buildStarted = performance.now();
    state = buildState({
      app: appName,
      windowTitle: title,
      width: ocrWidth,
      height: ocrHeight,
      screen,
      ocrLines: [],
      axNodes,
      screenshot,
      caps,
      ...scope,
    });
    buildMs = performance.now() - buildStarted;
  }
  applyWindowCaptureScope(state, axNodes.length, capBounds);
  return liveResult({
    state,
    image,
    screenshot,
    seq,
    captureMs,
    axMs,
    ocrMs,
    buildMs,
    started,
    elementRefs,
  });
}

/**
 * Compose one live perception frame: capture, AX dump, buildState, and OCR
 * only as a fallback when the AX tree has fewer than ocrFallbackBelow nodes.
 * `capture` and `ax` accept an adapter, a function, or an already-built
 * result; `ocr` is a perception runOcr-shaped runner. `ocrRunner` is an
 * optional resident helper handle ({ run, close, stats }): when supplied the
 * frame uses its run([path], { fast, languages }) and returns a Promise, and
 * without it the call stays synchronous over the injected `ocr` runner.
 */
export function perceiveLive(options = {}) {
  if (options.ocrRunner && typeof options.ocrRunner.run === "function") {
    return perceiveLiveViaRunner(options);
  }
  return perceiveLiveSync(options);
}

function collectOcrText(source) {
  if (typeof source === "string") return source;
  if (Array.isArray(source)) {
    return source
      .map((line) =>
        typeof line === "string"
          ? line
          : String(line?.text ?? line?.label ?? ""),
      )
      .filter(Boolean)
      .join("\n");
  }
  if (source && typeof source === "object") {
    return collectOcrText(source.lines ?? source.text ?? "");
  }
  return "";
}

/**
 * Build the injected `verifyThinText` function for createExecutor on live
 * compositions: window-scoped capture (pid target, max edge 1280 default)
 * into a private temp dir plus persistent OCR, bounded by timeoutMs and
 * cleaned up on every exit path. Returns async ({ targetText, pid, ... }) =>
 * Promise<{ ok: boolean, text?: string, reason?: string }>.
 */
export function createThinTextVerifier({
  capture = null,
  ocrRunner = null,
  runOcr = null,
  maxEdge = 1280,
  timeoutMs = 6000,
  languages = DEFAULT_LANGUAGES,
  fast = false,
} = {}) {
  let lazyRunner = null;
  let lazyCapture = null;
  const edge = Number.isFinite(maxEdge) && maxEdge > 0 ? maxEdge : 1280;
  const limitMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : 6000;

  async function runOnce(context, workDir) {
    const outPath = join(workDir, "capture.jpg");
    const cap =
      capture ?? (lazyCapture ??= createCaptureAdapter({ maxEdge: edge }));
    const target = {
      maxEdge: edge,
      outPath,
      ...(context?.pid != null ? { pid: context.pid } : {}),
    };
    const captured = resolveCaptureResult(cap, target);
    const imagePath = captured.image.path;
    if (typeof runOcr === "function") {
      const raw = await runOcr({ image: imagePath, languages, fast });
      return { ok: true, text: collectOcrText(raw) };
    }
    const runner =
      ocrRunner ??
      (lazyRunner ??= createPersistentOcrRunner({
        requestTimeoutMs: Math.max(2000, limitMs),
      }));
    const items = await runner.run([imagePath], { fast, languages });
    const item = Array.isArray(items) ? items[0] : null;
    if (!item || item.ok === false) {
      return { ok: false, reason: "ocr_failed" };
    }
    return { ok: true, text: collectOcrText(item.lines ?? item) };
  }

  return async function verifyThinText(context = {}) {
    const workDir = mkdtempSync(join(tmpdir(), "controller-thin-ocr-"));
    let timer = null;
    const timeoutPromise = new Promise((resolveTimeout) => {
      timer = setTimeout(
        () => resolveTimeout({ ok: false, reason: "ocr_timeout" }),
        limitMs,
      );
    });
    const workPromise = Promise.resolve()
      .then(() => runOnce(context, workDir))
      .catch(() => ({ ok: false, reason: "ocr_error" }));
    try {
      return await Promise.race([workPromise, timeoutPromise]);
    } finally {
      if (timer !== null) clearTimeout(timer);
      try {
        rmSync(workDir, { recursive: true, force: true });
      } catch {
        // Temp screenshot cleanup is best effort and must not mask OCR result.
      }
    }
  };
}
