// Perception state builder for the JEV controller: merges an injected AX node
// list with normalized OCR lines into the compacted ControllerState the
// controller consumes. Pure functions over caller-supplied input; the only
// system touch is spawning the compiled Vision OCR helper (ocr.swift) in the
// CLI and in the default runner. No screen capture, no accessibility API, no
// permission prompt lives here.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

// Caps from the design's state compaction rules.
export const DEFAULT_CAPS = {
  maxElements: 120,
  maxLabelChars: 200,
  maxValueChars: 200,
};

export const DEFAULT_LANGUAGES = ["ru-RU", "en-US"];

export const AX_PATH_PATTERN = /^\d+(\.\d+){0,31}$/;
export const AX_PATH_MAX_LENGTH = 120;

/** True when an AX child-index path is syntactically usable by input.swift. */
export function isValidAxPath(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= AX_PATH_MAX_LENGTH &&
    AX_PATH_PATTERN.test(value)
  );
}

/** Normalize an AX window rectangle from [x, y, w, h] or { x, y, w, h }. */
export function normalizeWindowBounds(raw) {
  if (!raw) return null;
  let values;
  if (Array.isArray(raw) && raw.length === 4) {
    values = raw.map(Number);
  } else if (typeof raw === "object") {
    values = [raw.x, raw.y, raw.w, raw.h].map(Number);
  } else {
    return null;
  }
  if (!values.every(Number.isFinite)) return null;
  const [x, y, w, h] = values;
  if (w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

// An OCR line counts as a duplicate of an AX node when the normalized labels
// match and the boxes cover at least this fraction of the smaller box.
export const DUPLICATE_OVERLAP_RATIO = 0.25;

export const OCR_SWIFT_PATH = fileURLToPath(
  new URL("./ocr.swift", import.meta.url),
);

/** Collapse whitespace to one line and cap at maxChars. */
export function oneLine(text, maxChars = DEFAULT_CAPS.maxLabelChars) {
  const flat = String(text ?? "")
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > maxChars ? flat.slice(0, maxChars) : flat;
}

/** Label form used for dedupe: one line, trimmed, lowercase. */
export function normalizeLabel(text) {
  return String(text ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function roundMs(ms) {
  return Number(ms.toFixed(3));
}

/** Fraction of the smaller box covered by the intersection of two pixel
 *  boxes given as [x, y, w, h]. Returns 0 when either box is degenerate. */
export function overlapRatio(a, b) {
  const ix = Math.max(
    0,
    Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]),
  );
  const iy = Math.max(
    0,
    Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]),
  );
  const intersection = ix * iy;
  const smaller = Math.min(a[2] * a[3], b[2] * b[3]);
  if (smaller <= 0) return intersection > 0 ? 1 : 0;
  return intersection / smaller;
}

/** Convert one OCR line's normalized top-left bbox to rounded pixel [x, y, w, h]. */
export function ocrBoxToPixels(bbox, width, height) {
  if (!bbox || typeof bbox !== "object") {
    throw new Error("perception: OCR line bbox must be { x, y, w, h }");
  }
  const values = [bbox.x, bbox.y, bbox.w, bbox.h].map(Number);
  if (!values.every(Number.isFinite)) {
    throw new Error("perception: OCR line bbox needs finite x, y, w, h");
  }
  const [nx, ny, nw, nh] = values;
  if (![nx, ny, nw, nh].every((v) => v >= 0 && v <= 1)) {
    throw new Error("perception: OCR line bbox must be normalized 0..1");
  }
  if (nx + nw > 1.000001 || ny + nh > 1.000001) {
    throw new Error(
      "perception: OCR line bbox must be normalized 0..1 and fit the image (x+w<=1, y+h<=1)",
    );
  }
  if (
    !Number.isFinite(Number(width)) ||
    !Number.isFinite(Number(height)) ||
    width <= 0 ||
    height <= 0
  ) {
    throw new Error(
      "perception: image width and height are required for OCR lines",
    );
  }
  return [
    Math.round(nx * width),
    Math.round(ny * height),
    Math.round(nw * width),
    Math.round(nh * height),
  ];
}

function axBboxPixels(node) {
  const b = node?.bbox;
  if (!b || typeof b !== "object") {
    throw new Error("perception: AX node bbox must be { x, y, w, h }");
  }
  const values = [b.x, b.y, b.w, b.h].map(Number);
  if (!values.every(Number.isFinite)) {
    throw new Error("perception: AX node bbox needs finite x, y, w, h");
  }
  return values.map((v) => Math.round(v));
}

