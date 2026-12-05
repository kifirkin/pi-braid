#!/usr/bin/env node
/**
 * check-pi-drift.mjs - one line at boot: does the pi this host runs still match
 * the surface braid recorded?
 *
 * The record follows the version this workspace compiles against, which is why
 * `check-pi-surface.mjs` reads the workspace's own node_modules by default and
 * `PI-UPGRADE.md` says the runtime install is read, never gated. That leaves the
 * other half of the upgrade unowned: nobody compares the record to the release
 * the host actually runs, so the pin moves when someone happens to run a
 * command. This script is the comparison, in the shape a boot line can carry.
 *
 *   node packages/core/scripts/check-pi-drift.mjs --install <pi install root> [--manifest <path>]
 *
 * `<pi install root>` is the directory that holds `current-version` and
 * `releases/`; the version in that file names the release compared. Only the
 * release directory is read: this script spawns the checker and nothing else,
 * so no network, no registry and no install are involved.
 *
 * The comparison itself is `check-pi-surface.mjs --check`, whose manifest
 * resolves next to that script rather than from the working directory, so the
 * gate passes from any cwd. `--manifest` is passed through for a caller holding
 * a record somewhere else.
 *
 * Output, one shape per outcome:
 *
 *   pi surface: clean (1.8.0)
 *   pi surface: 5 difference(s) against the installed 1.8.0
 *     <each difference, as the checker printed it>
 *     re-record with: node packages/core/scripts/check-pi-surface.mjs --record
 *   pi surface: cannot compare: <reason>
 *
 * Exit codes: 0 agree, 1 the surface moved, 2 the install or the checker could
 * not be read (an exit a boot line must be able to tell apart from drift).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const HERE = dirname(fileURLToPath(import.meta.url));
const CHECKER = join(HERE, "check-pi-surface.mjs");
const SCOPED = join("node_modules", "@earendil-works", "pi-coding-agent");

const USAGE = `usage: node packages/core/scripts/check-pi-drift.mjs --install <pi install root> [--manifest <path>]

  --install   directory holding current-version and releases/ (e.g. ~/.pi/agent/install)
  --manifest  record path (default: the record beside check-pi-surface.mjs)
`;

function parseArgs(argv) {
  const args = { install: "", manifest: "" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--install" || arg === "--manifest") {
      const value = argv[++i];
      if (!value) return { error: `${arg} needs a path` };
      args[arg.slice(2)] = isAbsolute(value) ? value : resolve(process.cwd(), value);
    } else if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else {
      return { error: `unknown argument ${arg}` };
    }
  }
  if (!args.install && !args.help) return { error: "--install is required" };
  return args;
}

function compare(args) {
  const versionFile = join(args.install, "current-version");
  if (!existsSync(versionFile)) {
    return { code: 2, reason: `no current-version in ${args.install}` };
  }
  const version = readFileSync(versionFile, "utf8").trim();
  if (version === "") return { code: 2, reason: `${versionFile} is empty` };

  const piRoot = join(args.install, "releases", version, SCOPED);
  if (!existsSync(piRoot)) {
    return { code: 2, reason: `no release at ${piRoot} for ${version}` };
  }
  if (!existsSync(CHECKER)) return { code: 2, reason: `no checker at ${CHECKER}` };

  const argv = [CHECKER, "--check"];
  if (args.manifest) argv.push("--manifest", args.manifest);
  const ran = spawnSync(process.execPath, argv, {
    encoding: "utf8",
    env: { ...process.env, PI_SURFACE_PI_ROOT: piRoot },
  });
  if (ran.error) return { code: 2, reason: `could not run ${CHECKER} (${ran.error.message})` };

  const output = `${ran.stdout ?? ""}${ran.stderr ?? ""}`;
  const lines = output.split("\n").filter((line) => line.trim() !== "");
  if (ran.status === 0) return { code: 0, version, notes: lines.filter((line) => line.startsWith("  ")) };

  const heading = /^check-pi-surface: (\d+) difference\(s\)/.exec(lines[0] ?? "");
  if (ran.status === 1 && heading) {
    // The checker ends its failure with its own re-record line and closes with
    // an additions block whose heading is indented like a difference; neither
    // is a difference, and the line printed here is the one this script owns.
    const own = (line) =>
      line.startsWith("  ") &&
      !line.startsWith("    ") &&
      !line.startsWith("  also,") &&
      !/^\s+re-record with:/.test(line);
    return { code: 1, version, count: Number(heading[1]), differences: lines.slice(1).filter(own) };
  }
  return { code: 2, reason: `the checker exited ${ran.status}`, output };
}

function report(result) {
  if (result.code === 2) {
    console.log(`pi surface: cannot compare: ${result.reason}`);
    if (result.output) {
      for (const line of result.output.split("\n")) if (line.trim() !== "") console.log(`  ${line}`);
    }
    return 2;
  }
  if (result.code === 0) {
    console.log(`pi surface: clean (${result.version})`);
    for (const note of result.notes ?? []) console.log(note);
    return 0;
  }
  const noun = result.count === 1 ? "difference" : "differences";
  console.log(`pi surface: ${result.count} ${noun} against the installed ${result.version}`);
  for (const line of result.differences) console.log(line);
  console.log("  re-record with: node packages/core/scripts/check-pi-surface.mjs --record");
  return 1;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.error) {
    console.error(`check-pi-drift: ${args.error}\n\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    console.log(USAGE.trimEnd());
    return 0;
  }
  return report(compare(args));
}

process.exit(main());
