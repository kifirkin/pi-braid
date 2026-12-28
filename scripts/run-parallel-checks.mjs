#!/usr/bin/env node
/**
 * run-parallel-checks.mjs - run lint, format:check or typecheck in parallel.
 *
 * Each of the three root gates used to be one process over the whole tree:
 * ESLint linted every package with one type-aware worker, Prettier scanned the
 * repository in one pass, and `typecheck` ran the four workspace `tsc` passes
 * one after another. They read the same tree and share nothing, so each is
 * partitioned into the same groups the single command covered and run
 * concurrently, with the combined output printed only when a group fails.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");
const bin = (name) => join(root, "node_modules", ".bin", name);

function run(name, argv, cwd = root) {
  return new Promise((settle) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", (error) =>
      settle({
        name,
        status: 1,
        out: out.join(""),
        err: `${err.join("")}${error.message}\n`,
      }),
    );
    child.on("close", (status) =>
      settle({
        name,
        status: status ?? 1,
        out: out.join(""),
        err: err.join(""),
      }),
    );
  });
}

const eslintArgs = ["--max-warnings", "0", "--no-error-on-unmatched-pattern"];

function lintGroups() {
  return [
    ["core-ts", [bin("eslint"), ...eslintArgs, "packages/core/src/**/*.ts"]],
    [
      "packages-ts",
      [
        bin("eslint"),
        ...eslintArgs,
        "packages/providers/**/*.ts",
        "packages/contrib/**/*.ts",
        "packages/telegram/src/**/*.ts",
      ],
    ],
    [
      "core-mjs",
      [
        bin("eslint"),
        ...eslintArgs,
        "packages/core/test/**/*.mjs",
        "packages/core/scripts/**/*.mjs",
      ],
    ],
    [
      "contrib-mjs",
      [
        bin("eslint"),
        ...eslintArgs,
        "packages/contrib/test/**/*.mjs",
        "packages/contrib/scripts/**/*.mjs",
      ],
    ],
    [
      "other-mjs",
      [
        bin("eslint"),
        ...eslintArgs,
        "packages/providers/test/**/*.mjs",
        "packages/providers/scripts/**/*.mjs",
        "packages/telegram/test/**/*.mjs",
        "packages/telegram/scripts/**/*.mjs",
        "packages/skills/test/**/*.mjs",
        "packages/skills/scripts/**/*.mjs",
      ],
    ],
    ["root-mjs", [bin("eslint"), ...eslintArgs, "scripts/**/*.mjs"]],
  ];
}

const TEXT_EXTENSIONS =
  /\.(?:json|jsonc|md|mdx|js|mjs|cjs|jsx|ts|mts|tsx|yml|yaml|css|scss|html|graphql)$/;

function formatGroups() {
  const prettier = [bin("prettier"), "--check"];
  const packages = [];
  const rootEntries = [];
  for (const entry of readdirSync(root)) {
    if (entry === "node_modules" || entry === ".git") continue;
    const full = join(root, entry);
    if (entry === "packages" && statSync(full).isDirectory()) {
      for (const pkg of readdirSync(full)) {
        const pkgDir = join(full, pkg);
        if (statSync(pkgDir).isDirectory())
          packages.push([`packages/${pkg}`, [...prettier, `packages/${pkg}`]]);
      }
      continue;
    }
    if (statSync(full).isDirectory()) rootEntries.push(entry);
    else if (TEXT_EXTENSIONS.test(entry)) rootEntries.push(entry);
  }
  if (rootEntries.length > 0)
    packages.push(["root", [...prettier, ...rootEntries]]);
  return packages;
}

function typecheckGroups() {
  const workspaces = [
    ["core", "packages/core"],
    ["providers", "packages/providers"],
    ["contrib", "packages/contrib"],
    ["telegram", "packages/telegram"],
  ];
  return workspaces.map(([name, dir]) => [
    name,
    ["npm", "run", "typecheck"],
    join(root, dir),
  ]);
}

function buildGroups() {
  return [
    ["core", ["npm", "run", "build"], join(root, "packages/core")],
    ["telegram", ["npm", "run", "build"], join(root, "packages/telegram")],
  ];
}

const mode = process.argv[2];
const groups =
  mode === "lint"
    ? lintGroups()
    : mode === "format"
      ? formatGroups()
      : mode === "typecheck"
        ? typecheckGroups()
        : mode === "build"
          ? buildGroups()
          : null;
if (groups === null) {
  console.error("usage: run-parallel-checks.mjs lint|format|typecheck|build");
  process.exit(2);
}
for (const [, argv, cwd] of groups) {
  if (!existsSync(argv[0]) && !argv[0].includes("/") && argv[0] !== "npm") {
    console.error(`run-parallel-checks: missing executable ${argv[0]}`);
    process.exit(1);
  }
  if (cwd && !existsSync(cwd)) {
    console.error(`run-parallel-checks: missing directory ${cwd}`);
    process.exit(1);
  }
}

const results = await Promise.all(
  groups.map(([name, argv, cwd]) => run(name, argv, cwd)),
);
const failures = results.filter((result) => result.status !== 0);
if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`\n=== ${failure.name} ===`);
    process.stderr.write(failure.out);
    process.stderr.write(failure.err);
  }
  process.exit(1);
}
if (mode === "format") {
  console.log("All matched files use Prettier code style!");
}
