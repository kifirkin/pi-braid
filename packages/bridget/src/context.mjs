/**
 * Context assembly: pinned system sections rendered on every model call plus
 * a bounded slice of recent conversation. Older turns are folded into a
 * rolling extractive summary stored in the pinned table, so goals, user facts
 * and task state never fall out of context.
 */
const RESERVED_PINNED = new Set(["conversation_summary"]);

export function renderPinnedSections(store) {
  const sections = [];
  const pinned = store
    .allPinned()
    .filter((row) => !RESERVED_PINNED.has(row.key));
  const goals = pinned.filter((row) =>
    /goal|constraint|objective/i.test(row.key),
  );
  const facts = pinned.filter(
    (row) => !/goal|constraint|objective/i.test(row.key),
  );
  const goalLines = goals.map((row) => `- ${row.key}: ${row.value}`);
  sections.push(
    `## Active Goals\n${goalLines.length > 0 ? goalLines.join("\n") : "- (none recorded)"}`,
  );

  const preferences = store.listMemories({ kind: "preference", limit: 12 });
  const prefLines = [
    ...facts.map((row) => `- ${row.key}: ${row.value}`),
    ...preferences.map((row) => `- ${row.content}`),
  ];
  sections.push(
    `## User Preferences & Pinned Facts\n${prefLines.length > 0 ? prefLines.join("\n") : "- (none recorded)"}`,
  );

  const tasks = store.listTasks({ limit: 12 });
  const taskLines = tasks.map((task) => {
    const result = task.result_text ? ` -> ${clip(task.result_text, 160)}` : "";
    const error = task.error_text ? ` ! ${clip(task.error_text, 120)}` : "";
    return `- ${task.task_id} [${task.status}] ${clip(task.task_text, 120)}${result}${error}`;
  });
  sections.push(
    `## Task Ledger Summary\n${taskLines.length > 0 ? taskLines.join("\n") : "- (no tasks yet)"}`,
  );

  const summary = store.getPinned("conversation_summary");
  if (summary) sections.push(`## Conversation Summary\n${summary}`);
  return sections.join("\n\n");
}

export function buildContext({
  store,
  model = { id: "unknown", provider: "unknown", api: "unknown" },
  historyBudgetChars = 24_000,
  maxMessages = 80,
} = {}) {
  const recent = store.recentMessages(maxMessages);
  const kept = [];
  let totalChars = 0;
  const dropped = [];
  for (let i = recent.length - 1; i >= 0; i--) {
    const row = recent[i];
    const size = row.text.length + 32;
    if (kept.length > 0 && totalChars + size > historyBudgetChars) {
      dropped.unshift(...recent.slice(0, i + 1));
      break;
    }
    kept.unshift(row);
    totalChars += size;
  }
  if (dropped.length > 0) updateRollingSummary(store, dropped);

  const systemPrompt = [
    "You are Bridget, an always-ready planner and voice companion. You answer the user immediately and delegate slow work to background workers.",
    "You have exactly one tool: codemode. Write JavaScript that calls await tools.<name>(...) and returns a short string. Available tools:",
    "- tools.task_spawn({task, cwd?, model?, requestId?}) -> {taskId, status}. Returns immediately; never wait for the worker.",
    "- tools.task_status({taskId}) -> task row with status and result tail.",
    "- tools.task_list({status?, limit?}) -> recent task rows.",
    "- tools.task_cancel({taskId}) -> cancellation result.",
    "- tools.bash({command, timeoutMs?}) -> {exitCode, output, truncated} for quick bounded shell checks.",
    "- tools.memory_save({kind, content, tags?, salience?}) and tools.memory_recall({query, limit?}).",
    "- tools.preferences_get() and tools.preferences_set({key, value}).",
    "Rules: keep user replies brief and direct; acknowledge instantly; spawn a worker for anything slow or multi-step; recall memory when the user asks about facts or preferences; store durable facts with memory_save when discovered. The pinned sections below are authoritative state.",
    renderPinnedSections(store),
  ].join("\n\n");

  const messages = kept.map((row) => toModelMessage(row, model));
  return { systemPrompt, messages, droppedCount: dropped.length };
}

function toModelMessage(row, model) {
  const timestamp = Number(row.created_at) || Date.now();
  if (row.role === "assistant") {
    return {
      role: "assistant",
      content: [{ type: "text", text: row.text }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      stopReason: "stop",
      timestamp,
    };
  }
  const prefix = row.role === "event" ? "[event] " : "";
  return {
    role: "user",
    content: [{ type: "text", text: `${prefix}${row.text}` }],
    timestamp,
  };
}

function updateRollingSummary(store, dropped) {
  const previous = store.getPinned("conversation_summary") ?? "";
  const digest = dropped
    .map((row) => `${row.role}: ${clip(row.text.replace(/\s+/g, " "), 180)}`)
    .join("\n");
  const combined = `${previous ? `${previous}\n` : ""}${digest}`.trim();
  const bounded =
    combined.length > 4000 ? combined.slice(combined.length - 4000) : combined;
  store.setPinned("conversation_summary", bounded);
}

function clip(text, max) {
  const value = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return value.length > max ? `${value.slice(0, max - 3)}...` : value;
}
