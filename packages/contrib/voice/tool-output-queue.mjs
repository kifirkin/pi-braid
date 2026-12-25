// A function_call_output the server never receives stalls the turn. When the
// socket is down, the output is queued instead of dropped, bounded so a long
// outage cannot grow it without limit, then flushed in order once the session
// is ready again. Logs carry the call_id and the reason, never the output text.
export const TOOL_OUTPUT_QUEUE_LIMIT = 20;

export function createToolOutputQueue({
  send,
  log = () => {},
  limit = TOOL_OUTPUT_QUEUE_LIMIT,
} = {}) {
  const pending = [];
  const eventFor = (callId, output) => ({
    type: "conversation.item.create",
    item: { type: "function_call_output", call_id: callId, output },
  });
  return {
    enqueue(callId, output, reason = "socket_not_open") {
      const event = eventFor(callId, output);
      if (send(event)) return true;
      while (pending.length >= limit) {
        const dropped = pending.shift();
        log("tool_output_skipped", {
          call_id: dropped.call_id,
          reason: "queue_full",
        });
      }
      pending.push({ call_id: callId, event });
      log("tool_output_queued", {
        call_id: callId,
        reason,
        pending: pending.length,
      });
      return false;
    },
    flush() {
      let sent = 0;
      while (pending.length > 0) {
        const entry = pending[0];
        if (!send(entry.event)) break;
        pending.shift();
        sent += 1;
        log("tool_output_flushed", {
          call_id: entry.call_id,
          remaining: pending.length,
        });
      }
      return sent;
    },
    size() {
      return pending.length;
    },
  };
}