/**
 * Build the ControllerState controller.mjs consumes from fixture-shaped AX
 * nodes and OCR lines.
 *
 * Order and identity: AX nodes first in AX order, then OCR-only lines in
 * their order; ids are assigned e1, e2, ... after the merge. An OCR line whose
 * normalized label matches an AX node and whose pixel box covers at least
 * DUPLICATE_OVERLAP_RATIO of the smaller box is dropped as a duplicate.
 *
 * `dangerous` is pass-through only: an AX node (or a caller-marked OCR line)
 * sets it with `dangerous: true`. A red button's visible label does not set
 * `dangerous`, because OCR yields text and a box, not control semantics.
 *
 * `checked` and `value` come from the AX node; value is capped at
 * maxValueChars, labels at maxLabelChars. Elements beyond maxElements are cut
 * and `truncated: true` plus `elements_total` admit the gap.
 */
const PRIORITY_INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "checkbox",
  "radio",
  "tab",
  "textbox",
  "textfield",
  "combobox",
  "searchfield",
  "slider",
  "switch",
  "stepper",
]);

// Under the maxElements cap a raw DFS prefix fills up with sidebar rows and
// unlabeled wrappers before message content or main controls appear. Rank
// informative records higher, then restore original DFS order among kept ones.
function elementCompactionPriority(record) {
  const role = String(record?.role ?? "").toLowerCase();
  const hasText = Boolean(
    (typeof record?.label === "string" && record.label.trim()) ||
    (typeof record?.value === "string" && record.value.trim()),
  );
  if (record?.focused === true) return 4;
  if ((role === "text" && hasText) || PRIORITY_INTERACTIVE_ROLES.has(role)) {
    return 3;
  }
  if (record?.pressable === true || hasText) return 2;
  return 1;
}

