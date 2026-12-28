/**
 * Test: Windows shell compatibility for process lookups and branch deletion.
 *
 * Issue #1 (Windows 10, Node 22): `execSync` runs through cmd.exe, which has
 * no `/dev/null` and no `|| true`. Two lookups printed runtime noise to the
 * terminal, one branch deletion silently failed, and splitting PATH with `:`
 * broke Windows drive letters. The contract pinned here:
 * - the global npm root lookup passes stderr-ignoring exec options and a
 *   plain command string with no shell redirection;
 * - the pi binary fallback uses `where pi` on Windows and `which pi` on
 *   POSIX, with stderr ignored;
 * - PATH splitting uses the platform delimiter, candidate names include the
 *   Windows launchers, and project-local node_modules/.bin paths are skipped
 *   on both path separators;
 * - `deleteWorkerBranch` removes a real branch through a shell-free argv
 *   call and stays non-throwing for a missing branch;
 * - the three source modules carry no `2>/dev/null` or `|| true` shell
 *   syntax, and `instance-discovery.ts` never splits PATH on `:`.
 *
 * Run: node test/runtime/core/test-windows-shell-compat.mjs (after build).
 */

import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as os from "node:os";
import { after, test } from "node:test";

// Hermetic settings scope: HOME is redirected before the dist imports so the
// real ~/.pi/agent is untouched.
const FAKE_HOME = mkdtempSync(join(os.tmpdir(), "windows-shell-compat-home-"));
process.env.HOME = FAKE_HOME;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TOP_LEVEL_DIST = join(
  ROOT,
  "dist",
  "extensions",
  "core",
  "prompt-builder",
  "top-level-extensions.js",
);
const INSTANCE_DISCOVERY_DIST = join(
  ROOT,
  "dist",
  "extensions",
  "core",
  "prompt-builder",
  "instance-discovery.js",
);
const BRANCH_DIST = join(ROOT, "dist", "lib", "orchestrator", "branch.js");

const { GLOBAL_NPM_ROOT_COMMAND, globalNpmRootExecOptions } = await import(
  pathToFileURL(TOP_LEVEL_DIST).href
);
const { piLookupExecSpec, splitPathEntries, piBinaryCandidateNames, isProjectLocalBinPath } =
  await import(pathToFileURL(INSTANCE_DISCOVERY_DIST).href);
const { deleteWorkerBranch } = await import(pathToFileURL(BRANCH_DIST).href);

after(() => {
  rmSync(FAKE_HOME, { recursive: true, force: true });
});

test("global npm root lookup command has no POSIX shell syntax", () => {
  assert.equal(GLOBAL_NPM_ROOT_COMMAND, "npm root -g");
  assert.ok(!GLOBAL_NPM_ROOT_COMMAND.includes("2>/dev/null"));
  assert.ok(!GLOBAL_NPM_ROOT_COMMAND.includes("/dev/null"));
  assert.ok(!GLOBAL_NPM_ROOT_COMMAND.includes("|| true"));
});

test("global npm root lookup options ignore stderr and pipe stdout", () => {
  const options = globalNpmRootExecOptions();
  assert.deepEqual(options.stdio, ["ignore", "pipe", "ignore"]);
  assert.notEqual(options.stdio[0], "inherit");
  assert.notEqual(options.stdio[2], "inherit");
  assert.equal(options.encoding, "utf8");
  assert.equal(options.timeout, 5000);
  assert.equal(options.windowsHide, true);
});

test("pi lookup spec uses where on win32 and which on POSIX, never shell redirection", () => {
  const win = piLookupExecSpec("win32");
  assert.equal(win.command, "where pi");
  assert.deepEqual(win.options.stdio, ["ignore", "pipe", "ignore"]);
  assert.equal(win.options.encoding, "utf8");
  assert.equal(win.options.timeout, 5000);
  assert.equal(win.options.windowsHide, true);
  assert.ok(!win.command.includes("2>/dev/null"));
  assert.ok(!win.command.includes("/dev/null"));
  assert.ok(!win.command.includes("|| true"));

  for (const platform of ["darwin", "linux"]) {
    const posix = piLookupExecSpec(platform);
    assert.equal(posix.command, "which pi");
    assert.deepEqual(posix.options.stdio, ["ignore", "pipe", "ignore"]);
    assert.equal(posix.options.encoding, "utf8");
    assert.equal(posix.options.timeout, 5000);
    assert.ok(!posix.command.includes("|| true"));
  }
});

