// Host tool discovery for the controller: which application bundles and CLI
// executables on PATH a goal mentions. Discovery is generic over the goal
// tokens, with injectable PATH and filesystem checks so tests stay off the
// real machine.
import { accessSync, constants, existsSync, readdirSync } from "node:fs";
import { delimiter, join } from "node:path";
import { resolveMacAppName } from "./tools.mjs";

const MAX_TOKENS = 6;
const MAX_TOOLS = 4;

// Generic action and filler vocabulary shared by desktop requests. App and
// game names never belong here.
const STOPWORDS = new Set([
  "open",
  "run",
  "play",
  "start",
  "launch",
  "use",
  "the",
  "a",
  "an",
  "in",
  "on",
  "with",
  "me",
  "please",
  "app",
  "application",
  "game",
  "program",
  "let",
  "let's",
  "lets",
  "my",
  "and",
  "to",
  "for",
  "calculate",
  "compute",
  "find",
  "show",
  "read",
  "type",
  "write",
  "this",
  "that",
  "it",
  "is",
  "are",
  "of",
  "from",
  "about",
  "into",
  "onto",
  "up",
  "out",
  "new",
  "some",
  "one",
  "then",
  "do",
  "does",
  "make",
  "get",
  "go",
  "press",
  "enter",
  "can",
  "you",
  "could",
  "would",
  "need",
  "want",
  "turn",
  "switch",
  "bring",
  "focus",
  "click",
  "select",
  "field",
  "button",
  "window",
  "screen",
  "desktop",
  "computer",
  "mac",
  "открой",
  "запусти",
  "поиграй",
  "игра",
  "игру",
  "играть",
  "программа",
  "приложение",
  "запуск",
  "мне",
  "пожалуйста",
  "откроем",
  "поиграем",
  "открыть",
  "переключись",
  "покажи",
  "нажми",
  "введи",
  "напиши",
  "текст",
  "окно",
  "экран",
  "компьютер",
  "давай",
  "хочу",
  "нужно",
  "это",
  "для",
]);

function defaultFsCheck(fullPath) {
  try {
    if (!existsSync(fullPath)) return false;
    accessSync(fullPath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function candidateWords(goal) {
  const source = String(goal ?? "");
  const matches = source.match(/[\p{L}][\p{L}\p{N}_-]{1,30}/gu) ?? [];
  const out = [];
  const seen = new Set();
  for (const raw of matches) {
    const token = raw.toLowerCase();
    if (STOPWORDS.has(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    out.push({ token, original: raw });
    if (out.length >= MAX_TOKENS) break;
  }
  return out;
}

/** Lowercase candidate tokens from the goal words, filtered to a bounded list
 *  of distinct tokens without generic action words. */
export function candidateAppTokens(goal) {
  return candidateWords(goal).map((entry) => entry.token);
}

/**
 * Resolve up to four host tools mentioned in the goal: installed application
 * bundles (`{ token, kind: "app", name }`) and executable files on PATH
 * (`{ token, kind: "cli", path }`). `pathEnv`, `fsCheck` and `appResolver` are
 * injectable.
 */
export function discoverHostTools(goal, options = {}) {
  const words = candidateWords(goal);
  if (words.length === 0) return [];
  const pathEnv =
    typeof options.pathEnv === "string"
      ? options.pathEnv
      : String(process.env.PATH ?? "");
  const fsCheck =
    typeof options.fsCheck === "function" ? options.fsCheck : defaultFsCheck;
  const appResolver =
    typeof options.appResolver === "function"
      ? options.appResolver
      : (name) => resolveMacAppName(name);
  const listDir =
    typeof options.listDir === "function"
      ? options.listDir
      : (dir) => readdirSync(dir);
  const dirCache = new Map();
  const entriesOf = (dir) => {
    if (dirCache.has(dir)) return dirCache.get(dir);
    let names = [];
    try {
      const raw = listDir(dir);
      if (Array.isArray(raw)) names = raw;
    } catch {
      names = [];
    }
    dirCache.set(dir, names);
    return names;
  };
  const dirs = pathEnv
    .split(delimiter)
    .map((dir) => dir.trim())
    .filter(Boolean);
  const out = [];
  const seen = new Set();
  const push = (entry) => {
    if (out.length >= MAX_TOOLS) return;
    const key =
      entry.kind === "cli" ? `cli:${entry.path}` : `app:${entry.name}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(entry);
  };
  for (const word of words) {
    if (out.length >= MAX_TOOLS) break;
    const { token, original } = word;
    try {
      const name = appResolver(original);
      if (typeof name === "string" && name.trim()) {
        push({ token, kind: "app", name: name.trim() });
      }
    } catch {
      // A resolver miss is not a discovery failure.
    }
    if (out.length >= MAX_TOOLS) break;
    const beforeCli = out.length;
    for (const dir of dirs) {
      const fullPath = join(dir, token);
      let executable = false;
      try {
        executable = fsCheck(fullPath) === true;
      } catch {
        executable = false;
      }
      if (executable) {
        push({ token, kind: "cli", path: fullPath });
        break;
      }
    }
    const foundExactCli = out
      .slice(beforeCli)
      .some((entry) => entry.kind === "cli");
    // Exact binary missing: accept a single unambiguous version/suffix binary
    // such as token-tool when the goal token has no exact executable on PATH.
    // Ambiguous prefixes (two or more distinct executable names) are skipped.
    if (!foundExactCli && token.length >= 3 && out.length < MAX_TOOLS) {
      const suffixMatches = new Map();
      let ambiguous = false;
      for (const dir of dirs) {
        if (ambiguous) break;
        for (const entryName of entriesOf(dir)) {
          if (typeof entryName !== "string") continue;
          if (!entryName.toLowerCase().startsWith(token)) continue;
          const tail = entryName.slice(token.length);
          if (!/^(?:[-_.]|[0-9])/u.test(tail) || tail === "") continue;
          if (!suffixMatches.has(entryName)) {
            const fullPath = join(dir, entryName);
            let executable = false;
            try {
              executable = fsCheck(fullPath) === true;
            } catch {
              executable = false;
            }
            if (executable) suffixMatches.set(entryName, fullPath);
            if (suffixMatches.size > 1) {
              ambiguous = true;
              break;
            }
          }
        }
      }
      if (!ambiguous && suffixMatches.size === 1) {
        const [[, fullPath]] = suffixMatches;
        push({ token, kind: "cli", path: fullPath });
      }
    }
  }
  return out;
}
