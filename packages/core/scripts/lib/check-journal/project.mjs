/**
 * check-journal project resolution: the git reads that locate the project a
 * run belongs to.
 */

import { execFileSync } from "node:child_process";
import { basename, dirname, resolve } from "node:path";

/** One git read in a directory, or null when the directory is not in a
 *  repository or the read fails. A checker that shells out to git has company
 *  here; what it must not do is treat a failed read as a fact about the tree. */
export function git(dir, argv) {
  try {
    const out = execFileSync("git", ["-C", dir, ...argv], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const trimmed = out.trim();
    return trimmed === "" ? null : trimmed;
  } catch {
    return null;
  }
}

/**
 * The project a run reads the journal of, when no --project names one.
 *
 * A journal is keyed by the directory a seat works in, and a linked worktree is
 * the same project as the checkout it was branched from: `git worktree` puts the
 * tree somewhere else and keeps one repository. Slugging the worktree's own path
 * would read a second, never-written journal and print a zero population, which
 * is how a gate passes without having read anything. The primary checkout's
 * `.git` sits one level below its working tree and a linked worktree's common
 * directory points back at it, so one rule covers both.
 *
 * A directory outside a repository keeps the directory it was given, and so does
 * a submodule, whose common directory is named after the module rather than
 * `.git`: the submodule's own path is the project there, not its parent's.
 */
export function projectDirectory(dir) {
  const toplevel = git(dir, ["rev-parse", "--show-toplevel"]);
  if (toplevel === null) return dir;
  const common = git(dir, ["rev-parse", "--git-common-dir"]);
  if (common === null) return toplevel;
  const commonDir = resolve(toplevel, common);
  if (basename(commonDir) !== ".git") return toplevel;
  return dirname(commonDir);
}
