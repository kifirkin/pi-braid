// Turn trace writer: one JSON span per line under $VOICE_DIR/traces/<day>.jsonl.
// Text and audio never enter a span; those stay in transcript.jsonl. Writing is
// synchronous and total: a trace failure must not reach the voice path.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export function traceDay(at = Date.now()) {
  return new Date(at).toISOString().slice(0, 10);
}

/**
 * @param {{ dir: string, enabled?: boolean, now?: () => number,
 *           appendFileSync?: typeof appendFileSync, mkdirSync?: typeof mkdirSync }} options
 */
export function createTraceRecorder({
  dir,
  enabled = true,
  now = () => Date.now(),
  appendFileSync: append = appendFileSync,
  mkdirSync: mkdir = mkdirSync,
} = {}) {
  let traceSeq = 0;
  let spanSeq = 0;

  function newTraceId(at = now()) {
    traceSeq += 1;
    return `turn_${Number(at).toString(36)}_${traceSeq}`;
  }

  function newSpanId() {
    spanSeq += 1;
    return `span_${spanSeq}`;
  }

  function write({
    traceId,
    spanId = null,
    parent = null,
    name,
    t0,
    t1,
    attrs = {},
  } = {}) {
    if (!enabled || !traceId || !name) return null;
    const start = Number.isFinite(t0) ? t0 : now();
    const end = Number.isFinite(t1) ? t1 : start;
    const row = {
      trace_id: traceId,
      span_id: spanId ?? newSpanId(),
      parent: parent ?? null,
      name,
      t0: start,
      t1: end,
      attrs: attrs && typeof attrs === "object" ? attrs : {},
    };
    try {
      mkdir(dir, { recursive: true });
      append(join(dir, `${traceDay(start)}.jsonl`), JSON.stringify(row) + "\n");
      return row;
    } catch {
      return null;
    }
  }

  return { dir, enabled, newTraceId, newSpanId, write };
}
