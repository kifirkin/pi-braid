#!/usr/bin/env node
/**
 * memory-bench.mjs — what the semantic store costs and how well it answers,
 * measured on the real store through the real recall path.
 *
 * Two different questions, two different arms, because conflating them is how
 * a green number lies:
 *
 *   SELF-RETRIEVAL (the plumbing) — take a memory, build a query from a rare
 *   phrase it contains, and ask whether recall returns that memory. This arm
 *   proves the index, the IDF weights and the ranking work at all. It cannot
 *   say the store is *useful*, because the query was cut from the document.
 *
 *   PARAPHRASE (the product) — queries written the way a seat would actually
 *   ask, each labelled with the memory id a reader would expect. This arm is
 *   the one that decides whether "recall first" in the prompt is worth
 *   anything, and it is small on purpose: a labelled set that a human wrote
 *   and can argue with beats a large set nobody read.
 *
 * Per-call latency here is in-process recall only — no tool dispatch, no
 * provider. Tool-level latency includes the message round trip and belongs to
 * seat-census, not here.
 *
 * Scaling arm: the same store cloned N times in memory answers whether the
 * per-call cost is flat or grows with store size. recall() tokenizes every
 * live memory per call, so a linear growth here predicts exactly how much
 * slower recall gets as the store fills.
 *
 * Usage:
 *   node scripts/memory-bench.mjs
 *   node scripts/memory-bench.mjs --json /tmp/memory-bench.json --queries 40
 */

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "dist", "lib", "memory", "index.js");
const { CognitiveMemory } = await import(dist);

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const MAX_QUERIES = Number(flag("queries", "40"));
const JSON_OUT = flag("json", null);
const STORE = flag("store", join(homedir(), ".pi", "agent", "braid", "memory", "semantic.json"));

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))))];
const ms = (ns) => ns / 1e6;
const now = () => Number(process.hrtime.bigint());

const raw = JSON.parse(readFileSync(STORE, "utf8"));
const memories = raw.memories ?? raw.entries ?? [];
console.log(`# memory bench — store ${STORE}`);
console.log(`\n## store`);
console.log(`- entries: ${memories.length}, file: ${(readFileSync(STORE).length / 1024).toFixed(0)} KB`);
const byType = {};
for (const m of memories) byType[m.type ?? "?"] = (byType[m.type ?? "?"] ?? 0) + 1;
console.log(`- by type: ${Object.entries(byType).map(([k, v]) => `${k} ${v}`).join(", ")}`);
const withProject = memories.filter((m) => m.projectId).length;
console.log(`- project-tagged: ${withProject} (${((withProject / Math.max(1, memories.length)) * 100).toFixed(0)}%)`);
const texts = memories.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")));
const avgChars = texts.reduce((a, t) => a + t.length, 0) / Math.max(1, texts.length);
console.log(`- content: ${Math.round(avgChars)} chars/entry on average`);
const stamps = memories.map((m) => m.timestamp).filter((t) => Number.isFinite(t)).sort((a, b) => a - b);
if (stamps.length) {
  const ageDays = (Date.now() - stamps[stamps.length - 1]) / 86400_000;
  const spanDays = (stamps[stamps.length - 1] - stamps[0]) / 86400_000;
  console.log(`- newest: ${ageDays.toFixed(1)} day(s) ago; store spans ${spanDays.toFixed(0)} day(s)`);
}

const memory = new CognitiveMemory();
await memory.init();

// --- arm 1: self-retrieval, query cut from a rare word of the memory.
const STOP = new Set(["the", "and", "for", "with", "that", "this", "from", "into", "as", "is", "are", "was", "were", "a", "an", "of", "to", "in", "on", "by", "it", "its", "be", "or", "not", "if", "then", "at", "so"]);
const words = (t) => t.toLowerCase().match(/[a-z0-9][a-z0-9._-]{3,}/g) ?? [];
const df = new Map();
for (const t of texts) for (const w of new Set(words(t))) df.set(w, (df.get(w) ?? 0) + 1);
const rarest = (t) => words(t).filter((w) => !STOP.has(w)).sort((a, b) => (df.get(a) ?? 0) - (df.get(b) ?? 0))[0] ?? "";

const selfLat = [];
let selfHit1 = 0,
  selfHit3 = 0,
  selfHit5 = 0,
  selfN = 0;
