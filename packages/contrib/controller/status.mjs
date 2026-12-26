// Controller status snapshot: one JSON object over the effective config, the
// provider key presence (boolean only, never a key value), the helper
// availability on this host and the audit files in the runs directory. The
// snapshot is read-only: no network call, no helper compilation and no OS
// action. Missing config or runs directory yields defaults and zeros rather
// than an error so a status reader always gets a parsable object.
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { delimiter, join, resolve } from "node:path";

import {
  applyEnvOverrides,
  loadConfig,
  resolveAuditDir,
  resolveConfirmStateDir,
  resolveConfigPath,
  validateConfig,
} from "./config.mjs";
import { isPendingExpired, readPending } from "./confirm-channel.mjs";
import { resolveProviderKey } from "./decision-client.mjs";
import { defaultCacheRoot, ocrBinaryPath } from "./perception/perception.mjs";

export const MAX_RUN_TAIL_BYTES = 1024 * 1024;
export const MAX_RUN_ENTRIES = 200;

/** Host part of a provider baseUrl: hostname plus a non-default port. */
export function providerHost(baseUrl) {
  try {
    const url = new URL(String(baseUrl ?? ""));
    if (!url.hostname) return null;
    return url.port ? `${url.hostname}:${url.port}` : url.hostname;
  } catch {
    return null;
  }
}

/** Resolve one provider key for presence only. Any failure reads as absent. */
function providerKeyPresent(provider, { env, zshenvText, resolveKeyFn }) {
  try {
    const resolved = resolveKeyFn(provider, { env, zshenvText });
    const key = typeof resolved?.key === "string" ? resolved.key.trim() : "";
    return key.length > 0;
  } catch {
    return false;
  }
}

/** Locate an executable on PATH without running it. */
export function executableOnPath(name, pathEnv) {
  const dirs = String(pathEnv ?? "").split(delimiter);
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Not in this directory; keep scanning.
    }
  }
  return null;
}

/** True when the sha-keyed OCR helper binary already exists in the cache. */
export function ocrBinaryCached({ sourcePath, cacheRoot } = {}) {
  try {
    const options = {};
    if (sourcePath !== undefined) options.sourcePath = sourcePath;
    if (cacheRoot !== undefined) options.cacheRoot = cacheRoot;
    const { binary } = ocrBinaryPath(options);
    return existsSync(binary);
  } catch {
    return false;
  }
}

function emptyRunStats(dir, exists) {
  return {
    dir,
    exists,
    count: 0,
    bytes: 0,
    entries: 0,
    decisions: 0,
    executed: 0,
    refused: 0,
    witnesses: 0,
    failed: 0,
    verified: 0,
    unverified: 0,
    providers: [],
    models: [],
    latestAt: null,
    latestRunId: null,
    malformed: 0,
    readErrors: 0,
  };
}

function readTailChunk(filePath) {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(filePath, flags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const cap = Math.min(stat.size, MAX_RUN_TAIL_BYTES);
    const start = stat.size - cap;
    const buffer = Buffer.alloc(cap);
    let read = 0;
    while (read < cap) {
      const bytes = readSync(fd, buffer, read, cap - read, start + read);
      if (bytes <= 0) break;
      read += bytes;
    }
    let head = 0;
    if (start > 0) {
      const newline = buffer.subarray(0, read).indexOf(0x0a);
      // A tail that starts mid-line drops the incomplete head line; a tail
      // with no line break at all holds no complete entry.
      if (newline === -1) return { text: "", truncatedHead: true };
      head = newline + 1;
    }
    return {
      text: buffer.subarray(head, read).toString("utf8"),
      truncatedHead: start > 0,
    };
  } finally {
    closeSync(fd);
  }
}

