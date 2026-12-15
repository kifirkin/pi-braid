/**
 * Timer tool - the `timer` tool definition (set/list/cancel) the extension
 * registers. The session-state object it reads is owned by the extension
 * factory and mutated in place so the tool resolves the session id lazily.
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { formatLocalTime } from "../../../lib/utils/local-time.js";
import { timerManager } from "./timer-manager.js";
import { wakeRetryQueue } from "./wake-retry.js";
import { getSessionId, scheduleTimer, cancelTimer } from "./timer-api.js";

/** A blank string is "not provided": a client that emits every schema key sends "" for the unused ones. */
function optionalString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v : undefined;
}

export function createTimerTool(sessionState: {
  id: string;
  resolved: boolean;
}): ToolDefinition<any, any, any> {
  return {
    name: "timer",
    label: "Timer",
    promptSnippet: "Set, list, or cancel non-blocking session-scoped timers",
    description:
      "Manage non-blocking timers for the current session. " +
      "Use action=set with delay_seconds/reason (and optional tag, interval_seconds, count, wake) to schedule. " +
      "Use action=list to see active timers. " +
      "Use action=cancel with timer_id to cancel. " +
      "Provide interval_seconds to make a timer re-fire on that cadence until cancelled; " +
      "add count=N to bound it to exactly N total fires (then it stops itself). " +
      "Timers WAKE the agent on each fire by default (recurring included); pass wake:false for a silent advisory reminder. " +
      "Timers are scoped to the current session; another session's timer_cancel will not affect this one.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("set"), Type.Literal("list"), Type.Literal("cancel")], {
        description: "Action: set | list | cancel",
      }),
      delay_seconds: Type.Optional(
        Type.Number({ minimum: 1, maximum: 86400, description: "Delay in seconds (set)" }),
      ),
      reason: Type.Optional(Type.String({ minLength: 1, description: "Reason text (set)" })),
      tag: Type.Optional(Type.String({ description: "Optional tag for grouping (set)" })),
      interval_seconds: Type.Optional(
        Type.Number({
          minimum: 1,
          maximum: 86400,
          description:
            "Repeat interval in seconds (set). Recurring timer re-fires every interval until cancelled.",
        }),
      ),
      count: Type.Optional(
        Type.Number({
          minimum: 1,
          maximum: 100000,
          description:
            "Total fires for a recurring timer (set). Bounds the recurrence: after count fires the timer removes itself (e.g. repeat every 60s x5 then stop). Omit for unbounded recurrence until cancelled.",
        }),
      ),
      wake: Type.Optional(
        Type.Boolean({
          description:
            "Wake the agent on each fire (set). Defaults to true for ALL timers (recurring included); pass false for a silent (advisory) reminder.",
        }),
      ),
      // cancel-only
      timer_id: Type.Optional(Type.String({ description: "Timer ID to cancel (cancel)" })),
    }),
    execute: async (
      _id: string,
      params: any,
      _signal: any,
      _onUpdate: any,
      ctx: any,
    ): Promise<any> => {
      if (!sessionState.resolved) {
        sessionState.id = getSessionId(ctx);
        sessionState.resolved = true;
      }
      switch (params?.action) {
        case "set": {
          const { delay_seconds, reason, interval_seconds, count, wake } = params;
          // A blank tag is no tag: stored as "" it reads as [] in the list
          // rendering instead of (untagged), and cancelTimersByTag("") would
          // match every blank-tagged timer in the session.
          const tag = optionalString(params.tag);
          if (tag && !/^[a-zA-Z0-9_-]+$/.test(tag)) {
            throw new Error(`Invalid tag "${tag}" - use alphanumeric + dash/underscore`);
          }
          const delayMs = (delay_seconds ?? 60) * 1000;
          const intervalMs = (interval_seconds ?? 0) * 1000;
          const isRecurring = intervalMs > 0;
          if (count !== undefined && !isRecurring) {
            throw new Error(
              "count requires interval_seconds (a recurring timer). One-shot timers fire once by definition.",
            );
          }
          // Every timer wakes by default at the tool surface —
          // recurring included; without a default wake, recurring fires
          // arrive only as whispers attached to the next user turn (stacked
          // overnight, delivered many hours late). Silence is strictly
          // opt-in via wake:false.
          const effectiveWake = wake ?? true;
          const id = scheduleTimer(
            sessionState.id,
            delayMs,
            reason ?? "Timer",
            tag,
            effectiveWake,
            isRecurring ? intervalMs : undefined,
            isRecurring ? count : undefined,
          );
          const firesAt = Date.now() + delayMs;
          // The confirmation carries the owner-TZ wall-clock (the ONE
          // formatter), not the raw server-TZ toLocaleTimeString.
          const when = isRecurring
            ? `Repeats every ${interval_seconds}s${count !== undefined ? `, ${count} times total` : " until cancelled"}${effectiveWake ? " (waking)" : " (silent)"}; next fires at ${formatLocalTime(new Date(firesAt), true)}`
            : `Will fire at ${formatLocalTime(new Date(firesAt), true)}`;
          return {
            content: [
              {
                type: "text" as const,
                text: `Timer set for ${delay_seconds}s (ID: ${id}, session=${sessionState.id}). ${when}. Continue working - reminder will arrive automatically. Use timer action=cancel with this ID to cancel.`,
              },
            ],
            details: {
              timer_id: id,
              fires_at: new Date(firesAt).toISOString(),
              fires_in_seconds: delay_seconds,
              interval_seconds: isRecurring ? interval_seconds : undefined,
              count: isRecurring ? count : undefined,
              fires: isRecurring ? 0 : undefined,
              recurring: isRecurring,
              wake: effectiveWake,
              active_timers: timerManager.getActiveCount(sessionState.id),
              session_id: sessionState.id,
            },
          };
        }
        case "list": {
          const timers = timerManager.listTimers(sessionState.id);
          const now = Date.now();
          if (timers.length === 0) {
            return {
              content: [{ type: "text" as const, text: "No active timers." }],
              details: { active_timers: 0, timers: [], session_id: sessionState.id },
            };
          }
          const formatted = timers.map((t) => ({
            timer_id: t.id,
            tag: t.tag ?? "(untagged)",
            reason: t.reason,
            interval_seconds: t.intervalMs ? Math.round(t.intervalMs / 1000) : undefined,
            count: t.count,
            fires: t.fires ?? 0,
            fires_in_seconds: Math.max(0, Math.ceil((t.firesAt - now) / 1000)),
            fires_at: formatLocalTime(new Date(t.firesAt)),
          }));
          return {
            content: [
              {
                type: "text" as const,
                text: `${timers.length} active timer(s). ${formatted.map((t) => `ID:${t.timer_id} [${t.tag}]${t.interval_seconds ? ` every ${t.interval_seconds}s (repeat ${t.fires}/${t.count ?? "∞"}), next in` : " fires in"} ${t.fires_in_seconds}s: ${t.reason}`).join("; ")}`,
              },
            ],
            details: {
              active_timers: timers.length,
              timers: formatted,
              session_id: sessionState.id,
            },
          };
        }
        case "cancel": {
          // Was there a fire to retire (outstanding wake, armed ladder, or
          // parked recovered fire)? Checked BEFORE the cancel: a fired
          // one-shot is already gone from the manager map, but its wake
          // ladder may still be armed — that cancel must succeed (the
          // retirement is its whole effect), not throw "not found".
          const hadFireState = wakeRetryQueue.hasWakeFireState(params.timer_id);
          const cancelled = cancelTimer(sessionState.id, params.timer_id);
          if (!cancelled && !hadFireState) {
            throw new Error(
              `Timer "${params.timer_id}" not found in session ${sessionState.id} or already fired.`,
            );
          }
          const note = cancelled
            ? `Timer "${params.timer_id}" cancelled.`
            : `Timer "${params.timer_id}" already fired; its outstanding wake ladder was retired.`;
          return {
            content: [{ type: "text" as const, text: note }],
            details: {
              cancelled: true,
              retired_fire: hadFireState,
              timer_id: params.timer_id,
              active_timers: timerManager.getActiveCount(sessionState.id),
              session_id: sessionState.id,
            },
          };
        }
        default:
          throw new Error(`Unknown timer action: ${params?.action}. Use: set, list, cancel.`);
      }
    },
  };
}