export function buildState({
  app = "",
  windowTitle = "",
  width,
  height,
  screen = null,
  ocrLines = [],
  axNodes = [],
  screenshot = null,
  status = null,
  caps = {},
  targetPid = null,
  frontmostPid = null,
  windowBounds = null,
  elementRefs = null,
} = {}) {
  if (!Array.isArray(axNodes)) {
    throw new Error("perception: axNodes must be an array");
  }
  if (!Array.isArray(ocrLines)) {
    throw new Error("perception: ocrLines must be an array");
  }
  const limit = { ...DEFAULT_CAPS, ...caps };
  const pidOf = (value) => {
    const number = Number(value);
    return Number.isInteger(number) && number > 1 ? number : null;
  };
  const resolvedTargetPid = pidOf(targetPid);
  const resolvedFrontmostPid = pidOf(frontmostPid);
  const bounds = normalizeWindowBounds(windowBounds);
  // A targeted dump of a non-frontmost app brings AX boxes in global points
  // while the capture still shows whatever is on screen. OCR lines outside
  // that app's window are therefore another window's text, not its controls.
  const scoped =
    resolvedTargetPid !== null &&
    resolvedFrontmostPid !== null &&
    resolvedTargetPid !== resolvedFrontmostPid;
  const refsTarget =
    elementRefs && typeof elementRefs === "object" ? elementRefs : null;

  const axRecords = axNodes.map((node, index) => {
    if (!node || typeof node !== "object") {
      throw new Error(`perception: AX node ${index} must be an object`);
    }
    const role = String(node.role ?? "").trim() || "text";
    const label = oneLine(node.label ?? "", limit.maxLabelChars);
    const record = {
      kind: "ax",
      role,
      label,
      bbox: axBboxPixels(node),
      focused: node.focused === true,
    };
    if (typeof node.checked === "boolean") record.checked = node.checked;
    if (typeof node.value === "string" && node.value.length > 0) {
      record.value = oneLine(node.value, limit.maxValueChars);
    }
    if (node.dangerous === true) record.dangerous = true;
    if (isValidAxPath(node.axPath)) record.axPath = node.axPath;
    if (typeof node.pressable === "boolean") record.pressable = node.pressable;
    const nodePid = pidOf(node.pid);
    if (nodePid !== null) record.pid = nodePid;
    return record;
  });

  const ocrRecords = [];
  for (const line of ocrLines) {
    if (!line || typeof line !== "object") {
      throw new Error("perception: each OCR line must be an object");
    }
    const label = oneLine(line.text ?? "", limit.maxLabelChars);
    if (!label) continue;
    const bbox = ocrBoxToPixels(line.bbox, width, height);
    if (scoped && bounds) {
      const [bx, by, bw, bh] = bbox;
      const tolerance = 2;
      const inside =
        bx >= bounds.x - tolerance &&
        by >= bounds.y - tolerance &&
        bx + bw <= bounds.x + bounds.w + tolerance &&
        by + bh <= bounds.y + bounds.h + tolerance;
      if (!inside) continue;
    }
    const key = normalizeLabel(label);
    const duplicate = axRecords.some(
      (record) =>
        normalizeLabel(record.label) === key &&
        overlapRatio(record.bbox, bbox) >= DUPLICATE_OVERLAP_RATIO,
    );
    if (duplicate) continue;
    const record = { kind: "ocr", role: "text", label, bbox };
    if (line.dangerous === true) record.dangerous = true;
    ocrRecords.push(record);
  }

  const merged = [...axRecords, ...ocrRecords];
  const elementsTotal = merged.length;
  const truncated = merged.length > limit.maxElements;
  let kept = merged;
  if (truncated) {
    const ranked = merged.map((record, index) => ({
      index,
      priority: elementCompactionPriority(record),
    }));
    ranked.sort((a, b) => b.priority - a.priority || a.index - b.index);
    const chosenIndices = ranked
      .slice(0, limit.maxElements)
      .map((entry) => entry.index)
      .sort((a, b) => a - b);
    kept = chosenIndices.map((index) => merged[index]);
  }

  const elements = kept.map((record, i) => {
    const id = `e${i + 1}`;
    record.id = id;
    const element = {
      id,
      role: record.role,
      label: record.label,
      bbox: record.bbox,
    };
    if (record.checked !== undefined) element.checked = record.checked;
    if (record.value !== undefined) element.value = record.value;
    if (record.dangerous === true) element.dangerous = true;
    if (record.pressable !== undefined) element.pressable = record.pressable;
    return element;
  });

  const focusedRecord = kept.find(
    (record) => record.kind === "ax" && record.focused,
  );
  const focused = focusedRecord
    ? {
        id: focusedRecord.id,
        role: focusedRecord.role,
        label: focusedRecord.label,
        ...(focusedRecord.value !== undefined
          ? { value: focusedRecord.value }
          : {}),
      }
    : null;

  const state = {
    app: oneLine(app, 200),
    window_title: oneLine(windowTitle, 200),
    focused,
    elements,
    elements_total: elementsTotal,
    truncated,
  };
  if (resolvedTargetPid !== null) state.target_pid = resolvedTargetPid;
  if (typeof status === "string" && status.trim()) {
    state.status = oneLine(status, 200);
  }
  if (screenshot) {
    state.screenshot = {
      path: String(screenshot.path ?? ""),
      sha256: String(screenshot.sha256 ?? ""),
    };
  }
  if (screen && typeof screen === "object") {
    const screenWidth = Number(screen.width ?? screen.w);
    const screenHeight = Number(screen.height ?? screen.h);
    if (
      Number.isFinite(screenWidth) &&
      Number.isFinite(screenHeight) &&
      screenWidth > 0 &&
      screenHeight > 0
    ) {
      state.screen = {
        width: Math.round(screenWidth),
        height: Math.round(screenHeight),
      };
    }
  }
  // AX identity stays off state.elements (prompt cost) and lives beside the
  // clickable bbox: id -> { pid, axPath, role, label, bbox, pressable }.
  const refs = {};
  kept.forEach((record, i) => {
    if (record.kind !== "ax" || !record.axPath) return;
    const id = `e${i + 1}`;
    refs[id] = {
      pid: resolvedTargetPid ?? record.pid ?? null,
      axPath: record.axPath,
      role: record.role,
      label: record.label,
      bbox: [...record.bbox],
      pressable: record.pressable === true,
    };
  });
  if (refsTarget && Object.keys(refs).length > 0) {
    Object.assign(refsTarget, refs);
  }
  if (Object.keys(refs).length > 0) {
    Object.defineProperty(state, "elementRefs", {
      value: refs,
      enumerable: false,
      configurable: true,
      writable: false,
    });
  }
  return state;
}

/** JSON with object keys sorted at every depth, so the same state hashes the
 *  same bytes regardless of how it was assembled. */
export function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Stable sha256 of a ControllerState. */
export function stateHash(state) {
  return createHash("sha256")
    .update(canonicalJson(state ?? {}))
    .digest("hex");
}

