/**
 * Long-term memory: save, keyword/token-overlap recall with salience and
 * recency boosts, plus deterministic preference capture from user text.
 */
const STOPWORDS = new Set([
  "the",
  "and",
  "that",
  "this",
  "what",
  "with",
  "have",
  "from",
  "your",
  "about",
  "into",
  "were",
  "will",
  "would",
  "could",
  "there",
  "their",
  "they",
  "them",
  "then",
  "than",
  "for",
  "are",
  "was",
  "you",
  "not",
  "but",
  "can",
  "has",
  "had",
  "how",
  "who",
  "why",
  "when",
  "where",
  "which",
  "please",
  "tell",
  "just",
  "also",
  "only",
  "very",
  "much",
]);

export function tokenize(text) {
  return String(text ?? "")
    .toLowerCase()
    .split(/[^a-z0-9-]+/i)
    .map((token) => token.trim())
    .filter((token) => token.length > 1 && !STOPWORDS.has(token));
}

export function recallMemories(
  store,
  { query = "", limit = 8, kind = null } = {},
) {
  const all = store.listMemories({ kind, limit: 1000 });
  const queryTokens = new Set(tokenize(query));
  const now = store.now();
  const scored = [];
  for (const row of all) {
    const contentTokens = new Set(tokenize(row.content));
    let overlap = 0;
    for (const token of queryTokens) {
      if (contentTokens.has(token)) {
        overlap++;
        continue;
      }
      if (token.length < 4) continue;
      for (const ct of contentTokens) {
        // Light prefix matching catches codename vs codenames style variants.
        if (ct.length >= 4 && (ct.startsWith(token) || token.startsWith(ct))) {
          overlap += 0.5;
          break;
        }
      }
    }
    if (queryTokens.size > 0 && overlap <= 0) continue;
    const overlapScore = queryTokens.size > 0 ? overlap / queryTokens.size : 0;
    const salience = Number(row.salience ?? 0.5);
    const ageDays = Math.max(0, (now - Number(row.created_at)) / 86_400_000);
    const recency = 1 / (1 + ageDays / 7);
    const score = overlapScore * 2 + salience * 0.5 + recency * 0.25;
    scored.push({ row, score, overlap });
  }
  scored.sort(
    (a, b) => b.score - a.score || b.row.created_at - a.row.created_at,
  );
  const picked = scored.slice(0, limit).map(({ row, score }) => ({
    id: row.id,
    kind: row.kind,
    content: row.content,
    tags: safeTags(row.tags_json),
    salience: row.salience,
    score,
  }));
  store.markMemoriesRecalled(picked.map((m) => m.id));
  return picked;
}

function safeTags(json) {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveMemory(
  store,
  { kind = "semantic", content, tags = [], salience = 0.5 } = {},
) {
  const allowed = new Set(["episodic", "semantic", "preference"]);
  const safeKind = allowed.has(kind) ? kind : "semantic";
  const text = String(content ?? "").trim();
  if (!text) throw new Error("memory content is required");
  const row = store.addMemory({
    kind: safeKind,
    content: text.slice(0, 4000),
    tags: Array.isArray(tags) ? tags.slice(0, 20) : [],
    salience: Number.isFinite(Number(salience))
      ? Math.max(0, Math.min(1, Number(salience)))
      : 0.5,
  });
  return { id: row.id, kind: row.kind, content: row.content };
}

const CAPTURE_PATTERNS = [
  {
    regex: /\bremember\s+(?:that\s+)?([^.\n]+)/i,
    kind: "preference",
    salience: 0.9,
  },
  {
    regex: /\bmy\s+([a-z][a-z0-9 _-]{0,40})\s+is\s+([^.!?\n]{1,140})/i,
    kind: "preference",
    salience: 0.85,
  },
  {
    regex: /\bi\s+(?:prefer|always\s+want|like)\s+(.+)$/i,
    kind: "preference",
    salience: 0.75,
  },
];

/**
 * Deterministic capture so a fact stated in plain language survives even when
 * the model does not call memory_save. Returns stored memory summaries.
 */
export function capturePreferences(store, userText) {
  const stored = [];
  const text = String(userText ?? "").trim();
  if (!text) return stored;
  for (const pattern of CAPTURE_PATTERNS) {
    const match = text.match(pattern.regex);
    if (!match) continue;
    const content = match[0].trim().slice(0, 500);
    const row = store.addMemory({
      kind: pattern.kind,
      content,
      tags: ["auto-captured"],
      salience: pattern.salience,
    });
    stored.push({ id: row.id, kind: row.kind, content: row.content });
    break;
  }
  return stored;
}