function classifyEntry(entry, acc) {
  if (typeof entry.at === "number" && Number.isFinite(entry.at)) {
    if (acc.latestAt === null || entry.at > acc.latestAt)
      acc.latestAt = entry.at;
  }
  if (entry.type === "decision") {
    acc.decisions++;
    if (typeof entry.provider === "string" && entry.provider) {
      acc.providers.add(entry.provider);
    }
    if (typeof entry.model === "string" && entry.model) {
      acc.models.add(entry.model);
    }
  } else if (entry.type === "execute") {
    if (entry.status === "failed") acc.failed++;
    else acc.executed++;
  } else if (entry.type === "refused") {
    // outcome_not_act is the floor refusing a non-acting decision (stop,
    // re-perceive); it is a witness, not a refused action attempt.
    if (entry.reason === "outcome_not_act") acc.witnesses++;
    else acc.refused++;
  } else if (entry.type === "verify") {
    if (entry.verified === true) acc.verified++;
    else acc.unverified++;
  }
}

function scanRuns(dir) {
  if (!dir) return emptyRunStats(null, false);
  let dirStat;
  try {
    dirStat = statSync(dir);
  } catch {
    return emptyRunStats(dir, false);
  }
  if (!dirStat.isDirectory()) return emptyRunStats(dir, true);

  const stats = emptyRunStats(dir, true);
  const providers = new Set();
  const models = new Set();
  let names;
  try {
    names = readdirSync(dir).sort();
  } catch {
    stats.readErrors++;
    return stats;
  }

  let newestMtime = -Infinity;
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const filePath = join(dir, name);
    let fileStat;
    try {
      fileStat = lstatSync(filePath);
    } catch {
      stats.readErrors++;
      continue;
    }
    // Only regular files: symlinks, directories and special files are skipped.
    if (!fileStat.isFile()) continue;
    stats.count++;
    stats.bytes += fileStat.size;
    if (fileStat.mtimeMs > newestMtime) {
      newestMtime = fileStat.mtimeMs;
      stats.latestRunId = name.slice(0, -".jsonl".length);
    }

    let chunk;
    try {
      chunk = readTailChunk(filePath);
    } catch {
      stats.readErrors++;
      continue;
    }
    if (chunk === null) continue;
    if (!chunk.text) continue;

    const parsed = [];
    for (const rawLine of chunk.text.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        stats.malformed++;
        continue;
      }
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
        stats.malformed++;
        continue;
      }
      parsed.push(entry);
    }
    const counted = parsed.slice(-MAX_RUN_ENTRIES);
    const acc = {
      decisions: 0,
      executed: 0,
      refused: 0,
      witnesses: 0,
      failed: 0,
      verified: 0,
      unverified: 0,
      latestAt: stats.latestAt,
      providers,
      models,
    };
    for (const entry of counted) {
      classifyEntry(entry, acc);
    }
    stats.entries += counted.length;
    stats.decisions += acc.decisions;
    stats.executed += acc.executed;
    stats.refused += acc.refused;
    stats.witnesses += acc.witnesses;
    stats.failed += acc.failed;
    stats.verified += acc.verified;
    stats.unverified += acc.unverified;
    stats.latestAt = acc.latestAt;
  }
  stats.providers = [...providers].sort();
  stats.models = [...models].sort();
  return stats;
}

function effectiveConfig({ env, configPath }) {
  const path = resolveConfigPath({ env, configPath });
  const exists = path !== null && existsSync(path);
  if (path !== null && exists) {
    return {
      config: loadConfig({ env, configPath: path }).config,
      path,
      exists: true,
    };
  }
  // A missing config file is not an error here: defaults plus env overrides.
  const { config: defaults } = validateConfig({});
  return { config: applyEnvOverrides(defaults, { env }), path, exists: false };
}

/**
 * Build the controller status snapshot. `now` may be a number or a clock
 * function; `resolveKey`, `zshenvText`, `swiftcPathEnv`, `ocrCacheRoot` and
 * `ocrSourcePath` exist so tests can stay deterministic and off the host.
 */
