/**
 * Planner loop: serialized per conversation, codemode-only tool surface,
 * non-blocking task spawning, streaming deltas, and proactive completion
 * notifications queued on the same mutex so turns never interleave.
 */
import { codemodeToolDefinition, runCodemode } from "./codemode.mjs";
import { buildContext } from "./context.mjs";

export class Planner {
  constructor({
    store,
    client,
    tools = {},
    events,
    historyBudgetChars = 24_000,
    maxTurns = 6,
    codemodeTimeoutMs = 10_000,
  }) {
    this.store = store;
    this.client = client;
    this.tools = tools;
    this.events = events;
    this.historyBudgetChars = historyBudgetChars;
    this.maxTurns = maxTurns;
    this.codemodeTimeoutMs = codemodeTimeoutMs;
    this.queue = Promise.resolve();
    this.active = false;
    this.activeTurnId = null;
    this.abortController = null;
    this.stopped = false;

    const sandboxTools = {};
    for (const [name, fn] of Object.entries(tools)) {
      if (!name.startsWith("_") && typeof fn === "function")
        sandboxTools[name] = fn;
    }
    this.sandboxTools = sandboxTools;
  }

  submitUser({ text, turnId }) {
    if (this.stopped) throw new Error("planner is stopped");
    const content = String(text ?? "").trim();
    if (!content) throw new Error("message text is required");
    const id = turnId || `turn_${Date.now()}`;
    this.tools._capturePreferences?.(content);
    this.store.addMessage("user", content, id);
    this.#enqueue(id, async () => {
      const context = buildContext({
        store: this.store,
        model: this.client.modelInfo || {
          id: "planner",
          provider: "planner",
          api: "planner",
        },
        historyBudgetChars: this.historyBudgetChars,
      });
      const reply = await this.#runLoop({
        turnId: id,
        systemPrompt: context.systemPrompt,
        messages: context.messages,
      });
      this.store.addMessage("assistant", reply, id);
      this.events.emit("planner_message", {
        turnId: id,
        text: reply,
        kind: "reply",
      });
    });
    return { turnId: id };
  }

  notifyTaskCompleted(task) {
    if (this.stopped) return;
    const summary = task.result_text ? clip(task.result_text, 800) : "";
    const error = task.error_text ? clip(task.error_text, 400) : "";
    let eventText = `Task ${task.task_id} ${task.status}.`;
    if (summary) eventText += ` Result: ${summary}`;
    if (error) eventText += ` Error: ${error}`;
    const turnId = `notify_${task.task_id}`;
    this.store.addMessage("event", eventText, turnId);
    this.#enqueue(turnId, async () => {
      const context = buildContext({
        store: this.store,
        model: this.client.modelInfo || {
          id: "planner",
          provider: "planner",
          api: "planner",
        },
        historyBudgetChars: this.historyBudgetChars,
      });
      const systemPrompt = `${context.systemPrompt}\n\n## Pending Event\nA background task update arrived. Reply with a short proactive notification to the user that names the task id and its key outcome. Do not start new work unless the event clearly failed and needs attention.`;
      let reply = await this.#runLoop({
        turnId,
        systemPrompt,
        messages: context.messages,
      });
      reply = this.#ensureOutcome(reply, task, eventText);
      this.store.addMessage("assistant", reply, turnId);
      this.events.emit("planner_message", {
        turnId,
        text: reply,
        kind: "task_notification",
        taskId: task.task_id,
        taskStatus: task.status,
      });
    });
  }

  #ensureOutcome(reply, task, fallback) {
    const text = String(reply ?? "").trim();
    if (!text || text.startsWith("Planner error:")) return fallback;
    if (task.status === "completed" && task.result_text) {
      const needle = clip(task.result_text, 80).trim();
      if (needle && !text.includes(needle))
        return `${text} (result: ${needle})`;
    }
    return text;
  }

  #enqueue(turnId, taskFn) {
    this.queue = this.queue
      .then(async () => {
        if (this.stopped) return;
        this.active = true;
        this.activeTurnId = turnId;
        try {
          await taskFn();
        } catch (error) {
          const message = `Planner error: ${error?.message ?? error}`;
          this.store.addMessage("assistant", message, turnId);
          this.events.emit("planner_message", {
            turnId,
            text: message,
            kind: "error",
          });
        } finally {
          this.active = false;
          this.activeTurnId = null;
        }
      })
      .catch(() => {
        // The queue must stay usable even after an unexpected wrapper failure.
      });
  }

  async #runLoop({ turnId, systemPrompt, messages }) {
    const working = [...messages];
    let lastText = "";
    for (let step = 0; step < this.maxTurns; step++) {
      if (this.stopped) return "Stopped.";
      this.abortController = new AbortController();
      let response;
      try {
        response = await this.client.stream({
          systemPrompt,
          messages: working,
          tools: [codemodeToolDefinition()],
          signal: this.abortController.signal,
          onDelta: (delta) =>
            this.events.emit("planner_delta", { turnId, delta }),
        });
      } catch (error) {
        return `Planner error: ${error?.message ?? error}`;
      }
      if (
        !response ||
        response.stopReason === "error" ||
        response.errorMessage
      ) {
        const reason = response?.errorMessage || "model returned an error";
        return lastText
          ? `${lastText}\n(Planner error: ${reason})`
          : `Planner error: ${reason}`;
      }
      const content = Array.isArray(response.content) ? response.content : [];
      const text = content
        .filter((block) => block?.type === "text")
        .map((block) => block.text)
        .join("");
      if (text.trim()) lastText = text.trim();
      const calls = content.filter((block) => block?.type === "toolCall");
      if (calls.length === 0) return lastText || "(no reply)";

      working.push({
        role: "assistant",
        content,
        api: response.api || this.client.modelInfo?.api || "planner",
        provider:
          response.provider || this.client.modelInfo?.provider || "planner",
        model: response.model || this.client.modelInfo?.id || "planner",
        usage: response.usage || {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        },
        stopReason: response.stopReason || "toolUse",
        timestamp: Date.now(),
      });

      for (const call of calls) {
        const resultText = await this.#executeToolCall(call);
        working.push({
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: "text", text: resultText }],
          timestamp: Date.now(),
        });
      }
    }
    return lastText || "Planner reached the tool turn limit.";
  }

  async #executeToolCall(call) {
    if (call.name !== "codemode") {
      return JSON.stringify({
        ok: false,
        error: `unknown tool ${call.name}; only codemode is available`,
      });
    }
    const args =
      call.arguments && typeof call.arguments === "object"
        ? call.arguments
        : {};
    let code = typeof args.code === "string" ? args.code : "";
    if (!code) {
      try {
        const parsed = JSON.parse(String(call.arguments ?? "{}"));
        if (parsed && typeof parsed.code === "string") code = parsed.code;
      } catch {
        // Leave code empty; runCodemode will return a structured error.
      }
    }
    const result = await runCodemode({
      code,
      tools: this.sandboxTools,
      timeoutMs: this.codemodeTimeoutMs,
    });
    if (!result.ok) {
      return JSON.stringify({
        ok: false,
        error: result.error,
        logs: result.logs || [],
      });
    }
    const output =
      result.output ||
      (result.logs?.length ? result.logs.map((l) => l.line).join("\n") : "");
    return JSON.stringify({ ok: true, output, logs: result.logs || [] });
  }

  abort() {
    try {
      this.abortController?.abort();
    } catch {
      // Abort of an already-settled request is a no-op.
    }
  }

  stop() {
    this.stopped = true;
    this.abort();
  }

  status() {
    return { active: this.active, activeTurnId: this.activeTurnId };
  }

  /** Resolves when all currently queued turns have finished (tests). */
  async idle() {
    await this.queue;
  }
}

function clip(text, max) {
  const value = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return value.length > max ? `${value.slice(0, max - 3)}...` : value;
}
