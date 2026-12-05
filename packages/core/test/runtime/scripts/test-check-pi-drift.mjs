/**
 * check-pi-drift.mjs contract: one boot line over the release the host runs, and
 * the three outcomes a boot reader must be able to tell apart.
 *
 * The gate's job is to turn the checker's exit into a line and an exit a seat
 * can act on, and its failure mode is subtle: a wrapper that swallows the
 * checker's exit passes at 1.8.0 and passes at 1.6.0 too, which is a gate that
 * cannot redden. So every case here drives the script as a child process and
 * judges the printed line and the exit code, which is the surface the boot path
 * sees.
 *
 * The fixture is a fake pi install: `current-version` plus
 * `releases/<version>/node_modules/@earendil-works/...`, built from the surface
 * rows themselves, so the tree cannot drift when a row is added. The builder is
 * repeated here rather than imported because importing the other test file
 * would register its cases in this run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { SURFACES } from "../../../scripts/pi-surface.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const scripts = resolve(here, "..", "..", "..", "scripts");

/** Run the gate; the working directory is never the one holding the script. */
function run(bin, args, { cwd = tmpdir() } = {}) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8",
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { status: result.status ?? 1, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

function work() {
  return mkdtempSync(join(tmpdir(), "pi-drift-case-"));
}

/**
 * A pi tree under `root` that satisfies every surface row: one interface per
 * recorded symbol, declared in the file its row names.
 */
function fakePi({ root, version = "9.9.9", memberLines = () => ["member: string"] }) {
  const byFile = new Map();
  for (const row of SURFACES) {
    const key = `${row.package}\u0000${row.file}`;
    const blocks = byFile.get(key) ?? [];
    for (const symbol of row.symbols) {
      const body = memberLines(row.name, symbol).map((line) => `    ${line};`);
      blocks.push([`export interface ${symbol} {`, ...body, "}"].join("\n"));
    }
    byFile.set(key, blocks);
  }
  const scoped = join(root, "node_modules", "@earendil-works");
  for (const pkg of new Set(SURFACES.map((row) => row.package))) {
    const dir = join(scoped, pkg.slice(pkg.lastIndexOf("/") + 1));
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: pkg, version }, null, 2)}\n`);
  }
  for (const [key, blocks] of byFile) {
    const [pkg, file] = key.split("\u0000");
    const path = join(scoped, pkg.slice(pkg.lastIndexOf("/") + 1), file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, blocks.length ? `${blocks.join("\n\n")}\n` : "export {};\n");
  }
  return root;
}

/** `<install>/releases/<version>` holding the fake tree, and current-version. */
function fakeInstall(dir, { version = "9.9.9", memberLines } = {}) {
  const release = fakePi({ root: join(dir, "releases", version), version, memberLines });
  writeFileSync(join(dir, "current-version"), `${version}\n`);
  return { install: dir, piRoot: join(release, "node_modules", "@earendil-works", "pi-coding-agent") };
}

/** Record the tree into `manifest`, through the checker the gate spawns. */
function record(piRoot, manifest) {
  const result = spawnSync(process.execPath, [join(scripts, "check-pi-surface.mjs"), "--record", "--manifest", manifest], {
    encoding: "utf8",
    env: { ...process.env, PI_SURFACE_PI_ROOT: piRoot },
  });
  assert.equal(result.status, 0, `record failed:\n${result.stdout}${result.stderr}`);
  return manifest;
}

test("an install that matches the record prints the clean line and exits 0", () => {
  const dir = work();
  try {
    const { install, piRoot } = fakeInstall(dir);
    const manifest = record(piRoot, join(dir, "pi-surface.json"));
    const result = run(join(scripts, "check-pi-drift.mjs"), ["--install", install, "--manifest", manifest]);
    assert.equal(result.status, 0, result.output);
    assert.equal(result.output.trim(), "pi surface: clean (9.9.9)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a moved surface prints the count, the difference and the record command, exit 1", () => {
  const dir = work();
  try {
    const recorded = fakeInstall(join(dir, "recorded"));
    const manifest = record(recorded.piRoot, join(dir, "pi-surface.json"));

    const moved = fakeInstall(join(dir, "host"), {
      version: "9.9.10",
      memberLines: (surface, symbol) =>
        surface === "session" && symbol === "SessionEntry" ? ["member: number"] : ["member: string"],
    });
    const result = run(join(scripts, "check-pi-drift.mjs"), ["--install", moved.install, "--manifest", manifest]);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /^pi surface: 1 difference against the installed 9\.9\.10$/m);
    assert.match(
      result.output,
      /session\/SessionEntry: member "member" changed: recorded "member: string", now "member: number"/,
    );
    assert.equal(
      result.output.split("\n").filter((line) => /re-record with:/.test(line)).length,
      1,
      "the record command is printed once, by this script",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an install it cannot read is exit 2, not drift and not clean", () => {
  const dir = work();
  try {
    const result = run(join(scripts, "check-pi-drift.mjs"), ["--install", dir]);
    assert.equal(result.status, 2, result.output);
    assert.match(result.output, /^pi surface: cannot compare: no current-version in /m);

    writeFileSync(join(dir, "current-version"), "9.9.9\n");
    const noRelease = run(join(scripts, "check-pi-drift.mjs"), ["--install", dir]);
    assert.equal(noRelease.status, 2, noRelease.output);
    assert.match(noRelease.output, /no release at .*releases\/9\.9\.9\/node_modules/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the record resolves beside the script, not from the working directory", () => {
  const dir = work();
  try {
    // A copy of the pair and its record in a tree of their own: the gate has to
    // find `../pi-surface.json` relative to the script it is running.
    const tree = join(dir, "tree");
    mkdirSync(join(tree, "scripts"), { recursive: true });
    for (const name of ["check-pi-drift.mjs", "check-pi-surface.mjs", "pi-surface.mjs"]) {
      cpSync(join(scripts, name), join(tree, "scripts", name));
    }
    const { install, piRoot } = fakeInstall(join(dir, "install"));
    record(piRoot, join(tree, "pi-surface.json"));

    const elsewhere = join(dir, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    const result = run(join(tree, "scripts", "check-pi-drift.mjs"), ["--install", install], { cwd: elsewhere });
    assert.equal(result.status, 0, result.output);
    assert.equal(result.output.trim(), "pi surface: clean (9.9.9)");
    assert.equal(readFileSync(join(tree, "pi-surface.json"), "utf8").includes('"version": 1'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