export function buildControllerStatus({
  env = process.env,
  configPath,
  runsDir,
  stateDir,
  now = Date.now(),
  zshenvText,
  resolveKey: resolveKeyFn = resolveProviderKey,
  swiftcPathEnv,
  ocrCacheRoot,
  ocrSourcePath,
} = {}) {
  const generatedAt = typeof now === "function" ? now() : now;
  const loaded = effectiveConfig({ env, configPath });
  const config = loaded.config;

  const providers = config.providers.map((provider) => ({
    id: provider.id,
    model: provider.model,
    host: providerHost(provider.baseUrl),
    keyPresent: providerKeyPresent(provider, {
      env,
      zshenvText,
      resolveKeyFn,
    }),
  }));

  const dir = runsDir ? resolve(runsDir) : resolveAuditDir(config, { env });
  const runs = scanRuns(dir);
  const confirmDir = stateDir
    ? resolve(stateDir)
    : resolveConfirmStateDir(config, { env });
  let confirmPending = null;
  if (confirmDir) {
    try {
      const pending = readPending(confirmDir);
      if (pending) {
        confirmPending = {
          confirmId: pending.confirmId,
          goal: pending.goal,
          expiresAt: pending.expiresAt,
          expired: isPendingExpired(pending, generatedAt),
        };
      }
    } catch {
      confirmPending = null;
    }
  }

  return {
    generatedAt,
    controller: {
      configPath: loaded.path,
      exists: loaded.exists,
      liveEnabled: config.live?.enabled === true,
      ocr: {
        mode: config.ocr.mode,
        persistent: config.ocr.persistent === true,
      },
      loop: {
        maxSteps: config.loop.maxSteps,
        maxConsecutiveRefusals: config.loop.maxConsecutiveRefusals,
      },
      thresholds: {
        stopAt: config.thresholds.stopAt,
        rePerceiveAt: config.thresholds.rePerceiveAt,
        confirmBelow: config.thresholds.confirmBelow,
        escalateSafeBelow: config.thresholds.escalateSafeBelow,
        minActionProb: config.thresholds.minActionProb,
        disagreementLimit: config.thresholds.disagreementLimit,
      },
      providers,
      safety: {
        forbiddenLabelWords: config.safety.forbiddenLabelWords.length,
        forbiddenTextPatterns: config.safety.forbiddenTextPatterns.length,
      },
    },
    runs,
    confirm: {
      stateDir: confirmDir,
      pending: confirmPending,
    },
    helpers: {
      swiftc:
        executableOnPath(
          "swiftc",
          swiftcPathEnv ?? env?.PATH ?? process.env.PATH,
        ) !== null,
      ocrBinaryCached: ocrBinaryCached({
        sourcePath: ocrSourcePath,
        cacheRoot: ocrCacheRoot ?? defaultCacheRoot(),
      }),
    },
  };
}

export const STATUS_FILE = "status.json";

/**
 * Write the controller status snapshot atomically into the state dir as
 * status.json (dir 0700, file 0600). The writer is the daemon's; readers keep
 * reading the same file path and existing snapshot keys.
 */
