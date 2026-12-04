#!/usr/bin/env node
/**
 * seat-census.mjs — what one agent seat costs and where it spends itself, read
 * from the session corpus alone.
 *
 * The three readers beside it each answer one question (cost per tool, tool
 * population, context heartbeat). None of them answers the question a seat
 * actually asks when it feels slow: how much of every turn is ours before the
 * model is even asked, how much of our own text is auto-injected, and which
 * tool or route is spending the wall clock. This reader answers that from the
 * same files, and it invents nothing: every number below is a field pi wrote.
 *
 * Sources of truth used here, and what each one can and cannot say:
 *
 *   system message `sections`   the assembled system prompt, per named section.
 *                               `content` is empty on these entries, so chars
 *                               are summed from `sections`.
 *   custom / braid_injection    the injection ledger: one row per message braid
 *                               injected, with `source` (family/handler) and
 *                               `content`. The ledger records intent; the
 *                               rendered `custom_message` entry is the cost.
 *   custom_message              the message as it entered context (content
 *                               text). Chars here are what the model read.
 *   assistant message           provider, model, durationMs, usage (input,
 *                               cacheRead, cacheWrite, output, cost) and
 *                               errorMessage. durationMs is wall clock per
 *                               request, so it includes provider queueing; the
 *                               script never attributes it to our code.
 *   toolResult message          toolName, durationMs, isError. durationMs is
 *                               the tool's own wall clock.
 *   compaction / context_edit   the context lifecycle that changed the window.
 *
 * Deliberately absent: CPU time (not recorded), token counts for injected
 * messages (not recorded — chars are converted at a stated ratio only in the
 * summary line, never mixed into a token column), and anything read from
 * braid's own logs (a different instrument, a different day).
 *
 * Usage:
 *   node scripts/seat-census.mjs --since 3
 *   node scripts/seat-census.mjs --since 7 --json /tmp/census.json
 *   node scripts/seat-census.mjs --since 30 --limit 200 --sessions-dir <dir>
 */

import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : fallback;
};
const SESSIONS_DIR = flag("sessions-dir", join(homedir(), ".pi", "agent", "sessions"));
const SINCE_DAYS = Number(flag("since", "3"));
const LIMIT = Number(flag("limit", "0"));
const JSON_OUT = flag("json", null);

const CHARS_PER_TOKEN = 4; // stated ratio for the one summary line that needs it

const pct = (sorted, p) => (sorted.length === 0 ? null : sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))))]);
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const median = (xs) => pct([...xs].sort((a, b) => a - b), 50);
const textOf = (content) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((c) => (typeof c === "string" ? c : c?.text ?? "")).join("")
      : "";

