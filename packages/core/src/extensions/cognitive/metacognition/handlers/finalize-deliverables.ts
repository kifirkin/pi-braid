// Records shipped deliverables to the project-scoped deliverables manifest.
// Imported by finalize.ts and re-exported from it.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as crypto from "node:crypto";
import * as path from "node:path";
import { execSync } from "node:child_process";
import { createLogger } from "../../../../lib/core/logger.js";
import { getDeliverablesFilePath } from "../../../../lib/config/braid-paths.js";
import { getVerifierState } from "../../../../lib/store/bidirectional-verifier.js";

const log = createLogger("finalize");

/**
 * Record shipped deliverables to a disk manifest so the verification judge
 * has ground truth that survives tool-log truncation / context compaction.
 *
 * The original manifest was written to a GLOBAL home-dir path
 * (~/.pi/agent/braid/deliverables/deliverables.jsonl) shared across every
 * project, and it listed EVERY git-dirty file in the repo, including
 * pre-existing strays the task never touched (e.g. an untouched scratch file). Fixed:
 *   - manifest is project-scoped under the braid home at
 *     <braidDir>/projects/<sanitized repo>/deliverables.jsonl (resolved via
 *     getDeliverablesFilePath), so no cross-project leakage and no
 *     <repo>/.braid artifacts in the working tree.
 *   - only files this session actually touched via edit/write (bidirectional-
 *     verifier editedFiles) that are dirty in git AND inside the project are
 *     recorded. Files the task didn't touch are never installed.
 * Fire-and-forget from finalize.
 */
export async function recordDeliverables(
  ctx: ExtensionContext,
  summary: string,
  completed: boolean,
): Promise<void> {
  try {
    const cwd = ctx.cwd ?? process.cwd();
    let repoRoot = cwd;
    let foundGit = false;
    while (repoRoot !== path.dirname(repoRoot)) {
      if (fs.existsSync(path.join(repoRoot, ".git"))) {
        foundGit = true;
        break;
      }
      repoRoot = path.dirname(repoRoot);
    }
    // Not inside a git project — nothing to scope, and never write a global manifest.
    if (!foundGit) return;

    const manifestPath = getDeliverablesFilePath(repoRoot);
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });

    let dirty: string[] = [];
    try {
      const tracked = execSync("git diff --name-only HEAD", {
        cwd: repoRoot,
        encoding: "utf-8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "pipe"],
      })
        .split("\n")
        .filter(Boolean);
      const untracked = execSync("git ls-files --others --exclude-standard", {
        cwd: repoRoot,
        encoding: "utf-8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "pipe"],
      })
        .split("\n")
        .filter(Boolean);
      dirty = [...new Set([...tracked, ...untracked])];
    } catch {
      // not a git repo — nothing to record
    }

    // Only record files this task actually touched (edit/write), scoped to the
    // project. Pre-existing dirty strays the task never touched are excluded.
    const dirtySet = new Set(dirty);
    const touched: string[] = [];
    try {
      const verifier = getVerifierState(ctx);
      for (const f of verifier.editedFiles) {
        const abs = path.resolve(cwd, f);
        const rel = path.relative(repoRoot, abs);
        if (rel.startsWith("..") || path.isAbsolute(rel)) continue; // outside project
        if (dirtySet.has(rel)) touched.push(rel);
      }
    } catch {
      // verifier state unavailable — record nothing rather than install strays
    }

    const entries = touched.slice(0, 200).map((f) => {
      const abs = path.join(repoRoot, f);
      let sha256: string | undefined;
      try {
        sha256 = crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
      } catch {
        // unreadable (e.g. binary) — omit hash
      }
      return { path: f, sha256 };
    });

    const record = {
      ts: new Date().toISOString(),
      session: repoRoot,
      summary: summary.slice(0, 200),
      completed,
      files: entries,
    };
    fs.appendFileSync(manifestPath, JSON.stringify(record) + "\n");
    log.info(`recorded ${entries.length} project-scoped deliverables to ${manifestPath}`);
  } catch (err) {
    log.debug(`deliverables manifest skipped: ${(err as Error).message}`);
  }
}
