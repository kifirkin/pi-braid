// Unknown-voice observations and greedy clustering. Embeddings live only in
// memory and in memory/unknown.jsonl; summaries sent to events and IPC carry
// numeric statistics and a suggested label, never an embedding or centroid.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const UNKNOWN_MAX_ENTRIES = 200;
export const UNKNOWN_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const UNKNOWN_CLUSTER_COSINE = 0.55;
export const CANDIDATE_MIN_TURNS = 3;

const toArray = (value) => Array.from(value);
const norm = (v) => {
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += v[i] * v[i];
  const n = Math.sqrt(sum) || 1;
  return Float32Array.from(v, (x) => x / n);
};
const cos = (a, b) => {
  if (a.length !== b.length) return -1;
  let d = 0;
  for (let i = 0; i < a.length; i++) d += a[i] * b[i];
  return d;
};

/**
 * Create the unknown-voice store for one voice directory. Existing entries in
 * memory/unknown.jsonl older than 14 days are dropped on load and the rest are
 * replayed into the clusters.
 */
export function createUnknownSpeakers({
  dir,
  now = () => Date.now(),
  maxEntries = UNKNOWN_MAX_ENTRIES,
  maxAgeMs = UNKNOWN_MAX_AGE_MS,
  clusterCosine = UNKNOWN_CLUSTER_COSINE,
  candidateMinTurns = CANDIDATE_MIN_TURNS,
  readFileSync: read = readFileSync,
  appendFileSync: append = appendFileSync,
  mkdirSync: mkdir = mkdirSync,
} = {}) {
  const file = join(dir, "memory", "unknown.jsonl");
  const observations = [];
  const clusters = [];
  let nextCandidate = 1;
  let dim = null;

  function timestampMs(value) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    const parsed = Date.parse(String(value ?? ""));
    return Number.isFinite(parsed) ? parsed : null;
  }

  function addToCluster(observation, { persist = false } = {}) {
    const embedding = norm(observation.embedding);
    let best = null;
    let bestScore = -Infinity;
    for (const cluster of clusters) {
      if (cluster.centroid.length !== embedding.length) continue;
      const score = cos(embedding, cluster.centroid);
      if (score > bestScore) {
        bestScore = score;
        best = cluster;
      }
    }
    let cluster;
    if (best && bestScore >= clusterCosine) {
      cluster = best;
      const size = cluster.size;
      const merged = new Float32Array(embedding.length);
      for (let i = 0; i < merged.length; i++) {
        merged[i] = cluster.centroid[i] * size + embedding[i];
      }
      cluster.centroid = norm(merged);
      cluster.size += 1;
    } else {
      cluster = {
        centroid: embedding,
        size: 1,
        firstAt: observation.atMs,
        lastAt: observation.atMs,
        scores: [],
        candidateId: null,
        label: null,
      };
      clusters.push(cluster);
    }
    if (observation.atMs < cluster.firstAt) cluster.firstAt = observation.atMs;
    if (observation.atMs > cluster.lastAt) cluster.lastAt = observation.atMs;
    if (
      typeof observation.bestScore === "number" &&
      Number.isFinite(observation.bestScore)
    ) {
      cluster.scores.push(observation.bestScore);
    }
    let becameCandidate = false;
    let grew = false;
    if (cluster.size >= candidateMinTurns) {
      if (!cluster.candidateId) {
        cluster.candidateId = `cand_${nextCandidate}`;
        cluster.label = `unknown-${nextCandidate}`;
        nextCandidate += 1;
        becameCandidate = true;
      } else if (!becameCandidate) {
        grew = true;
      }
    }
    const row = {
      embedding: toArray(observation.embedding),
      at: observation.at,
      speechMs: observation.speechMs ?? null,
      bestScore: observation.bestScore ?? null,
      durSec: observation.durSec ?? null,
      rmsDb: observation.rmsDb ?? null,
    };
    if (persist) {
      try {
        mkdir(dirname(file), { recursive: true });
        append(file, JSON.stringify(row) + "\n");
      } catch {
        /* persistence is best effort; clustering still works in memory */
      }
    }
    return { cluster, becameCandidate, grew };
  }

  function summary(cluster) {
    const meanScore = cluster.scores.length
      ? Number(
          (
            cluster.scores.reduce((acc, value) => acc + value, 0) /
            cluster.scores.length
          ).toFixed(3),
        )
      : null;
    return {
      candidateId: cluster.candidateId,
      size: cluster.size,
      firstSeen: new Date(cluster.firstAt).toISOString(),
      lastSeen: new Date(cluster.lastAt).toISOString(),
      meanScore,
      suggestedLabel: cluster.label,
    };
  }

  function candidates() {
    return clusters
      .filter((cluster) => cluster.candidateId)
      .map((cluster) => summary(cluster));
  }

  function loadExisting() {
    let text;
    try {
      text = read(file, "utf8");
    } catch {
      return;
    }
    const cutoff = now() - maxAgeMs;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (
        !entry ||
        !Array.isArray(entry.embedding) ||
        entry.embedding.length === 0
      )
        continue;
      const atMs = timestampMs(entry.at);
      if (atMs === null || atMs < cutoff) continue;
      if (dim === null) dim = entry.embedding.length;
      if (entry.embedding.length !== dim) continue;
      const observation = {
        embedding: entry.embedding,
        at: new Date(atMs).toISOString(),
        atMs,
        speechMs: entry.speechMs ?? null,
        bestScore: entry.bestScore ?? null,
        durSec: entry.durSec ?? null,
        rmsDb: entry.rmsDb ?? null,
      };
      observations.push(observation);
      if (observations.length > maxEntries) observations.shift();
      addToCluster(observation, { persist: false });
    }
  }

  loadExisting();

  function observe({
    embedding,
    at,
    speechMs = null,
    bestScore = null,
    durSec = null,
    rmsDb = null,
  } = {}) {
    if (
      !embedding ||
      typeof embedding.length !== "number" ||
      embedding.length === 0
    )
      return null;
    const atMs = timestampMs(at ?? now());
    if (atMs === null) return null;
    if (dim === null) dim = embedding.length;
    if (embedding.length !== dim) return null;
    const observation = {
      embedding: Array.from(embedding),
      at: new Date(atMs).toISOString(),
      atMs,
      speechMs,
      bestScore,
      durSec,
      rmsDb,
    };
    observations.push(observation);
    if (observations.length > maxEntries) observations.shift();
    const { cluster, becameCandidate, grew } = addToCluster(observation, {
      persist: true,
    });
    const candidate = cluster.candidateId ? summary(cluster) : null;
    return {
      candidate,
      becameCandidate,
      grew,
      candidates: candidates(),
    };
  }

  function centroid(candidateId) {
    const cluster = clusters.find(
      (entry) =>
        entry.candidateId === candidateId && entry.candidateId !== null,
    );
    return cluster ? toArray(cluster.centroid) : null;
  }

  function forget(candidateId) {
    const index = clusters.findIndex(
      (entry) =>
        entry.candidateId === candidateId && entry.candidateId !== null,
    );
    if (index < 0) return false;
    clusters.splice(index, 1);
    return true;
  }

  return {
    file,
    observe,
    candidates,
    centroid,
    forget,
    observationCount: () => observations.length,
  };
}
