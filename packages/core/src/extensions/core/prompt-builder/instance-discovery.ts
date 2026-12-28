/**
 * Instance discovery: the pi-core build, the pi-braid package and the peer `pi`
 * processes around this session. Supplies the version/root fields and the
 * other-instances list that instance-composition.ts renders.
 *
 * Module state: `_otherPiCache` (TTL cache for the ps+lsof scan) lives here and
 * is read only through `discoverOtherPiInstances`.
 */

import { execSync, spawnSync } from "node:child_process";
import { readFileSync, existsSync, realpathSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION as PI_CORE_VERSION } from "@earendil-works/pi-coding-agent";

export interface PiVersionInfo {
  /** The running library's own `VERSION`; the package.json version found by
   *  the walk only when that export is unavailable. */
  version: string;
  root: string;
  /** Path to the resolved `pi` binary. */
  binary: string;
}

/**
 * Split a PATH-style variable into non-empty entries. Windows separates
 * entries with `;` so drive-letter colons stay intact; POSIX uses `:`.
 */
export function splitPathEntries(
  pathValue: string | undefined | null,
  delim: string = delimiter,
): string[] {
  return (pathValue ?? "").split(delim).filter(Boolean);
}

/** Candidate executable names for the `pi` binary on a platform. */
export function piBinaryCandidateNames(platform: string = process.platform): string[] {
  return platform === "win32" ? ["pi.exe", "pi.cmd", "pi.bat", "pi"] : ["pi"];
}

/** True when a candidate sits in a project-local node_modules/.bin directory.
 *  Windows backslashes are normalized before the segment check. */
export function isProjectLocalBinPath(candidate: string): boolean {
  return candidate.replace(/\\/g, "/").includes("/node_modules/.bin/");
}

/** Command and exec options for the PATH fallback that locates `pi`.
 *  `where pi` is a real cmd.exe builtin program on Windows; `which pi`
 *  runs on POSIX. Stderr is ignored so a missing binary never prints, and
 *  a non-zero exit throws into the caller's catch. */
export function piLookupExecSpec(platform: string = process.platform): {
  command: string;
  options: {
    encoding: "utf8";
    timeout: number;
    stdio: ["ignore", "pipe", "ignore"];
    windowsHide: boolean;
  };
} {
  return {
    command: platform === "win32" ? "where pi" : "which pi",
    options: {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    },
  };
}

/**
 * The pi-core version of the library braid is loaded into, read from pi-core's
 * own `VERSION` export.
 *
 * Braid is loaded by the harness, so that constant names the core actually
 * running. A filesystem walk cannot answer the same question: the managed
 * install keeps the entrypoint as a regular shell shim at `bin/pi` (so
 * `realpathSync` changes nothing) and the package in a sibling
 * `install/releases/<version>/node_modules` subtree, which no ancestor of
 * `bin/` contains. Null when the export is absent or is not a version, so the
 * caller falls back to the walk.
 */
function piCoreVersionFromLibrary(): string | null {
  const value = typeof PI_CORE_VERSION === "string" ? PI_CORE_VERSION.trim() : "";
  return /^\d+\.\d+\.\d+/.test(value) ? value : null;
}

/** The pi-core the current process is running over: the library's `VERSION`
 *  for the version, the filesystem walk for the binary and package folder. */
export function discoverRunningPi(): PiVersionInfo {
  const located = locateRunningPi();
  const libraryVersion = piCoreVersionFromLibrary();
  return libraryVersion ? { ...located, version: libraryVersion } : located;
}

/** Walk PATH and the filesystem for the running pi binary and its package
 *  folder. Supplies `root` and `binary`, and a version only as the fallback
 *  for a runtime where pi-core's `VERSION` export is missing. */