// ── Vision OCR helper ───────────────────────────────────────────────────────

/** Temp cache root for the compiled helper. */
export function defaultCacheRoot() {
  return join(tmpdir(), "jev-perception-ocr");
}

/** Compiled binary path keyed by the source hash, so an edited ocr.swift
 *  recompiles and an unchanged one is reused. */
export function ocrBinaryPath({
  sourcePath = OCR_SWIFT_PATH,
  cacheRoot = defaultCacheRoot(),
} = {}) {
  const source = readFileSync(sourcePath);
  const key = createHash("sha256").update(source).digest("hex").slice(0, 16);
  return { binary: join(cacheRoot, `ocr-${key}`), key, sourcePath, cacheRoot };
}

/** Compile ocr.swift once into the cache dir; a later call reuses the binary. */
export function ensureOcrBinary({
  sourcePath = OCR_SWIFT_PATH,
  cacheRoot = defaultCacheRoot(),
  swiftc = "swiftc",
} = {}) {
  const { binary, sourcePath: source } = ocrBinaryPath({
    sourcePath,
    cacheRoot,
  });
  if (existsSync(binary)) return { binary, compiled: false };
  mkdirSync(dirname(binary), { recursive: true });
  const tempOut = `${binary}.tmp-${process.pid}`;
  const result = spawnSync(
    swiftc,
    [
      "-O",
      "-o",
      tempOut,
      source,
      "-framework",
      "Vision",
      "-framework",
      "AppKit",
    ],
    { encoding: "utf8" },
  );
  if (result.error) {
    throw new Error(
      `perception: swiftc could not start: ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    const detail = String(result.stderr ?? "").trim();
    throw new Error(
      `perception: swiftc failed with exit ${result.status}${detail ? `: ${detail}` : ""}`,
    );
  }
  renameSync(tempOut, binary);
  return { binary, compiled: true };
}

function parseOcrJson(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    throw new Error(
      `perception: OCR helper printed invalid JSON: ${err.message}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.lines)) {
    throw new Error("perception: OCR helper result needs { lines: [] }");
  }
  return parsed;
}

/** Run the compiled OCR helper on one image file. Errors carry status 2 when
 *  the helper refused the file, so the CLI can exit with the same code. */
