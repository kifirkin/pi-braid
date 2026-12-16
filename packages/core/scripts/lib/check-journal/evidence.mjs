/**
 * check-journal evidence: path extraction, the per-root walk and the verdict
 * classes for an evidence reference.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";

import { PATH_LIKE } from "./schema.mjs";

// ── Evidence: what the roots can and cannot adjudicate ────────────────────
//
// An evidence reference is a claim about the tree it was written in, and the
// root list above is this run's set of candidate trees. Resolving one is a walk
// from a root down its components. Where the walk stops is the whole
// distinction:
//
//   resolved    every component exists under the working root: nothing to report.
//   ELSEWHERE   it resolves under a root that is not the working root. The file
//               is real, but not where this run reads; the line names the root
//               that holds it, never the working one, and it does not fail the
//               run.
//   ABSENT      every component above the missing one exists under the working
//               root, so that tree is the base the entry was written against
//               and the file it names is gone. This class fails the run.
//   UNRESOLVED  no root resolves it and the working root stops at the first
//               component, or the reference is absolute outside every root, or
//               it climbs above them. No root is the base, so none can say the
//               file is missing; the run says only that it cannot read the
//               reference from here. It does not fail.
//
// A command, a sentence or a revision is not a path and is left alone:
// inventing a resolution rule for shapes the journal does not define would fail
// entries for being prose.

/** The path a reference names, or null when it is not a path at all. A suffix
 *  a reader may add (`path:12-40`) is not part of the path. */
export function pathOf(reference) {
  if (typeof reference !== "string") return null;
  const value = reference.trim();
  if (!value || /\s/.test(value)) return null;
  const withoutLines = value.replace(/:\d+(?:-\d+)?$/, "");
  return PATH_LIKE.test(withoutLines) ? withoutLines : null;
}

/** Whether an absolute path is inside a root. The root itself is not a file,
 *  so an empty relative answer is not inside. */
export function within(root, full) {
  const inside = relative(root, full);
  return inside !== "" && inside !== ".." && !inside.startsWith(`..${sep}`);
}

/** Where one relative path stands against one root. */
export function verdictAt(path, root) {
  const parts = path.split("/").filter((part) => part && part !== ".");
  if (parts.length === 0 || parts.includes("..")) {
    return { reason: "climbs above the root" };
  }
  let cursor = root;
  for (let index = 0; index < parts.length; index++) {
    cursor = resolve(cursor, parts[index]);
    if (existsSync(cursor)) continue;
    if (index === 0) return { reason: `no ${parts[0]} at the root` };
    return { absent: true };
  }
  return { resolved: true };
}

/** Where one path stands across the whole root list. The first root that
 *  resolves it wins; the working root decides ABSENT, because it is the one
 *  base the run was given rather than inferred; and a reference no root can
 *  read is UNRESOLVED. */
export function evidenceVerdict(path, roots, cwd) {
  const working = resolve(cwd);
  if (path.startsWith("/") || path.startsWith("~")) {
    const full = path.startsWith("~") ? join(homedir(), path.slice(1)) : path;
    if (existsSync(full)) {
      const holder = roots.find((root) => within(root, full));
      if (holder === undefined || holder === working) return { resolved: true };
      return { resolvedAt: holder };
    }
    // An absolute reference that lands inside a root is that tree's claim
    // after all, so a missing file there is absent rather than unreadable. One
    // that lands outside every root is not the roots' to judge, and staying
    // silent about the difference would let an entry escape ABSENT by writing
    // the root's own path in full.
    const holder = roots.find((root) => within(root, full));
    if (holder !== undefined) return { absent: true, root: holder };
    return {
      reason: path.startsWith("~")
        ? "home-relative and not on this machine"
        : "absolute and outside every root",
    };
  }
  let atWorking = null;
  for (const root of roots) {
    const verdict = verdictAt(path, root);
    if (verdict.resolved) return root === working ? { resolved: true } : { resolvedAt: root };
    if (root === working) atWorking = verdict;
  }
  if (atWorking?.absent) return { absent: true, root: working };
  return { reason: atWorking?.reason ?? "no root to read it from" };
}

/** Check every entry's evidence references against the root list. */
export function checkEvidence(entries, { roots, cwd, finding, warning }) {
  for (const { entry } of entries) {
    if (!Array.isArray(entry.evidence) || entry.unverified === true) continue;
    for (const reference of entry.evidence) {
      const path = pathOf(reference);
      if (path === null) continue;
      const verdict = evidenceVerdict(path, roots, cwd);
      if (verdict.resolved) continue;
      const raw = reference.trim();
      if (verdict.absent) {
        finding("ABSENT", `seq ${entry.seq} names ${raw}, missing under ${verdict.root} (no unverified flag)`);
      } else if (verdict.resolvedAt !== undefined) {
        warning("ELSEWHERE", `seq ${entry.seq} names ${raw}, resolved at ${verdict.resolvedAt}`);
      } else {
        warning(
          "UNRESOLVED",
          `seq ${entry.seq} names ${raw}, cannot resolve from ${cwd}: ${verdict.reason}`,
        );
      }
    }
  }
}
