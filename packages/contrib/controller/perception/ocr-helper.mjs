// Resident Vision OCR helper runner: keeps one compiled `ocr.swift --batch`
// process alive across calls, frames each image as a JSON request line
// { id, path, fast, languages } and matches response lines by id. The child is
// spawned lazily and keyed by binary path, binary mtime and the call options;
// calls are serialized over the pipe; the idle timer and the child are unref'd
// so a host process can exit cleanly; a crashed or EOF'd child triggers one
// respawn for the in-flight call, then the error surfaces; close() terminates
// the child and clears the timer.
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import {
  DEFAULT_LANGUAGES,
  OCR_SWIFT_PATH,
  defaultCacheRoot,
  ensureOcrBinary,
} from "./perception.mjs";

export const DEFAULT_IDLE_TIMEOUT_MS = 120000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 60000;

export class OcrHelperError extends Error {
  constructor(message, code, { retryable = false } = {}) {
    super(message);
    this.name = "OcrHelperError";
    this.code = code;
    this.retryable = retryable;
  }
}

function normalizeLanguages(languages) {
  if (!Array.isArray(languages)) return [...DEFAULT_LANGUAGES];
  const list = languages
    .map((item) => String(item ?? "").trim())
    .filter(Boolean);
  return list.length ? list : [...DEFAULT_LANGUAGES];
}

function validatePaths(paths) {
  if (!Array.isArray(paths)) {
    return new Error("perception: paths must be an array for persistent OCR");
  }
  for (const path of paths) {
    if (typeof path !== "string" || !path.trim()) {
      return new Error(
        "perception: batch OCR paths must be non-empty strings",
      );
    }
  }
  return null;
}