test("splitPathEntries keeps Windows drive colons intact and splits POSIX PATH", () => {
  assert.deepEqual(splitPathEntries("C:\\npm;D:\\tools\\bin", ";"), [
    "C:\\npm",
    "D:\\tools\\bin",
  ]);
  assert.deepEqual(splitPathEntries("/usr/local/bin:/opt/bin", ":"), [
    "/usr/local/bin",
    "/opt/bin",
  ]);
  assert.deepEqual(splitPathEntries("", ":"), []);
  assert.deepEqual(splitPathEntries(undefined, ";"), []);
});

test("pi binary candidate names include Windows launchers", () => {
  const win = piBinaryCandidateNames("win32");
  assert.ok(win.includes("pi.cmd"));
  assert.ok(win.includes("pi.exe"));
  assert.deepEqual(piBinaryCandidateNames("darwin"), ["pi"]);
});

test("isProjectLocalBinPath skips node_modules/.bin on both separators only", () => {
  assert.equal(isProjectLocalBinPath("C:\\repo\\node_modules\\.bin\\pi.cmd"), true);
  assert.equal(isProjectLocalBinPath("/repo/node_modules/.bin/pi"), true);
  assert.equal(isProjectLocalBinPath("C:\\Users\\me\\AppData\\Roaming\\npm\\pi.cmd"), false);
  assert.equal(isProjectLocalBinPath("/usr/local/bin/pi"), false);
});

function gitIn(repo, ...args) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
}

function listBranches(repo) {
  return gitIn(repo, "branch", "--format=%(refname:short)")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

test("deleteWorkerBranch deletes a real branch and stays silent on a missing one", () => {
  const repo = mkdtempSync(join(os.tmpdir(), "windows-shell-compat-repo-"));
  try {
    gitIn(repo, "init", "-q");
    gitIn(
      repo,
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-q",
      "-m",
      "init",
    );
    gitIn(repo, "branch", "worker/test-delete-me");
    assert.ok(listBranches(repo).includes("worker/test-delete-me"));

    deleteWorkerBranch("worker/test-delete-me", repo);
    assert.ok(
      !listBranches(repo).includes("worker/test-delete-me"),
      "branch must actually be deleted, not silently skipped",
    );

    const before = listBranches(repo);
    deleteWorkerBranch("worker/does-not-exist", repo);
    assert.deepEqual(listBranches(repo), before);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("source modules carry no POSIX-only shell syntax", () => {
  const sources = {
    "top-level-extensions.ts": readFileSync(
      join(ROOT, "src", "extensions", "core", "prompt-builder", "top-level-extensions.ts"),
      "utf8",
    ),
    "instance-discovery.ts": readFileSync(
      join(ROOT, "src", "extensions", "core", "prompt-builder", "instance-discovery.ts"),
      "utf8",
    ),
    "branch.ts": readFileSync(join(ROOT, "src", "lib", "orchestrator", "branch.ts"), "utf8"),
  };

  for (const [name, source] of Object.entries(sources)) {
    assert.ok(!source.includes("2>/dev/null"), `${name} must not redirect to /dev/null`);
    assert.ok(!source.includes("|| true"), `${name} must not use the POSIX || true guard`);
  }

  const discovery = sources["instance-discovery.ts"];
  assert.ok(discovery.includes("delimiter"), "instance-discovery must use path delimiter");
  assert.ok(
    !discovery.includes('.split(":")'),
    "instance-discovery must not split PATH on a hardcoded colon",
  );
  assert.ok(
    !/process\.env\.PATH[^\n]*\.split\(["']:/.test(discovery),
    "process.env.PATH must not be split on a hardcoded colon",
  );

  const branch = sources["branch.ts"];
  const start = branch.indexOf("export function deleteWorkerBranch");
  assert.ok(start !== -1, "deleteWorkerBranch must exist in branch.ts");
  const rest = branch.slice(start + "export function deleteWorkerBranch".length);
  const nextExport = rest.search(/\nexport /);
  const body = nextExport === -1 ? rest : rest.slice(0, nextExport);
  assert.ok(
    body.includes('execFileSync("git", ["branch", "-D", branch]'),
    "deleteWorkerBranch must call execFileSync with an argv array",
  );
  assert.ok(!body.includes("execSync("), "deleteWorkerBranch must not call a shell execSync");
  assert.ok(
    !body.includes("git branch -D ${"),
    "deleteWorkerBranch must not interpolate the branch into a shell string",
  );
});
