// Append-only originals archive: every compaction that proceeds writes its
// raw pre-compression originals to an on-disk JSONL archive so dropped context
// stays recoverable.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { getSessionIdSafe, getLeafIdSafe } from "../../../../lib/state/extension-state.js";
import { getCmState, log, recordCompactionHealth } from "./shared.js";

// Append-only originals archive.
// A compaction that "succeeded" but destroyed context needs recovery, not
// just detection: the dropped originals stay buried in the append-only session
// file in a way the live branch can't navigate to. EVERY compaction that
// proceeded writes its raw originals (captured at session_before_compact,
// pre-compression) into an explicit on-disk archive (pi-condense's post-hoc
// recovery-archive pattern; no new dependency), so originals are never
// silently discarded from the live branch just because verification happened
// to pass.

/**
 * Write the append-only originals archive. Called from BOTH the
 * session_compact outcome stage's success path (reason "compact") and the
 * verify-failure path (reason = verify.reason). Always-on per (lossless
 * default): whenever
 * originals were captured (a compaction actually proceeded), the exact
 * pre-compression originals are appended as one JSON line to
 * <sessionDir>/archives/<sessionId>-<leafId>-<epoch>.jsonl (mkdir -p
 * archives) and the recovery path is logged. VerifyFailed +
 * pendingCompactionOriginals are ALWAYS cleared in finally here (the archive
 * write owns the flag lifecycle) so no stale flag or capture lingers on
 * success or failure.
 *
 * Each line also carries the compacted-vs-kept message counter
 * (compactedMessages = this cycle's raw summarization input, keptMessages =
 * messages still live from the firstKeptEntryId anchor), so post-hoc loss
 * questions are answerable from the durable per-compaction record. Counts are
 * omitted (undefined) when their source degraded — absent, never wrong.
 *
 * Session file access is READ-ONLY (rotation.ts statSync pattern): the session
 * file path is read from ctx.sessionManager (getSessionFile(), backed by the
 * private sessionFile field) and never written.
 */
export function writeOriginalsArchive(
  ctx: ExtensionContext,
  reason: string | undefined,
  originals: string | undefined,
  counts?: { compactedMessages?: number; keptMessages?: number },
): void {
  try {
    // Always-on / lossless default: the archive is written whenever originals
    // were captured (a compaction actually proceeded), on BOTH the healthy and
    // verify-failed path (the !originals no-op below covers abort /
    // fingerprint-skip). Future opt-out extension point: a config toggle keyed
    // on getCmState(ctx) would re-introduce a gate here (e.g.
    // archiveOriginals === false).
    if (!originals) return; // nothing captured — nothing to archive

    const sm = ctx.sessionManager as {
      sessionFile?: string;
      getSessionFile?(): string | undefined;
    };
    const sessionFilePath = sm.sessionFile ?? sm.getSessionFile?.();
    if (!sessionFilePath) {
      log.warn("[context-manager] No session file path — originals archive skipped");
      return;
    }

    const sessionDir = dirname(sessionFilePath);
    const archivesDir = join(sessionDir, "archives");
    mkdirSync(archivesDir, { recursive: true });
    const sessionId = getSessionIdSafe(ctx);
    const leafId = getLeafIdSafe(ctx);
    const epoch = Date.now();
    const archivePath = join(archivesDir, `${sessionId}-${leafId}-${epoch}.jsonl`);
    const line = JSON.stringify({
      sessionId,
      leafId,
      reason,
      timestamp: new Date().toISOString(),
      compactedMessages: counts?.compactedMessages,
      keptMessages: counts?.keptMessages,
      originals,
    });
    appendFileSync(archivePath, `${line}\n`);
    // A: count coverage on a successful append only — an
    // archive write that threw must not inflate the coverage counter.
    recordCompactionHealth("totalArchivesWritten");
    log.info(
      `[context-manager] Originals archived to ${archivePath} (verify: ${reason}) — ` +
        `recover via context_navigate/read`,
    );
  } catch (e) {
    log.error("[context-manager] Originals archive write failed:", e);
  } finally {
    // Owns the flag lifecycle: verifyFailed must never linger after the
    // write attempt (success or failure), and the capture is consumed.
    try {
      const cmState = getCmState(ctx);
      cmState.verifyFailed = false;
      cmState.pendingCompactionOriginals = undefined;
    } catch {
      /* state unavailable */
    }
  }
}