export function createPersistentOcrRunner({
  binary = null,
  sourcePath = OCR_SWIFT_PATH,
  cacheRoot = defaultCacheRoot(),
  swiftc = "swiftc",
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  spawnImpl = spawn,
} = {}) {
  const counters = {
    spawns: 0,
    respawns: 0,
    crashes: 0,
    requests: 0,
    responses: 0,
    errors: 0,
    protocolErrors: 0,
    timeouts: 0,
    idleCloses: 0,
    closes: 0,
    lastError: null,
  };
  let child = null;
  let childKey = null;
  let childBinary = null;
  let idleTimer = null;
  let queue = Promise.resolve();
  let queued = 0;
  let activeOps = 0;
  let current = null;
  let idCounter = 0;
  const idPrefix = `ocr-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function setChildRef(target, referenced) {
    if (!target) return;
    const method = referenced ? "ref" : "unref";
    for (const handle of [
      target,
      target.stdin,
      target.stdout,
      target.stderr,
    ]) {
      if (handle && typeof handle[method] === "function") {
        try {
          handle[method]();
        } catch {
          // A closed stream has no handle to ref; nothing to do.
        }
      }
    }
  }

  function isAlive(target) {
    return Boolean(
      target &&
        target.pid &&
        target.exitCode === null &&
        target.signalCode === null &&
        !target.__ocr?.failed,
    );
  }

  function keyFor({ fast, languages }) {
    let bin;
    if (binary) {
      bin = binary;
    } else {
      bin = ensureOcrBinary({ sourcePath, cacheRoot, swiftc }).binary;
    }
    let mtimeMs;
    try {
      mtimeMs = statSync(bin).mtimeMs;
    } catch (err) {
      throw new OcrHelperError(
        `perception: OCR helper binary unavailable at ${bin}: ${err.message}`,
        "OCR_HELPER_UNAVAILABLE",
      );
    }
    const langs = normalizeLanguages(languages);
    const mode = fast === true ? "fast" : "accurate";
    return {
      binary: bin,
      mtimeMs,
      fast: fast === true,
      languages: langs,
      key: `${bin}|${mtimeMs}|${mode}|${langs.join(",")}`,
    };
  }

  function failOperation(op, err) {
    if (!op || op.settled) return;
    op.settled = true;
    if (op.timer !== null) {
      clearTimeout(op.timer);
      op.timer = null;
    }
    const pending = [...op.pending.values()];
    op.pending.clear();
    for (const entry of pending) entry.reject(err);
  }

  function handleChildFailure(target, err) {
    const state = target?.__ocr;
    if (!state || state.failed) return;
    state.failed = true;
    if (state.intentional) return;
    const detail = state.stderr.trim();
    const message = detail ? `${err.message}: ${detail}` : err.message;
    const wrapped = new OcrHelperError(message, err.code, {
      retryable: err.retryable === true,
    });
    const isCurrent = target === child;
    if (!isCurrent) return;
    counters.crashes += 1;
    counters.lastError = wrapped.message;
    child = null;
    childKey = null;
    childBinary = null;
    clearIdleTimer();
    if (current) failOperation(current, wrapped);
  }

  function processLine(target, line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    const op = current;
    if (!op || op.settled) return;
    const protocolFailure = (message, code) => {
      counters.protocolErrors += 1;
      counters.errors += 1;
      counters.lastError = message;
      failOperation(op, new OcrHelperError(message, code));
      shutdownChild(target);
    };
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      protocolFailure(
        `perception: OCR helper printed invalid JSON: ${err.message}`,
        "OCR_HELPER_BAD_JSON",
      );
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      protocolFailure(
        "perception: OCR helper result must be a JSON object",
        "OCR_HELPER_BAD_RESULT",
      );
      return;
    }
    if (!Object.prototype.hasOwnProperty.call(parsed, "id")) {
      protocolFailure(
        "perception: OCR helper response is missing id",
        "OCR_HELPER_BAD_ID",
      );
      return;
    }
    const id = String(parsed.id);
    const entry = op.pending.get(id);
    if (!entry) {
      protocolFailure(
        `perception: OCR helper response id ${id} did not match a pending request`,
        "OCR_HELPER_BAD_ID",
      );
      return;
    }
    op.pending.delete(id);
    counters.responses += 1;
    if (parsed.ok === false) {
      const error =
        typeof parsed.error === "string" && parsed.error.trim()
          ? parsed.error
          : "OCR helper refused the path";
      counters.errors += 1;
      entry.resolve({ path: entry.path, ok: false, error });
    } else if (parsed.ok === true && Array.isArray(parsed.lines)) {
      entry.resolve({
        path: entry.path,
        ok: true,
        width: parsed.width,
        height: parsed.height,
        ms: parsed.ms,
        lines: parsed.lines,
      });
    } else {
      const message = `perception: OCR helper result for ${entry.path} needs { ok: true, lines: [] }`;
      const err = new OcrHelperError(message, "OCR_HELPER_BAD_RESULT");
      counters.protocolErrors += 1;
      counters.errors += 1;
      counters.lastError = message;
      entry.reject(err);
      failOperation(op, err);
      shutdownChild(target);
      return;
    }
    if (op.pending.size === 0 && !op.settled) {
      op.settled = true;
      if (op.timer !== null) {
        clearTimeout(op.timer);
        op.timer = null;
      }
    }
  }

  function bindChild(target) {
    const state = target.__ocr;
    target.stdout.setEncoding("utf8");
    target.stdout.on("data", (chunk) => {
      state.buffer += chunk;
      let index;
      while ((index = state.buffer.indexOf("\n")) !== -1) {
        const line = state.buffer.slice(0, index);
        state.buffer = state.buffer.slice(index + 1);
        processLine(target, line);
      }
    });
    target.stdout.on("end", () => {
      handleChildFailure(
        target,
        new OcrHelperError(
          "perception: OCR helper stdout closed",
          "OCR_HELPER_EOF",
          { retryable: true },
        ),
      );
    });
    target.stderr.setEncoding("utf8");
    target.stderr.on("data", (chunk) => {
      state.stderr = `${state.stderr}${chunk}`.slice(-4000);
    });
    target.on("error", (err) => {
      handleChildFailure(
        target,
        new OcrHelperError(
          `perception: OCR helper could not start: ${err.message}`,
          "OCR_HELPER_SPAWN_FAILED",
          { retryable: true },
        ),
      );
    });
    target.on("exit", (code, signal) => {
      handleChildFailure(
        target,
        new OcrHelperError(
          `perception: OCR helper exited ${code ?? signal ?? "unknown"}`,
          "OCR_HELPER_EXIT",
          { retryable: true },
        ),
      );
    });
    target.stdin.on("error", (err) => {
      handleChildFailure(
        target,
        new OcrHelperError(
          `perception: OCR helper stdin failed: ${err.message}`,
          "OCR_HELPER_STDIN",
          { retryable: true },
        ),
      );
    });
  }

  function spawnChild(keyInfo) {
    const target = spawnImpl(keyInfo.binary, ["--batch"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    counters.spawns += 1;
    target.__ocr = { buffer: "", stderr: "", failed: false, intentional: false };
    bindChild(target);
    setChildRef(target, false);
    return target;
  }

  function terminateChild(target) {
    if (!target) return Promise.resolve();
    const state = target.__ocr;
    if (state) state.intentional = true;
    if (!target.pid || target.exitCode !== null || target.signalCode !== null) {
      return Promise.resolve();
    }
    setChildRef(target, true);
    return new Promise((resolvePromise) => {
      let finished = false;
      let killTimer = null;
      let giveUpTimer = null;
      const finish = () => {
        if (finished) return;
        finished = true;
        if (killTimer !== null) clearTimeout(killTimer);
        if (giveUpTimer !== null) clearTimeout(giveUpTimer);
        resolvePromise();
      };
      target.once("exit", finish);
      target.once("close", finish);
      try {
        target.stdin?.end?.();
      } catch {
        // stdin already closed; the kill below is the remaining path.
      }
      try {
        target.kill("SIGTERM");
      } catch {
        // Process already gone.
      }
      killTimer = setTimeout(() => {
        try {
          target.kill("SIGKILL");
        } catch {
          // Process already gone.
        }
      }, 500);
      giveUpTimer = setTimeout(finish, 2000);
      killTimer.unref?.();
      // The give-up timer stays referenced so an awaited close settles even if
      // the child refuses to exit; finish clears it.
    });
  }

  function shutdownChild(target) {
    if (!target) return;
    if (target === child) {
      child = null;
      childKey = null;
      childBinary = null;
    }
    void terminateChild(target);
  }

  function armIdleTimer() {
    clearIdleTimer();
    if (!(idleTimeoutMs > 0)) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (activeOps !== 0 || queued !== 0) return;
      const target = child;
      if (!target) return;
      counters.idleCloses += 1;
      child = null;
      childKey = null;
      childBinary = null;
      void terminateChild(target);
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  async function ensureChild(keyInfo) {
    if (child && childKey === keyInfo.key && isAlive(child)) return child;
    const previous = child;
    child = null;
    childKey = null;
    childBinary = null;
    if (previous) await terminateChild(previous);
    const spawned = spawnChild(keyInfo);
    child = spawned;
    childKey = keyInfo.key;
    childBinary = keyInfo.binary;
    return spawned;
  }

  async function executeOnce(list, { fast, languages }) {
    const keyInfo = keyFor({ fast, languages });
    const target = await ensureChild(keyInfo);
    const op = {
      key: keyInfo.key,
      pending: new Map(),
      settled: false,
      timer: null,
    };
    current = op;
    setChildRef(target, true);
    op.timer = setTimeout(() => {
      op.timer = null;
      counters.timeouts += 1;
      counters.errors += 1;
      counters.lastError = "OCR helper response timed out";
      failOperation(
        op,
        new OcrHelperError(
          "perception: OCR helper timed out waiting for a response",
          "OCR_HELPER_TIMEOUT",
        ),
      );
      if (target === child) shutdownChild(target);
    }, requestTimeoutMs);
    op.timer.unref?.();

    const entries = [];
    const promises = list.map(
      (path, index) =>
        new Promise((resolvePromise, rejectPromise) => {
          const id = `${idPrefix}-${++idCounter}`;
          const entry = {
            id,
            path,
            index,
            resolve: resolvePromise,
            reject: rejectPromise,
          };
          entries.push(entry);
          op.pending.set(id, entry);
        }),
    );
    for (const entry of entries) {
      if (op.settled) break;
      counters.requests += 1;
      const request = {
        id: entry.id,
        path: resolve(entry.path),
        fast: fast === true,
        languages,
      };
      try {
        target.stdin.write(`${JSON.stringify(request)}\n`);
      } catch (err) {
        handleChildFailure(
          target,
          new OcrHelperError(
            `perception: OCR helper write failed: ${err.message}`,
            "OCR_HELPER_STDIN",
            { retryable: true },
          ),
        );
        break;
      }
    }
    try {
      return await Promise.all(promises);
    } finally {
      if (current === op) current = null;
      if (!op.settled) {
        op.settled = true;
        if (op.timer !== null) {
          clearTimeout(op.timer);
          op.timer = null;
        }
      }
    }
  }

  async function executeWithRespawn(list, options) {
    let attempt = 0;
    for (;;) {
      try {
        return await executeOnce(list, options);
      } catch (err) {
        if (
          attempt === 0 &&
          err instanceof OcrHelperError &&
          err.retryable === true
        ) {
          attempt += 1;
          counters.respawns += 1;
          continue;
        }
        throw err;
      }
    }
  }

  function run(paths, { fast = false, languages = DEFAULT_LANGUAGES } = {}) {
    const invalid = validatePaths(paths);
    if (invalid) return Promise.reject(invalid);
    const list = paths.slice();
    if (!list.length) return Promise.resolve([]);
    const langs = normalizeLanguages(languages);
    queued += 1;
    const task = async () => {
      queued -= 1;
      activeOps += 1;
      clearIdleTimer();
      try {
        return await executeWithRespawn(list, { fast, languages: langs });
      } finally {
        activeOps -= 1;
        if (activeOps === 0 && queued === 0) {
          if (child) setChildRef(child, false);
          armIdleTimer();
        }
      }
    };
    const result = queue.then(task, task);
    queue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  async function close() {
    counters.closes += 1;
    clearIdleTimer();
    if (current) {
      failOperation(
        current,
        new OcrHelperError(
          "perception: OCR runner closed",
          "OCR_RUNNER_CLOSED",
        ),
      );
      current = null;
    }
    const target = child;
    child = null;
    childKey = null;
    childBinary = null;
    if (target) await terminateChild(target);
  }

  function stats() {
    return {
      ...counters,
      active: Boolean(child && isAlive(child)),
      pid: child?.pid ?? null,
      binary: childBinary,
      pending: current ? current.pending.size : 0,
      queued,
    };
  }

  return { run, close, stats };
}