export function runOcr({
  image,
  languages = DEFAULT_LANGUAGES,
  fast = false,
  binary,
  sourcePath = OCR_SWIFT_PATH,
  cacheRoot = defaultCacheRoot(),
  swiftc = "swiftc",
} = {}) {
  if (!image) throw new Error("perception: image path is required for OCR");
  const bin =
    binary ?? ensureOcrBinary({ sourcePath, cacheRoot, swiftc }).binary;
  const args = [resolve(image)];
  const list = Array.isArray(languages) ? languages : DEFAULT_LANGUAGES;
  if (list.length) args.push("--languages", list.join(","));
  if (fast) args.push("--fast");
  const result = spawnSync(bin, args, { encoding: "utf8" });
  if (result.error) {
    throw new Error(
      `perception: OCR helper could not start: ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    const detail = String(result.stderr ?? "").trim();
    const err = new Error(
      `perception: OCR helper exited ${result.status}${detail ? `: ${detail}` : ""}`,
    );
    err.status = result.status === 2 ? 2 : 1;
    throw err;
  }
  return parseOcrJson(result.stdout);
}

/** Parse batch NDJSON: one object per input path, in order. Throws on a parse
 *  failure, a non-object line, or a line count that does not match the paths
 *  sent, because a silent misalignment would attach results to the wrong
 *  images. */
function parseOcrBatchOutput(stdout, expected) {
  const text = String(stdout ?? "");
  const rows = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, index) => {
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        throw new Error(
          `perception: OCR batch line ${index + 1} is not JSON: ${err.message}`,
        );
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(
          `perception: OCR batch line ${index + 1} must be a JSON object`,
        );
      }
      return parsed;
    });
  if (rows.length !== expected) {
    throw new Error(
      `perception: OCR batch returned ${rows.length} results for ${expected} paths`,
    );
  }
  return rows;
}

/** Run the compiled OCR helper once in --batch mode over every path. Returns
 *  one result per path in input order: `{ path, ok: true, width, height, ms,
 *  lines }` or `{ path, ok: false, error }`. `run` replaces the spawnSync call
 *  with `({ binary, args, input }) => spawnSync-shaped result`. */
export function ocrBatch(
  paths,
  {
    languages = DEFAULT_LANGUAGES,
    fast = false,
    run = null,
    binary,
    sourcePath = OCR_SWIFT_PATH,
    cacheRoot = defaultCacheRoot(),
    swiftc = "swiftc",
  } = {},
) {
  if (!Array.isArray(paths)) {
    throw new Error("perception: paths must be an array for batch OCR");
  }
  const list = paths.map((path) => {
    if (typeof path !== "string" || !path.trim()) {
      throw new Error("perception: batch OCR paths must be non-empty strings");
    }
    return path;
  });
  if (!list.length) return [];

  const bin =
    binary ?? ensureOcrBinary({ sourcePath, cacheRoot, swiftc }).binary;
  const args = ["--batch"];
  const langs = Array.isArray(languages) ? languages : DEFAULT_LANGUAGES;
  if (langs.length) args.push("--languages", langs.join(","));
  if (fast) args.push("--fast");
  const input = `${list.map((path) => resolve(path)).join("\n")}\n`;
  const runner =
    typeof run === "function"
      ? run
      : ({ binary: binPath, args: argv, input: stdin }) =>
          spawnSync(binPath, argv, { encoding: "utf8", input: stdin });
  const result = runner({ binary: bin, args, input });
  if (!result || typeof result !== "object") {
    throw new Error("perception: OCR batch runner returned no result");
  }
  if (result.error) {
    throw new Error(
      `perception: OCR helper could not start: ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    const detail = String(result.stderr ?? "").trim();
    const err = new Error(
      `perception: OCR helper exited ${result.status}${detail ? `: ${detail}` : ""}`,
    );
    err.status = result.status === 2 ? 2 : 1;
    throw err;
  }
  const rows = parseOcrBatchOutput(result.stdout, list.length);
  return rows.map((row, index) => {
    const path = list[index];
    if (row.ok === false) {
      const error =
        typeof row.error === "string" && row.error.trim()
          ? row.error
          : "OCR helper refused the path";
      return { path, ok: false, error };
    }
    if (row.ok !== true || !Array.isArray(row.lines)) {
      throw new Error(
        `perception: OCR batch result for ${path} needs { ok: true, lines: [] }`,
      );
    }
    return {
      path,
      ok: true,
      width: row.width,
      height: row.height,
      ms: row.ms,
      lines: row.lines,
    };
  });
}

function attachBatchStates(
  items,
  {
    app = "",
    windowTitle = "",
    ax = null,
    axNodes = [],
    screenshot = null,
    status = null,
    caps = {},
  } = {},
) {
  const axNodesResolved = ax?.axNodes ?? axNodes;
  return items.map((item) => {
    if (!item.ok) return item;
    const buildStarted = performance.now();
    const state = buildState({
      app: app || ax?.app || "",
      windowTitle: windowTitle || ax?.windowTitle || "",
      width: item.width,
      height: item.height,
      ocrLines: item.lines ?? [],
      axNodes: axNodesResolved,
      screenshot,
      status,
      caps,
    });
    const buildMs = roundMs(performance.now() - buildStarted);
    return { ...item, state, buildMs };
  });
}

/** Batch counterpart of `perceive`: OCR every path in one helper process, then
 *  build the ControllerState per readable image through the same buildState
 *  path. Results stay in input order; a refused path keeps `{ ok: false, error }`
 *  and carries no state. */
export function perceiveBatch(
  paths,
  {
    app = "",
    windowTitle = "",
    ax = null,
    axNodes = [],
    screenshot = null,
    status = null,
    fast = false,
    languages = DEFAULT_LANGUAGES,
    caps = {},
    run = null,
    binary = null,
    sourcePath = OCR_SWIFT_PATH,
    cacheRoot = defaultCacheRoot(),
    swiftc = "swiftc",
  } = {},
) {
  const items = ocrBatch(paths, {
    languages,
    fast,
    run,
    binary: binary ?? undefined,
    sourcePath,
    cacheRoot,
    swiftc,
  });
  return {
    results: attachBatchStates(items, {
      app,
      windowTitle,
      ax,
      axNodes,
      screenshot,
      status,
      caps,
    }),
  };
}

/** Same state assembly as `perceiveBatch`, over a resident helper runner
 *  ({ run, close, stats }) whose `run(paths, { fast, languages })` resolves to
 *  the ocrBatch-shaped items. Async because the resident helper speaks over a
 *  pipe; the caller owns the runner lifecycle (close when idle or done). */
export async function perceiveBatchPersistent(
  runner,
  paths,
  {
    app = "",
    windowTitle = "",
    ax = null,
    axNodes = [],
    screenshot = null,
    status = null,
    fast = false,
    languages = DEFAULT_LANGUAGES,
    caps = {},
  } = {},
) {
  if (!runner || typeof runner.run !== "function") {
    throw new Error(
      "perception: perceiveBatchPersistent needs a runner with run()",
    );
  }
  const items = await runner.run(paths, { fast, languages });
  return {
    results: attachBatchStates(items, {
      app,
      windowTitle,
      ax,
      axNodes,
      screenshot,
      status,
      caps,
    }),
  };
}

/** Load an AX fixture: either an array of nodes or { app, windowTitle, axNodes }. */
export function loadAxFixture(path) {
  const data = JSON.parse(readFileSync(resolve(path), "utf8"));
  if (Array.isArray(data)) return { axNodes: data };
  if (data && typeof data === "object" && Array.isArray(data.axNodes)) {
    return {
      axNodes: data.axNodes,
      app: typeof data.app === "string" ? data.app : undefined,
      windowTitle:
        typeof data.windowTitle === "string" ? data.windowTitle : undefined,
    };
  }
  throw new Error(
    "perception: AX fixture must be an array or { axNodes: [...] }",
  );
}

/**
 * Run OCR on one image (or accept an injected runner), build the state and
 * report timings in milliseconds: ocrMs is wall time around the helper call
 * (after a one-time compile), buildMs around buildState, totalMs around both.
 */
export function perceive({
  image,
  app = "",
  windowTitle = "",
  width,
  height,
  ax = null,
  axNodes = [],
  screenshot = null,
  status = null,
  fast = false,
  languages = DEFAULT_LANGUAGES,
  caps = {},
  targetPid = null,
  frontmostPid = null,
  windowBounds = null,
  elementRefs = null,
  runOcr: injectedRunOcr = null,
  binary = null,
  sourcePath = OCR_SWIFT_PATH,
  cacheRoot = defaultCacheRoot(),
  swiftc = "swiftc",
} = {}) {
  let runner = injectedRunOcr;
  if (typeof runner !== "function") {
    // Compile before the clock starts so a first-run build is not billed to OCR.
    const built =
      binary ?? ensureOcrBinary({ sourcePath, cacheRoot, swiftc }).binary;
    runner = (options) => runOcr({ ...options, binary: built });
  }
  const started = performance.now();
  let ocr = null;
  let ocrMs = 0;
  if (image) {
    ocr = runner({ image, languages, fast });
    ocrMs = performance.now() - started;
  }
  const buildStarted = performance.now();
  const axNodesResolved = ax?.axNodes ?? axNodes;
  const state = buildState({
    app: app || ax?.app || "",
    windowTitle: windowTitle || ax?.windowTitle || "",
    width: width ?? ocr?.width,
    height: height ?? ocr?.height,
    ocrLines: ocr?.lines ?? [],
    axNodes: axNodesResolved,
    screenshot,
    status,
    caps,
    targetPid,
    frontmostPid,
    windowBounds,
    elementRefs,
  });
  const buildMs = performance.now() - buildStarted;
  const totalMs = performance.now() - started;
  return {
    state,
    timing: {
      ocrMs: roundMs(ocrMs),
      buildMs: roundMs(buildMs),
      totalMs: roundMs(totalMs),
    },
    ocrLines: Array.isArray(ocr?.lines) ? ocr.lines.length : 0,
    elements: state.elements.length,
  };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

export function parseCliArgs(argv) {
  const options = {
    image: null,
    app: "",
    windowTitle: "",
    ax: null,
    fast: false,
    languages: DEFAULT_LANGUAGES,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`perception: ${arg} needs a value`);
      }
      i += 1;
      return argv[i];
    };
    if (arg === "--image") options.image = next();
    else if (arg === "--app") options.app = next();
    else if (arg === "--title") options.windowTitle = next();
    else if (arg === "--ax") options.ax = next();
    else if (arg === "--fast") options.fast = true;
    else if (arg === "--languages") {
      const list = next()
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (!list.length)
        throw new Error("perception: --languages list is empty");
      options.languages = list;
    } else {
      throw new Error(`perception: unknown argument ${arg}`);
    }
  }
  if (!options.image) {
    throw new Error(
      "usage: perception.mjs --image <png> [--app X] [--title Y] [--ax fixture.json] [--fast]",
    );
  }
  return options;
}