export function writeControllerStatusFile(stateDir, snapshot) {
  if (typeof stateDir !== "string" || !stateDir.trim()) {
    throw new Error("status: stateDir must be a non-empty string");
  }
  const dir = resolve(stateDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const target = join(dir, STATUS_FILE);
  const tmp = join(
    dir,
    `.${STATUS_FILE}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, {
      mode: 0o600,
    });
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  chmodSync(target, 0o600);
  chmodSync(dir, 0o700);
  return target;
}

function parseStatusArgs(argv) {
  const options = {
    json: false,
    configPath: null,
    runsDir: null,
    stateDir: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") {
      options.json = true;
    } else if (arg === "--config") {
      if (i + 1 >= argv.length)
        throw new Error("status: --config needs a value");
      options.configPath = argv[++i];
    } else if (arg === "--runs-dir") {
      if (i + 1 >= argv.length)
        throw new Error("status: --runs-dir needs a value");
      options.runsDir = argv[++i];
    } else if (arg === "--state-dir") {
      if (i + 1 >= argv.length)
        throw new Error("status: --state-dir needs a value");
      options.stateDir = argv[++i];
    } else {
      throw new Error(`status: unknown argument ${arg}`);
    }
  }
  return options;
}

/** Short human table over the snapshot. Prints no key material. */
export function formatStatusTable(snapshot) {
  const { controller, runs, helpers } = snapshot;
  const lines = [];
  lines.push(
    `controller  ${controller.configPath ?? "(no config path)"} (exists: ${controller.exists ? "yes" : "no"})`,
  );
  lines.push(`live        ${controller.liveEnabled ? "yes" : "no"}`);
  lines.push(
    `ocr         ${controller.ocr.mode}, persistent ${controller.ocr.persistent ? "yes" : "no"}`,
  );
  lines.push(
    `loop        maxSteps ${controller.loop.maxSteps}, maxConsecutiveRefusals ${controller.loop.maxConsecutiveRefusals}`,
  );
  lines.push(
    `thresholds  stopAt ${controller.thresholds.stopAt}, rePerceiveAt ${controller.thresholds.rePerceiveAt}, confirmBelow ${controller.thresholds.confirmBelow}, escalateSafeBelow ${controller.thresholds.escalateSafeBelow}, minActionProb ${controller.thresholds.minActionProb}, disagreementLimit ${controller.thresholds.disagreementLimit}`,
  );
  lines.push(
    `safety      labelWords ${controller.safety.forbiddenLabelWords}, textPatterns ${controller.safety.forbiddenTextPatterns}`,
  );
  controller.providers.forEach((provider, index) => {
    const label = index === 0 ? "providers  " : "          ";
    lines.push(
      `${label} ${provider.id} ${provider.model} @ ${provider.host ?? "-"} key ${provider.keyPresent ? "yes" : "no"}`,
    );
  });
  if (!controller.providers.length) lines.push("providers   (none)");
  lines.push(
    `runs        ${runs.dir ?? "(no runs dir)"} (exists: ${runs.exists ? "yes" : "no"})`,
  );
  lines.push(
    `            files ${runs.count}, bytes ${runs.bytes}, entries ${runs.entries}, malformed ${runs.malformed}, readErrors ${runs.readErrors}`,
  );
  lines.push(
    `            decisions ${runs.decisions}, executed ${runs.executed}, refused ${runs.refused}, witnesses ${runs.witnesses}, failed ${runs.failed}, verified ${runs.verified}, unverified ${runs.unverified}`,
  );
  lines.push(
    `            providers: ${runs.providers.length ? runs.providers.join(", ") : "-"}; models: ${runs.models.length ? runs.models.join(", ") : "-"}`,
  );
  lines.push(
    `            latestAt ${runs.latestAt ?? "-"}, latestRunId ${runs.latestRunId ?? "-"}`,
  );
  const confirmPending = snapshot.confirm?.pending ?? null;
  lines.push(
    `confirm     ${snapshot.confirm?.stateDir ?? "-"}: ${
      confirmPending
        ? `${confirmPending.confirmId} ${confirmPending.expired ? "expired" : "pending"} (expiresAt ${confirmPending.expiresAt})`
        : "no pending"
    }`,
  );
  lines.push(
    `helpers     swiftc ${helpers.swiftc ? "yes" : "no"}, ocrBinaryCached ${helpers.ocrBinaryCached ? "yes" : "no"}`,
  );
  return lines.join("\n");
}

/** status subcommand: JSON snapshot with --json, human table otherwise. */
export function runStatus(
  argv,
  { env = process.env, log = console.log, ...deps } = {},
) {
  const options = parseStatusArgs(argv);
  const snapshot = buildControllerStatus({
    env,
    configPath: options.configPath,
    runsDir: options.runsDir,
    stateDir: options.stateDir,
    ...deps,
  });
  if (options.json) log(JSON.stringify(snapshot, null, 2));
  else log(formatStatusTable(snapshot));
  return snapshot;
}

export { parseStatusArgs };
