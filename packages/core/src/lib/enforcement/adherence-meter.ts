/**
 * Adherence Meter — read-side per-rule counters over durable injection entries.
 *
 * The problem: the repo measures that a fix landed (tests) but not whether a
 * stated behavioral rule kept holding in live sessions. The durable raw
 * material already exists: every whisper/steer is appended to the session as a
 * `braid_injection` entry (`INJECTION_ENTRY_TYPE`), and the dedup machinery
 * already computes repeat suppression events in-process. This module counts
 * from that stream; it adds no emitter and no new subsystem.
 *
 * What it computes, per rule and per session:
 *   - deliveries   — the rule's whisper was delivered (display !== false)
 *   - repeats      — deliveries beyond the first (deliveries - 1)
 *   - suppressions — the dedup/cap machinery recorded a filtered delivery
 *                    (display === false; the flood-cap and reprime paths)
 *
 * Rule identity is DATA, never a hardcoded rule name: the key is the entry's
 * `source` (the emitting detector path) plus the normalized body, using the
 * existing `reprimeBodyKey` normalization — the same definition of "the same
 * body" the reprime suppression path uses, so repeats and suppressions agree.
 *
 * Owner-facing only: this module appends one JSONL report line per session
 * under `~/.pi/agent/braid/adherence/` and is read by nothing that renders
 * into the agent's prompt or context. There is no judge and no aggregate
 * score (deterministic counters only, by design).
 *
 * Split into parts under `./adherence-meter/`: `constants.ts` (thresholds,
 * bounds, report schema and paths), `reading.ts` (session entry reading,
 * active-branch walk and per-rule aggregation), `escalation.ts` (hold verdict,
 * escalation ladder, digest planning) and `report.ts` (owner report build and
 * write); `index.ts` is the public re-export surface. The export surface of
 * this path is unchanged.
 */
export * from "./adherence-meter/index.js";
