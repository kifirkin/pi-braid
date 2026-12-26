import {
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";

export const DEFAULT_GAMES_DIR = "~/projects/dosbox";

export const CURATED_GAMES = [
  {
    dirName: "PERSIA",
    title: "Prince of Persia",
    exe: "PRINCE.EXE",
    aliases: ["prince", "prince of persia", "persia", "pop"],
  },
  {
    dirName: "DUNE2",
    title: "Dune II",
    exe: "DUNE2.EXE",
    aliases: ["dune", "dune 2", "dune ii", "dune2"],
  },
  {
    dirName: "CIVIL",
    title: "Civilization",
    exe: "CIV.EXE",
    aliases: ["civilization", "civil", "civ"],
  },
  {
    dirName: "SUPLX",
    title: "Supaplex",
    exe: "SUPAPL.BAT",
    aliases: ["supaplex", "suplx", "supapl"],
    cycles: 2750,
  },
  {
    dirName: "NFS",
    title: "Need for Speed",
    exe: "NFS.BAT",
    aliases: ["need for speed", "nfs"],
  },
  {
    dirName: "Z",
    title: "Z",
    exe: "Z.BAT",
    aliases: ["z"],
  },
  {
    dirName: "TIM",
    title: "TIM",
    exe: "TIM.EXE",
    aliases: ["tim", "the incredible machine", "incredible machine"],
  },
  {
    dirName: "ASCEND",
    title: "ASCEND",
    exe: "ascend.exe",
    aliases: ["ascend"],
  },
  {
    dirName: "TANKWARS",
    title: "Tank Wars",
    exe: "BOMB.EXE",
    aliases: ["tank wars", "tankwars", "bomb"],
  },
];

const CURATED_BY_DIR = new Map(
  CURATED_GAMES.map((entry) => [entry.dirName.toUpperCase(), entry]),
);

const EXCLUDED_STEM_PREFIXES = [
  "install",
  "installer",
  "setup",
  "uninst",
  "uninstall",
  "readme",
  "config",
  "cfg",
  "sound",
  "sounds",
  "music",
  "test",
  "bench",
  "crack",
];

const LAUNCH_BAT_NAMES = new Set(["play", "go", "run"]);

const DOSBOX_FALLBACK_PATHS = [
  "/usr/local/bin/dosbox-x",
  "/opt/homebrew/bin/dosbox-x",
  "/Applications/DOSBox-X.app/Contents/MacOS/DOSBox-X",
  "/usr/bin/dosbox",
];

const stoppedHandles = new WeakSet();

export function normalizeGameName(text) {
  if (typeof text !== "string") return "";
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function expandHome(p, env = process.env) {
  if (typeof p !== "string") return "";
  const home = (env && typeof env.HOME === "string" && env.HOME) || homedir();
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(home, p.slice(2));
  return p;
}

function alphaNumSplit(value) {
  const norm = normalizeGameName(value);
  if (!norm) return "";
  const split = norm
    .replace(/([a-z])([0-9])/g, "$1 $2")
    .replace(/([0-9])([a-z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
  return split !== norm ? split : "";
}

function dedupeStrings(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function humanizeDirName(name) {
  if (/^[A-Z0-9 _-]+$/.test(name) && /[A-Z]/.test(name)) return name;
  const words = name.replace(/[_-]+/g, " ").trim();
  if (!words) return name;
  return words
    .split(/\s+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

function kindFromExe(exe) {
  const ext = extname(exe).toLowerCase();
  if (ext === ".bat") return "bat";
  if (ext === ".com") return "com";
  return "exe";
}

function makeSpec({ id, title, dir, exe, aliases, cycles, prompt, source }) {
  return {
    id,
    title,
    dir,
    exe,
    kind: kindFromExe(exe),
    aliases,
    cycles:
      typeof cycles === "number" && Number.isFinite(cycles) ? cycles : null,
    prompt: typeof prompt === "string" ? prompt : null,
    source,
  };
}

function isExcludedStem(stem) {
  return EXCLUDED_STEM_PREFIXES.some(
    (prefix) => stem === prefix || stem.startsWith(prefix),
  );
}

function pickHeuristicLaunchFile(dir, dirName, fileEntries) {
  const gameStem = normalizeGameName(dirName);
  const candidates = { bat: [], exe: [], com: [] };

  for (const ent of fileEntries) {
    const name = ent.name;
    if (name.startsWith(".")) continue;
    const ext = extname(name).toLowerCase();
    if (ext !== ".exe" && ext !== ".bat" && ext !== ".com") continue;
    const stem = normalizeGameName(basename(name, extname(name)));
    if (!stem || isExcludedStem(stem)) continue;
    const bucket = ext.slice(1);
    candidates[bucket].push({ name, stem });
  }

  const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const sizeOf = (name) => {
    try {
      return statSync(join(dir, name)).size;
    } catch {
      return 0;
    }
  };
  const pickLargest = (list) =>
    [...list].sort((a, b) => {
      const delta = sizeOf(b.name) - sizeOf(a.name);
      return delta !== 0 ? delta : byName(a, b);
    })[0];

  const bats = [...candidates.bat].sort(byName);
  let pickedBat = null;
  if (bats.length === 1) {
    pickedBat = bats[0];
  } else if (bats.length > 1) {
    pickedBat =
      bats.find((bat) => gameStem && bat.stem === gameStem) ||
      bats.find((bat) => LAUNCH_BAT_NAMES.has(bat.stem)) ||
      null;
  }
  if (pickedBat) return pickedBat.name;

  if (candidates.exe.length > 0) {
    const matching = candidates.exe.filter(
      (exe) => gameStem && exe.stem === gameStem,
    );
    const chosen =
      matching.length > 0 ? pickLargest(matching) : pickLargest(candidates.exe);
    return chosen.name;
  }

  if (candidates.com.length > 0) {
    return pickLargest(candidates.com).name;
  }

  return null;
}

function buildGameSpec(dir, dirName, env = process.env) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }

  const fileEntries = entries.filter((entry) => !entry.isDirectory());
  const fileByNameLower = new Map();
  for (const entry of fileEntries) {
    const lower = entry.name.toLowerCase();
    if (!fileByNameLower.has(lower)) fileByNameLower.set(lower, entry.name);
  }

  const curated = CURATED_BY_DIR.get(String(dirName).toUpperCase()) || null;

  // 1. Manifest override
  const manifestFile = fileByNameLower.get("game.json");
  if (manifestFile) {
    try {
      const parsed = JSON.parse(readFileSync(join(dir, manifestFile), "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const wanted = typeof parsed.exe === "string" ? parsed.exe.trim() : "";
        const actualExe = wanted
          ? fileByNameLower.get(wanted.toLowerCase())
          : null;
        if (actualExe) {
          const exeStem = basename(actualExe, extname(actualExe));
          const title =
            (typeof parsed.title === "string" && parsed.title.trim()) ||
            (typeof parsed.name === "string" && parsed.name.trim()) ||
            (curated && curated.title) ||
            humanizeDirName(dirName);
          const manifestAliases = Array.isArray(parsed.aliases)
            ? parsed.aliases.filter(
                (alias) => typeof alias === "string" && alias.trim(),
              )
            : null;
          const baseAliases = manifestAliases
            ? manifestAliases
            : curated && Array.isArray(curated.aliases)
              ? curated.aliases
              : [];
          const aliases = dedupeStrings([
            ...baseAliases,
            typeof parsed.name === "string" ? parsed.name : "",
            dirName,
            exeStem,
            normalizeGameName(dirName),
            normalizeGameName(exeStem),
            alphaNumSplit(dirName),
            alphaNumSplit(exeStem),
          ]);
          const cycles =
            typeof parsed.cycles === "number" && Number.isFinite(parsed.cycles)
              ? parsed.cycles
              : curated && typeof curated.cycles === "number"
                ? curated.cycles
                : null;
          const prompt =
            typeof parsed.prompt === "string"
              ? parsed.prompt
              : curated && typeof curated.prompt === "string"
                ? curated.prompt
                : null;
          return makeSpec({
            id: dirName,
            title,
            dir,
            exe: actualExe,
            aliases,
            cycles,
            prompt,
            source: "manifest",
          });
        }
      }
    } catch {
      // Invalid manifest: fall through to curated/heuristic discovery.
    }
  }

  // 2. Curated games
  if (curated) {
    let actualExe = fileByNameLower.get(curated.exe.toLowerCase()) || null;
    if (!actualExe) {
      actualExe = pickHeuristicLaunchFile(dir, dirName, fileEntries);
    }
    if (actualExe) {
      const exeStem = basename(actualExe, extname(actualExe));
      const aliases = dedupeStrings([
        ...(Array.isArray(curated.aliases) ? curated.aliases : []),
        dirName,
        exeStem,
        normalizeGameName(dirName),
        normalizeGameName(exeStem),
        alphaNumSplit(dirName),
        alphaNumSplit(exeStem),
      ]);
      return makeSpec({
        id: dirName,
        title: curated.title || humanizeDirName(dirName),
        dir,
        exe: actualExe,
        aliases,
        cycles: curated.cycles ?? null,
        prompt: curated.prompt ?? null,
        source: "curated",
      });
    }
    return null;
  }

  // 3. Heuristic discovery
  const launchExe = pickHeuristicLaunchFile(dir, dirName, fileEntries);
  if (!launchExe) return null;

  const exeStem = basename(launchExe, extname(launchExe));
  const aliases = dedupeStrings([
    dirName,
    normalizeGameName(dirName),
    alphaNumSplit(dirName),
    exeStem,
    normalizeGameName(exeStem),
    alphaNumSplit(exeStem),
  ]);
  return makeSpec({
    id: dirName,
    title: humanizeDirName(dirName),
    dir,
    exe: launchExe,
    aliases,
    cycles: null,
    prompt: null,
    source: "heuristic",
  });
}

export function discoverGames({
  rootDir = DEFAULT_GAMES_DIR,
  env = process.env,
} = {}) {
  const expanded = expandHome(rootDir, env);
  if (!expanded) return [];
  const root = resolve(expanded);
  let entries;
  try {
    const st = statSync(root);
    if (!st.isDirectory()) return [];
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const games = [];
  for (const entry of entries) {
    const name = entry.name;
    if (name.startsWith(".")) continue;
    if (!entry.isDirectory()) continue;
    if (name === "node_modules" || name === "repos") continue;
    const dir = resolve(root, name);
    const spec = buildGameSpec(dir, name, env);
    if (spec) games.push(spec);
  }

  games.sort((a, b) => {
    const byTitle = a.title.localeCompare(b.title, "en");
    if (byTitle !== 0) return byTitle;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return games;
}

function extractFromClause(query) {
  const quoted = query.match(/\s+from\s+["']([^"']+)["']\s*$/i);
  if (quoted && typeof quoted.index === "number") {
    return { path: quoted[1], rest: query.slice(0, quoted.index) };
  }
  const bare = query.match(/\s+from\s+([^\s,]+)\s*$/i);
  if (bare && typeof bare.index === "number") {
    return { path: bare[1], rest: query.slice(0, bare.index) };
  }
  return null;
}

function gameKeys(game) {
  const keys = [];
  const add = (value) => {
    const norm = normalizeGameName(value);
    if (norm) keys.push(norm);
  };
  add(game.id);
  add(game.title);
  if (Array.isArray(game.aliases)) {
    for (const alias of game.aliases) add(alias);
  }
  if (typeof game.exe === "string" && game.exe) {
    add(basename(game.exe, extname(game.exe)));
  }
  return keys;
}

function scoreGame(norm, game) {
  let best = 0;
  for (const key of gameKeys(game)) {
    if (key === norm) {
      best = Math.max(best, 1000);
      continue;
    }
    if (norm.length >= 3) {
      if (key.startsWith(norm)) best = Math.max(best, 700);
      else if (key.length >= 3 && norm.startsWith(key))
        best = Math.max(best, 700);
      if (key.includes(norm)) best = Math.max(best, 500);
      else if (key.length >= 3 && norm.includes(key))
        best = Math.max(best, 500);
    }
  }
  return best;
}

function compareTie(a, b) {
  const lenA = normalizeGameName(a.title).length;
  const lenB = normalizeGameName(b.title).length;
  if (lenA !== lenB) return lenA - lenB;
  const byTitle = String(a.title).localeCompare(String(b.title), "en");
  if (byTitle !== 0) return byTitle;
  return -1;
}

export function matchGame(query, games) {
  if (typeof query !== "string") return null;
  const trimmed = query.trim();
  if (!trimmed) return null;

  const fromClause = extractFromClause(trimmed);
  let workingQuery = trimmed;
  if (fromClause) {
    const expanded = expandHome(fromClause.path, process.env);
    const targetDir = resolve(expanded);
    try {
      if (statSync(targetDir).isDirectory()) {
        const spec = buildGameSpec(targetDir, basename(targetDir), process.env);
        if (spec && spec.exe) return spec;
      }
    } catch {
      // Missing directory: fall through to name matching.
    }
    workingQuery = fromClause.rest.trim() || "";
    if (!workingQuery) return null;
  }

  const stripped = workingQuery.replace(
    /^\s*(?:play|играть\s+в|поиграй\s+в)\s+/i,
    "",
  );
  const norm = normalizeGameName(stripped);
  if (!norm) return null;
  if (!Array.isArray(games) || games.length === 0) return null;

  let best = null;
  let bestScore = 0;
  for (const game of games) {
    if (!game || typeof game !== "object") continue;
    const score = scoreGame(norm, game);
    if (score <= 0) continue;
    if (
      !best ||
      score > bestScore ||
      (score === bestScore && compareTie(game, best) < 0)
    ) {
      best = game;
      bestScore = score;
    }
  }
  return bestScore > 0 ? best : null;
}

export function dosboxBinary({
  env = process.env,
  existsSyncFn = existsSync,
} = {}) {
  const check = typeof existsSyncFn === "function" ? existsSyncFn : existsSync;
  const override =
    env && typeof env.DOSBOX_X_BIN === "string" ? env.DOSBOX_X_BIN.trim() : "";
  if (override && check(override)) return override;
  for (const candidate of DOSBOX_FALLBACK_PATHS) {
    if (check(candidate)) return candidate;
  }
  return null;
}

function assertConfString(
  value,
  fieldName,
  { allowLineBreaks = false, allowQuote = false } = {},
) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`invalid conf field: ${fieldName}`);
  }
  if (!allowLineBreaks && /[\r\n]/.test(value)) {
    throw new Error(`invalid conf field: ${fieldName}`);
  }
  if (!allowQuote && value.includes('"')) {
    throw new Error(`invalid conf field: ${fieldName}`);
  }
}

export function buildDosboxConfig({
  mountPath,
  cdDir = null,
  exeCommand,
  cycles = 3000,
  sound = true,
  windowWidth = 960,
  windowHeight = 600,
  quitWarning = false,
} = {}) {
  assertConfString(mountPath, "mountPath");
  assertConfString(exeCommand, "exeCommand");
  if (cdDir !== null && cdDir !== undefined) {
    if (
      typeof cdDir !== "string" ||
      /[\r\n]/.test(cdDir) ||
      cdDir.includes('"')
    ) {
      throw new Error("invalid conf field: cdDir");
    }
  }
  if (!Number.isInteger(cycles) || cycles < 100) {
    throw new Error("invalid conf field: cycles");
  }
  if (!Number.isInteger(windowWidth) || windowWidth < 320) {
    throw new Error("invalid conf field: windowWidth");
  }
  if (!Number.isInteger(windowHeight) || windowHeight < 320) {
    throw new Error("invalid conf field: windowHeight");
  }

  const posixMount = mountPath.replace(/\\/g, "/");
  const lines = [
    "[sdl]",
    "fullscreen = false",
    `windowresolution = ${windowWidth}x${windowHeight}`,
    "output = default",
    "usescancodes = true",
    "",
    "[dosbox]",
    "machine = vga",
    `quit warning = ${quitWarning ? "true" : "false"}`,
    "",
    "[cpu]",
    "core = auto",
    `cycles = fixed ${cycles}`,
    "",
    "[mixer]",
    `nosound = ${sound === false ? "true" : "false"}`,
    "",
    "[autoexec]",
    "@echo off",
    `mount c "${posixMount}"`,
    "c:",
  ];
  if (typeof cdDir === "string" && cdDir !== "") {
    lines.push(`cd ${cdDir}`);
  }
  lines.push(exeCommand);
  lines.push("EXIT");
  return `${lines.join("\n")}\n`;
}

function directorySize(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) total += directorySize(full);
    else if (st.isFile()) total += st.size;
  }
  return total;
}

export function prepareGameSession(
  game,
  {
    cycles = null,
    sound = true,
    windowWidth = 960,
    windowHeight = 600,
    quitWarning = false,
    baseWorkRoot = tmpdir(),
    maxCopyBytes = 2147483648,
  } = {},
) {
  if (
    !game ||
    typeof game !== "object" ||
    typeof game.dir !== "string" ||
    !game.dir.trim() ||
    typeof game.exe !== "string" ||
    !game.exe.trim()
  ) {
    throw new Error("invalid_game");
  }

  let dirStat;
  try {
    dirStat = statSync(game.dir);
  } catch {
    throw new Error("game_dir_not_found");
  }
  if (!dirStat.isDirectory()) throw new Error("game_dir_not_found");

  const totalBytes = directorySize(game.dir);
  if (totalBytes > maxCopyBytes) {
    throw new Error("game_too_large");
  }

  mkdirSync(baseWorkRoot, { recursive: true });
  const workRoot = mkdtempSync(join(baseWorkRoot, "jev-game-run-"));
  try {
    const copyDir = join(workRoot, game.id || basename(game.dir));
    cpSync(game.dir, copyDir, { recursive: true });

    const savesDir = join(workRoot, "saves");
    mkdirSync(savesDir, { recursive: true });

    const confPath = join(workRoot, "dosbox.conf");
    const confText = buildDosboxConfig({
      mountPath: workRoot,
      cdDir: basename(copyDir),
      exeCommand: game.exe,
      cycles: cycles ?? game.cycles ?? 3000,
      sound,
      windowWidth,
      windowHeight,
      quitWarning,
    });
    writeFileSync(confPath, confText);

    const binaryArgs = [
      "-conf",
      confPath,
      "-nopromptfolder",
      "-defaultmapper",
      "-exit",
      "-savedir",
      savesDir,
    ];

    return { workRoot, confPath, copyDir, savesDir, binaryArgs };
  } catch (err) {
    try {
      rmSync(workRoot, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup; surface the original failure.
    }
    throw err;
  }
}

export function launchGame(
  game,
  {
    binary = null,
    cycles = null,
    sound = true,
    windowWidth = 960,
    windowHeight = 600,
    quitWarning = false,
    baseWorkRoot = tmpdir(),
    env = process.env,
    spawnImpl = null,
  } = {},
) {
  const bin = binary || dosboxBinary({ env });
  if (!bin) throw new Error("dosbox_not_found");

  const prep = prepareGameSession(game, {
    cycles,
    sound,
    windowWidth,
    windowHeight,
    quitWarning,
    baseWorkRoot,
  });

  const stdoutLog = join(prep.workRoot, "dosbox.out.log");
  const stderrLog = join(prep.workRoot, "dosbox.err.log");

  let child;
  let outFd = null;
  let errFd = null;
  let spawnFailed = false;
  try {
    outFd = openSync(stdoutLog, "w");
    errFd = openSync(stderrLog, "w");
    const spawner = spawnImpl ?? spawn;
    child = spawner(bin, prep.binaryArgs, {
      detached: true,
      stdio: ["ignore", outFd, errFd],
      env: { ...env },
    });
  } catch (err) {
    spawnFailed = true;
    throw err;
  } finally {
    if (typeof outFd === "number") {
      try {
        closeSync(outFd);
      } catch {
        // ignore close errors
      }
    }
    if (typeof errFd === "number") {
      try {
        closeSync(errFd);
      } catch {
        // ignore close errors
      }
    }
    if (spawnFailed) {
      try {
        rmSync(prep.workRoot, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  }

  if (child && typeof child.unref === "function") child.unref();

  const handle = {
    pid: child && Number.isInteger(child.pid) ? child.pid : null,
    binary: bin,
    game,
    workRoot: prep.workRoot,
    confPath: prep.confPath,
    copyDir: prep.copyDir,
    savesDir: prep.savesDir,
    stdoutLog,
    stderrLog,
    app: "dosbox-x",
    startedAt: new Date().toISOString(),
  };
  Object.defineProperty(handle, "child", { value: child, enumerable: false });
  return handle;
}

export async function stopGame(
  handle,
  {
    timeoutMs = 5000,
    removeWorkDir = true,
    killImpl = null,
    sleepImpl = null,
    existsSyncFn = null,
    rmSyncFn = null,
  } = {},
) {
  const kill =
    typeof killImpl === "function"
      ? killImpl
      : (pid, sig) => process.kill(pid, sig);
  const sleep =
    typeof sleepImpl === "function"
      ? sleepImpl
      : (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
  const exists = typeof existsSyncFn === "function" ? existsSyncFn : existsSync;
  const remove = typeof rmSyncFn === "function" ? rmSyncFn : rmSync;

  const pid =
    handle &&
    typeof handle === "object" &&
    typeof handle.pid === "number" &&
    Number.isInteger(handle.pid)
      ? handle.pid
      : null;

  if (handle && typeof handle === "object" && stoppedHandles.has(handle)) {
    return {
      ok: true,
      alreadyStopped: true,
      pid,
      sigkillUsed: false,
      exitedAfterSigterm: true,
      workDirRemoved: false,
    };
  }

  const isAlive = (targetPid) => {
    try {
      kill(targetPid, 0);
      return true;
    } catch {
      return false;
    }
  };

  let alive = false;
  let sigkillUsed = false;
  let exitedAfterSigterm = true;

  if (pid !== null && pid > 1) {
    alive = isAlive(pid);
    if (alive) {
      try {
        kill(pid, "SIGTERM");
      } catch {
        // ESRCH and similar: process state is checked by polling below.
      }
      let waited = 0;
      const termTimeout = Math.max(0, Number(timeoutMs) || 0);
      while (waited < termTimeout) {
        await sleep(100);
        waited += 100;
        if (!isAlive(pid)) {
          alive = false;
          break;
        }
      }
      if (alive) {
        exitedAfterSigterm = false;
        sigkillUsed = true;
        try {
          kill(pid, "SIGKILL");
        } catch {
          // ignore
        }
        let waitedKill = 0;
        while (waitedKill < 1000) {
          await sleep(100);
          waitedKill += 100;
          if (!isAlive(pid)) {
            alive = false;
            break;
          }
        }
      }
    }
  }

  const ok = pid !== null && pid > 1 ? !alive : true;

  if (handle && typeof handle === "object") stoppedHandles.add(handle);

  let workDirRemoved = false;
  let workDirError = null;
  if (removeWorkDir && handle?.workRoot && exists(handle.workRoot)) {
    try {
      remove(handle.workRoot, { recursive: true, force: true });
      workDirRemoved = true;
    } catch (err) {
      workDirRemoved = false;
      workDirError = err && err.message ? String(err.message) : String(err);
    }
  }

  const result = {
    ok,
    pid,
    sigkillUsed,
    exitedAfterSigterm,
    workDirRemoved,
  };
  if (workDirError !== null) result.workDirError = workDirError;
  return result;
}