for (let i = 0; i < Math.min(MAX_QUERIES, memories.length); i++) {
  const m = memories[i];
  const q = rarest(texts[i]);
  if (!q || q.length < 4) continue;
  const t0 = now();
  const hits = await memory.recall(q, { limit: 5, projectScope: "all" });
  selfLat.push(ms(now() - t0));
  const ids = hits.map((h) => h.memory?.id);
  selfN += 1;
  if (ids[0] === m.id) selfHit1 += 1;
  if (ids.slice(0, 3).includes(m.id)) selfHit3 += 1;
  if (ids.slice(0, 5).includes(m.id)) selfHit5 += 1;
}
const p = (xs, q) => {
  const s = [...xs].sort((a, b) => a - b);
  return `${pct(s, q).toFixed(2)}ms`;
};
console.log(`\n## arm 1 — self-retrieval (query = rarest word of the memory)`);
console.log(`- n=${selfN} · hit@1 ${selfHit1}/${selfN} (${((selfHit1 / Math.max(1, selfN)) * 100).toFixed(0)}%) · hit@3 ${selfHit3} · hit@5 ${selfHit5}`);
console.log(`- in-process recall latency: p50 ${p(selfLat, 50)} · p95 ${p(selfLat, 95)} · max ${Math.max(...selfLat).toFixed(2)}ms`);

// --- arm 2: paraphrase, labelled by hand below. Each entry names the phrase a
// seat would type and a distinctive substring the expected memory carries.
const PARAPHRASES = [
  { q: "why does the paper print nothing when a lane is killed", want: "lane" },
  { q: "sheet fill floor calibration on delivered pages", want: "floor" },
  { q: "registry duplicate rows from tmp versus private tmp", want: "registry" },
  { q: "worker branch already exists checkout", want: "branch" },
  { q: "journal append project flag writes a new journal", want: "journal" },
  { q: "provider key exhausted rotation", want: "key" },
  { q: "context compaction losing the ask", want: "compact" },
  { q: "telegram message cap and html formatting", want: "telegram" },
];
const paraRows = [];
for (const { q, want } of PARAPHRASES) {
  const t0 = now();
  const hits = await memory.recall(q, { limit: 5, projectScope: "all" });
  const took = ms(now() - t0);
  const hitIdx = hits.findIndex((h) => String(h.memory?.content ?? "").toLowerCase().includes(want));
  paraRows.push({ q, want, rank: hitIdx === -1 ? null : hitIdx + 1, top: String(hits[0]?.memory?.content ?? "").slice(0, 60).replace(/\n/g, " "), took });
}
const paraHit = paraRows.filter((r) => r.rank !== null).length;
console.log(`\n## arm 2 — paraphrase (queries written as a seat would ask)`);
console.log(`- n=${paraRows.length} · expected content found in top 5: ${paraHit}/${paraRows.length}`);
for (const r of paraRows) console.log(`  - ${r.rank ? `rank ${r.rank}` : "MISS    "} | ${r.q}${r.rank ? "" : ` | top was: ${r.top}`}`);

// --- arm 3: scaling. Clone the live store k times in memory and time the same
// call, so the growth shape is measured rather than assumed.
console.log(`\n## arm 3 — scaling (same query, store cloned in memory)`);
const base = memory.memoryStore;
const baseCount = base.memories.length;
const scaleRows = [];
for (const k of [1, 2, 5]) {
  if (k > 1) {
    base.memories = [];
    for (let c = 0; c < k; c++) for (const m of memories) base.memories.push({ ...m, id: `${m.id}#${c}` });
  }
  const timings = [];
  for (let i = 0; i < 5; i++) {
    const t0 = now();
    await memory.recall("sheet fill floor calibration delivered pages", { limit: 5, projectScope: "all" });
    timings.push(ms(now() - t0));
  }
  const sorted = timings.sort((a, b) => a - b);
  scaleRows.push({ entries: base.memories.length, p50: sorted[Math.floor(sorted.length / 2)] });
  console.log(`- ${String(base.memories.length).padStart(5)} entries: p50 ${sorted[Math.floor(sorted.length / 2)].toFixed(2)}ms`);
}
base.memories = memories.slice(0, baseCount); // leave the process store as we found it

if (JSON_OUT) {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(
    JSON_OUT,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        store: { path: STORE, entries: memories.length, byType, withProject, avgChars },
        selfRetrieval: { n: selfN, hit1: selfHit1, hit3: selfHit3, hit5: selfHit5, latencyP50: Number(pct(selfLat, 50).toFixed(3)), latencyP95: Number(pct(selfLat, 95).toFixed(3)) },
        paraphrase: paraRows.map((r) => ({ query: r.q, expected: r.want, rank: r.rank })),
        scaling: scaleRows,
      },
      null,
      2,
    ),
  );
  console.error(`json: ${JSON_OUT}`);
}