function sessionFiles() {
  const cutoff = Date.now() - SINCE_DAYS * 86400_000;
  const out = [];
  for (const dir of readdirSync(SESSIONS_DIR, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const full = join(SESSIONS_DIR, dir.name);
    for (const f of readdirSync(full)) {
      if (!f.endsWith(".jsonl")) continue;
      const p = join(full, f);
      const st = statSync(p);
      if (st.mtimeMs >= cutoff) out.push({ path: p, project: dir.name, mtime: st.mtimeMs, bytes: st.size });
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return LIMIT > 0 ? out.slice(0, LIMIT) : out;
}

function parseSession(entry) {
  const s = {
    project: entry.project,
    file: entry.path.split("/").pop(),
    bytes: entry.bytes,
    systemSections: null,
    promptPartRows: 0,
    promptParts: null,
    injection: new Map(), // source -> { records, chars }
    rendered: { count: 0, chars: 0 }, // custom_message as it entered context
    assistant: { turns: 0, dur: [], input: [], cacheRead: [], output: [], cost: 0, errors: 0, byModel: new Map() },
    tools: new Map(), // name -> { calls, dur, errors }
    lifecycle: { compactions: 0, contextEdits: 0, labels: 0 },
  };
  const lines = readFileSync(entry.path, "utf8").split("\n");
  for (const line of lines) {
    if (!line) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type === "custom" && e.customType === "braid_prompt_parts") {
      // The attribution ledger the prompt builder writes when its part vector
      // changes. Last row wins: it describes the prompt the session ended with.
      s.promptPartRows += 1;
      s.promptParts = e.data ?? null;
      continue;
    }
    if (e.type === "custom" && e.customType === "braid_injection") {
      const d = e.data ?? {};
      const source = d.source ?? "unknown";
      const chars = typeof d.content === "string" ? d.content.length : 0;
      const row = s.injection.get(source) ?? { records: 0, chars: 0 };
      row.records += 1;
      row.chars += chars;
      s.injection.set(source, row);
      continue;
    }
    if (e.type === "custom_message") {
      s.rendered.count += 1;
      s.rendered.chars += textOf((e.message ?? {}).content ?? e.content).length;
      continue;
    }
    if (e.type === "compaction") s.lifecycle.compactions += 1;
    if (e.type === "context_edit") s.lifecycle.contextEdits += 1;
    if (e.type === "label") s.lifecycle.labels += 1;
    if (e.type !== "message") continue;
    const m = e.message ?? {};
    if (m.role === "system" && !s.systemSections && m.sections) {
      const rows = {};
      for (const [k, v] of Object.entries(m.sections)) rows[k] = typeof v === "string" ? v.length : JSON.stringify(v).length;
      s.systemSections = rows;
      continue;
    }
    if (m.role === "assistant") {
      s.assistant.turns += 1;
      if (typeof m.durationMs === "number") s.assistant.dur.push(m.durationMs);
      if (m.errorMessage || m.stopReason === "error") s.assistant.errors += 1;
      const u = m.usage ?? {};
      if (u.input) s.assistant.input.push(u.input);
      if (u.cacheRead) s.assistant.cacheRead.push(u.cacheRead);
      if (u.output) s.assistant.output.push(u.output);
      s.assistant.cost += u.cost?.total ?? 0;
      const key = `${m.provider ?? "?"}/${m.model ?? "?"}`;
      const row = s.assistant.byModel.get(key) ?? { turns: 0, dur: [], errors: 0, cost: 0 };
      row.turns += 1;
      if (typeof m.durationMs === "number") row.dur.push(m.durationMs);
      if (m.errorMessage || m.stopReason === "error") row.errors += 1;
      row.cost += u.cost?.total ?? 0;
      s.assistant.byModel.set(key, row);
      continue;
    }
    if (m.role === "toolResult") {
      const name = m.toolName ?? "?";
      const row = s.tools.get(name) ?? { calls: 0, dur: [], errors: 0 };
      row.calls += 1;
      if (typeof m.durationMs === "number") row.dur.push(m.durationMs);
      if (m.isError) row.errors += 1;
      s.tools.set(name, row);
    }
  }
  return s;
}

function report(sessions) {
  const live = sessions.filter((s) => s.assistant.turns > 0 || s.rendered.count > 0);
  const L = [];
  const push = (x = "") => L.push(x);

  push(`# seat census — ${live.length} session(s) with activity, last ${SINCE_DAYS} day(s)`);
  push();

  // Prefix: the system prompt exists on every turn, so its size is the floor of
  // every request. Reported as the largest section by char count across sessions.
  const prefixes = live.filter((s) => s.systemSections).map((s) => sum(Object.values(s.systemSections)));
  const sectionTotals = new Map();
  for (const s of live) {
    if (!s.systemSections) continue;
    for (const [k, v] of Object.entries(s.systemSections)) sectionTotals.set(k, (sectionTotals.get(k) ?? 0) + v);
  }
  push("## prefix (system prompt, per session)");
  if (prefixes.length) {
    const sorted = [...prefixes].sort((a, b) => a - b);
    push(`- chars: median ${median(prefixes)}, p90 ${pct(sorted, 90)}, min ${sorted[0]}, max ${sorted[sorted.length - 1]} (~${Math.round(median(prefixes) / CHARS_PER_TOKEN)} tokens at ${CHARS_PER_TOKEN} chars/token)`);
    const rows = [...sectionTotals.entries()].sort((a, b) => b[1] - a[1]);
    const total = sum(rows.map((r) => r[1]));
    for (const [k, v] of rows.slice(0, 8)) push(`  - ${k}: ${Math.round(v / Math.max(1, live.length))} chars/session (${((v / total) * 100).toFixed(1)}% of prefix)`);
  } else push("- no system message with sections found");

  // Injection: the ledger says which braid handler spoke how often; the
  // rendered chars say what the model read.
  const sourceAgg = new Map();
  for (const s of live) for (const [src, row] of s.injection) {
    const a = sourceAgg.get(src) ?? { records: 0, chars: 0, sessions: new Set() };
    a.records += row.records;
    a.chars += row.chars;
    a.sessions.add(s.file);
    sourceAgg.set(src, a);
  }
  const injRecords = sum([...sourceAgg.values()].map((a) => a.records));
  const injChars = sum([...sourceAgg.values()].map((a) => a.chars));
  const renderedChars = sum(live.map((s) => s.rendered.chars));
  push();
  push("## auto-injected messages");
  push(`- ${injRecords} injection record(s) across ${live.length} session(s) = ${(injRecords / Math.max(1, live.length)).toFixed(1)}/session`);
  push(`- ledger text: ${injChars} chars total, ${Math.round(injChars / Math.max(1, live.length))}/session`);
  push(`- rendered custom_message: ${sum(live.map((s) => s.rendered.count))} message(s), ${renderedChars} chars total, ${Math.round(renderedChars / Math.max(1, live.length))}/session`);
  push("  - by source (records, chars):");
  for (const [src, a] of [...sourceAgg.entries()].sort((x, y) => y[1].records - x[1].records).slice(0, 15))
    push(`    - ${src}: ${a.records} records, ${a.chars} chars, ${a.sessions.size} session(s)`);

  // Attribution: the builder's own ledger says which named section spends the
  // prefix. Sessions that predate the ledger have no rows and are counted as
  // such rather than folded into a zero.
  push();
  push("## prefix attribution (braid_prompt_parts ledger)");
  const withParts = live.filter((s) => s.promptParts?.parts?.length);
  if (withParts.length === 0) {
    push("- no ledger rows in this window: every session here predates the builder's part attribution");
  } else {
    const byName = new Map();
    for (const s of withParts) for (const p of s.promptParts.parts) {
      const a = byName.get(p.name) ?? { chars: [], group: p.group };
      a.chars.push(p.chars);
      byName.set(p.name, a);
    }
    push(`- ${withParts.length} of ${live.length} session(s) carry the ledger; ${sum(withParts.map((s) => s.promptPartRows))} row(s) total`);
    const totalMedian = median(withParts.map((s) => s.promptParts.stableChars + s.promptParts.volatileChars));
    push(`- prompt chars median ${totalMedian} (stable ${median(withParts.map((s) => s.promptParts.stableChars))} + volatile ${median(withParts.map((s) => s.promptParts.volatileChars))})`);
    for (const [name, a] of [...byName.entries()].sort((x, y) => median(y[1].chars) - median(x[1].chars)).slice(0, 14)) {
      const m = median(a.chars);
      push(`  - ${name} (${a.group}): ${m} chars median${totalMedian ? ` = ${((m / totalMedian) * 100).toFixed(1)}% of prompt` : ""}`);
    }
  }

  // Turns and routes.
  push();
  push("## turns, routes, latency");
  const allDur = live.flatMap((s) => s.assistant.dur);
  const turns = sum(live.map((s) => s.assistant.turns));
  const errors = sum(live.map((s) => s.assistant.errors));
  if (turns) {
    const sorted = [...allDur].sort((a, b) => a - b);
    push(`- ${turns} assistant turn(s), ${errors} error turn(s) (${((errors / turns) * 100).toFixed(1)}%)`);
    if (sorted.length) push(`- request wall clock: p50 ${(median(sorted) / 1000).toFixed(1)}s, p90 ${(pct(sorted, 90) / 1000).toFixed(1)}s, p99 ${(pct(sorted, 99) / 1000).toFixed(1)}s (n=${sorted.length})`);
    const cost = sum(live.map((s) => s.assistant.cost));
    push(`- cost: $${cost.toFixed(3)} total, $${(cost / Math.max(1, turns)).toFixed(4)}/turn`);
    const cacheRead = sum(live.flatMap((s) => s.assistant.cacheRead));
    const input = sum(live.flatMap((s) => s.assistant.input));
    if (cacheRead + input > 0) push(`- cache: ${cacheRead} cached vs ${input} uncached prompt tokens (${((cacheRead / (cacheRead + input)) * 100).toFixed(1)}% served from cache)`);
    const models = new Map();
    for (const s of live) for (const [k, v] of s.assistant.byModel) {
      const a = models.get(k) ?? { turns: 0, dur: [], errors: 0, cost: 0 };
      a.turns += v.turns;
      a.dur.push(...v.dur);
      a.errors += v.errors;
      a.cost += v.cost;
      models.set(k, a);
    }
    for (const [k, a] of [...models.entries()].sort((x, y) => y[1].turns - x[1].turns).slice(0, 6)) {
      const d = [...a.dur].sort((x, y) => x - y);
      push(`  - ${k}: ${a.turns} turns, p50 ${d.length ? (median(d) / 1000).toFixed(1) : "?"}s, ${a.errors} err, $${a.cost.toFixed(3)}`);
    }
  }

  // Tools: where the wall clock actually goes.
  push();
  push("## tools");
  const tools = new Map();
  for (const s of live) for (const [name, row] of s.tools) {
    const a = tools.get(name) ?? { calls: 0, dur: [], errors: 0 };
    a.calls += row.calls;
    a.dur.push(...row.dur);
    a.errors += row.errors;
    tools.set(name, a);
  }
  const toolCalls = sum([...tools.values()].map((a) => a.calls));
  const toolMs = sum([...tools.values()].map((a) => sum(a.dur)));
  push(`- ${toolCalls} tool call(s), ${(toolMs / 3600_000).toFixed(2)}h of tool wall clock, ${sum([...tools.values()].map((a) => a.errors))} error result(s)`);
  for (const [name, a] of [...tools.entries()].sort((x, y) => sum(y[1].dur) - sum(x[1].dur)).slice(0, 12)) {
    const d = [...a.dur].sort((x, y) => x - y);
    const share = toolMs ? ((sum(a.dur) / toolMs) * 100).toFixed(1) : "0.0";
    push(`  - ${name}: ${a.calls} calls, ${share}% of tool time, p50 ${d.length ? (median(d) / 1000).toFixed(2) : "?"}s, p95 ${d.length ? (pct(d, 95) / 1000).toFixed(2) : "?"}s, ${a.errors} err`);
  }

  // Lifecycle.
  push();
  push("## context lifecycle");
  push(`- compactions: ${sum(live.map((s) => s.lifecycle.compactions))} total, ${(sum(live.map((s) => s.lifecycle.compactions)) / Math.max(1, live.length)).toFixed(2)}/session`);
  push(`- context edits: ${sum(live.map((s) => s.lifecycle.contextEdits))} total`);
  push(`- labels: ${sum(live.map((s) => s.lifecycle.labels))} total`);

  return L.join("\n");
}

const parsed = sessionFiles().map(parseSession);
const text = report(parsed);
console.log(text);
if (JSON_OUT) {
  writeFileSync(
    JSON_OUT,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        sinceDays: SINCE_DAYS,
        sessions: parsed.map((s) => ({
          file: s.file,
          project: s.project,
          bytes: s.bytes,
          prefixChars: s.systemSections ? sum(Object.values(s.systemSections)) : null,
          sections: s.systemSections,
          injection: Object.fromEntries(s.injection),
          rendered: s.rendered,
          assistant: { turns: s.assistant.turns, errors: s.assistant.errors, cost: s.assistant.cost, durP50: median(s.assistant.dur) },
          tools: Object.fromEntries([...s.tools].map(([k, v]) => [k, { calls: v.calls, errors: v.errors, durP50: median(v.dur) }])),
          lifecycle: s.lifecycle,
        })),
      },
      null,
      2,
    ),
  );
  console.error(`json: ${JSON_OUT}`);
}