function locateRunningPi(): PiVersionInfo {
  // 1. Find the actually-running `pi` binary. We DON'T just call
  //    `which pi` because that follows PATH order and can return a
  //    stale binary from a sibling repo's `node_modules/.bin` (e.g.
  //    when running tests from inside a repo, npm puts
  //    `<repo>/node_modules/.bin` first in PATH and `which pi` then
  //    resolves to that repo's old pinned binary instead of the
  //    user's actually-installed one). Instead, walk PATH manually
  //    and skip any entry containing `/node_modules/.bin/` -- those
  //    are project-local installs and almost always stale relative
  //    to the user's mise/npm-global install.
  const PATH_DIRS = splitPathEntries(process.env.PATH);
  let binary = "";
  for (const dir of PATH_DIRS) {
    for (const name of piBinaryCandidateNames()) {
      const candidate = join(dir, name);
      if (!existsSync(candidate)) continue;
      if (isProjectLocalBinPath(candidate)) continue;
      binary = candidate;
      break;
    }
    if (binary) break;
  }
  // Fallback to `where pi` on Windows, `which pi` on POSIX, if PATH walking
  // didn't find anything (e.g. PATH is unset or unusual shell).
  if (!binary) {
    try {
      const spec = piLookupExecSpec();
      const out = execSync(spec.command, spec.options);
      binary =
        out
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find(Boolean) ?? "";
    } catch {
      binary = "";
    }
  }
  if (!binary || !existsSync(binary)) {
    // Fall back: walk up from process.argv[1] looking for the
    // pi-coding-agent package. This works when invoked through
    // node directly (e.g. `node /path/to/pi-coding-agent/dist/cli.js`).
    let dir = "";
    try {
      const argv1 = process.argv[1];
      if (argv1) dir = dirname(argv1);
    } catch {
      dir = "";
    }
    if (!dir) return { version: "unknown", root: "", binary: "" };
    for (let i = 0; i < 8; i++) {
      const candidate = join(dir, "package.json");
      if (existsSync(candidate)) {
        try {
          const pkg = JSON.parse(readFileSync(candidate, "utf8"));
          if (pkg.name === "@earendil-works/pi-coding-agent") {
            return { version: pkg.version ?? "unknown", root: dir, binary: dir };
          }
        } catch {
          // continue
        }
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return { version: "unknown", root: "", binary: "" };
  }
  // 2. Resolve any symlinks (mise installs `bin/pi` as a symlink to
  //    `lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js`).
  try {
    binary = realpathSync(binary);
  } catch {
    // not a symlink, fall through
  }
  // 3. Walk up from the binary looking for the pi-coding-agent
  //    package. Two strategies per level:
  //      a) `<dir>/node_modules/@earendil-works/pi-coding-agent/package.json`
  //         (mise / npm global layout: the binary's sibling-parent
  //         holds the package in its node_modules).
  //      b) `<dir>/package.json` whose `name` field matches
  //         (source / monorepo layout: the binary lives inside
  //         the package itself).
  let dir = dirname(binary);
  for (let i = 0; i < 10; i++) {
    // Strategy (a): node_modules lookup.
    const nmCandidate = join(
      dir,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "package.json",
    );
    if (existsSync(nmCandidate)) {
      try {
        const pkg = JSON.parse(readFileSync(nmCandidate, "utf8"));
        if (pkg.name === "@earendil-works/pi-coding-agent") {
          return {
            version: pkg.version ?? "unknown",
            root: dirname(dirname(dirname(nmCandidate))),
            binary,
          };
        }
      } catch {
        // continue
      }
    }
    // Strategy (b): direct package.json lookup.
    const directCandidate = join(dir, "package.json");
    if (existsSync(directCandidate)) {
      try {
        const pkg = JSON.parse(readFileSync(directCandidate, "utf8"));
        if (pkg.name === "@earendil-works/pi-coding-agent") {
          return { version: pkg.version ?? "unknown", root: dir, binary };
        }
      } catch {
        // continue
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { version: "unknown", root: "", binary };
}

export function readBraidVersion(): { version: string; root: string } {
  try {
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 8; i++) {
      const pkgPath = join(dir, "package.json");
      if (existsSync(pkgPath)) {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        if (pkg.name === "pi-braid") return { version: pkg.version ?? "unknown", root: dir };
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // fall through
  }
  // No cwd fallback: the compact line renders this path as the braid root,
  // and a cwd there would read as a real install while duplicating the
  // pi-injected <cwd>. An unresolved root is the honest value.
  return { version: "unknown", root: "" };
}

// Discovers all `pi` processes running on the system (including the current
// one) and their working directories. Uses `ps` + `lsof` on macOS/Linux.
// Results are cached with a short TTL to avoid repeated `lsof` calls.

export interface OtherPiInstance {
  pid: number;
  cwd: string;
  /** Elapsed time formatted as a human-readable string (e.g. "5h 25m"). */
  elapsed: string;
  /** Terminal the process is attached to (e.g. "ttys002"). */
  tty: string;
  /** Whether this is the current process. */
  isCurrent: boolean;
}

const CACHE_TTL_MS = 5_000;
let _otherPiCache: { data: OtherPiInstance[]; timestamp: number } | null = null;

export function discoverOtherPiInstances(): OtherPiInstance[] {
  const now = Date.now();
  if (_otherPiCache && now - _otherPiCache.timestamp < CACHE_TTL_MS) {
    return _otherPiCache.data;
  }

  const instances: OtherPiInstance[] = [];
  const currentPid = process.pid;

  try {
    // Match the exact command name "pi" (not grep, not "pi-braid", not "pi-coding-agent").
    const psOut = spawnSync("ps", ["-eo", "pid=,etime=,tty=,comm=", "-o", "command="], {
      encoding: "utf8",
      timeout: 5000,
    });
    if (psOut.status !== 0) return [];

    const lines = psOut.stdout.trim().split("\n");
    const piPids: number[] = [];
    const piLines: Map<number, { elapsed: string; tty: string }> = new Map();

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 4) continue;

      const pid = parseInt(parts[0], 10);
      if (isNaN(pid)) continue;

      const elapsed = parts[1];
      const tty = parts[2];
      const comm = parts[3];
      const command = parts.slice(4).join(" ");

      const isPiProcess =
        comm === "pi" || command.includes("pi-coding-agent") || command.includes("/pi");

      if (isPiProcess) {
        piPids.push(pid);
        piLines.set(pid, { elapsed, tty });
      }
    }

    // Batch all PIDs into a single `lsof` call for efficiency.
    if (piPids.length > 0) {
      const pidList = piPids.join(",");
      const lsofOut = spawnSync("lsof", ["-a", "-p", pidList, "-d", "cwd", "-F", "n"], {
        encoding: "utf8",
        timeout: 5000,
      });

      if (lsofOut.status === 0) {
        // Parse lsof output: each entry has a 'p<PID>' line followed by
        // 'fcwd' and 'n<path>' lines. We want the 'n<path>' after 'fcwd'.
        const lsofLines = lsofOut.stdout.split("\n");
        let currentPidEntry = 0;
        let afterCwd = false;

        for (const line of lsofLines) {
          const trimmed = line.trim();
          if (!trimmed) continue;

          if (trimmed.startsWith("p")) {
            currentPidEntry = parseInt(trimmed.slice(1), 10) || 0;
            afterCwd = false;
          } else if (trimmed === "fcwd") {
            afterCwd = true;
          } else if (afterCwd && trimmed.startsWith("n")) {
            const cwd = trimmed.slice(1);
            const info = piLines.get(currentPidEntry);
            if (info) {
              instances.push({
                pid: currentPidEntry,
                cwd,
                elapsed: info.elapsed,
                tty: info.tty,
                isCurrent: currentPidEntry === currentPid,
              });
            }
            afterCwd = false;
            currentPidEntry = 0;
          }
        }
      }

      // Fallback: for PIDs where lsof didn't return a cwd (e.g. permission
      // denied), still add them with unknown cwd.
      for (const pid of piPids) {
        if (!instances.find((i) => i.pid === pid)) {
          const info = piLines.get(pid);
          if (info) {
            instances.push({
              pid,
              cwd: "(unknown)",
              elapsed: info.elapsed,
              tty: info.tty,
              isCurrent: pid === currentPid,
            });
          }
        }
      }
    }
  } catch {
    // Non-fatal - instance discovery is a best-effort bonus
  }

  instances.sort((a, b) => {
    if (a.isCurrent) return -1;
    if (b.isCurrent) return 1;
    return a.pid - b.pid;
  });

  _otherPiCache = { data: instances, timestamp: now };
  return instances;
}
