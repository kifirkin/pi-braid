#!/usr/bin/env node
/**
 * install-git-hooks.mjs - point this checkout or worktree at .githooks.
 *
 * Sets core.hooksPath to .githooks through git config, so the setting works
 * both in the main checkout and in a linked worktree where .git is a file and
 * config is shared. The hook path stays relative so every worktree runs its
 * own tracked .githooks/pre-push.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

const cwd = process.cwd();

function git(args) {
  return spawnSync("git", args, { cwd, encoding: "utf8" });
}

const top = git(["rev-parse", "--show-toplevel"]);
if (top.status !== 0 || top.stdout.trim() === "") {
  console.error("install-git-hooks: not inside a git checkout or worktree");
  process.exit(1);
}
const root = resolve(top.stdout.trim());

const config = git(["config", "core.hooksPath", ".githooks"]);
if (config.status !== 0) {
  console.error(
    `install-git-hooks: git config failed: ${(config.stderr ?? "").trim()}`,
  );
  process.exit(1);
}

const hook = join(root, ".githooks", "pre-push");
if (existsSync(hook)) chmodSync(hook, 0o755);

console.log(`install-git-hooks: core.hooksPath set to .githooks for ${root}`);
console.log(
  `install-git-hooks: pre-push hook: ${existsSync(hook) ? "ready" : "missing"}`,
);
