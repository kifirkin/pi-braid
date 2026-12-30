/**
 * Durable SQLite store for Bridget: conversation log, task ledger, long-term
 * memory and pinned state. Uses the built-in node:sqlite module (Node 24), so
 * the package has zero native dependencies.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  turn_id TEXT
);
CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY,
  request_id TEXT UNIQUE,
  task_text TEXT NOT NULL,
  cwd TEXT,
  model TEXT,
  status TEXT NOT NULL,
  pid INTEGER,
  result_text TEXT,
  error_text TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER
);
CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  content TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  salience REAL NOT NULL DEFAULT 0.5,
  created_at INTEGER NOT NULL,
  last_recalled_at INTEGER,
  recall_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS pinned (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_seq ON messages(seq);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
`;

export class Store {
  constructor({ dbPath, now = () => Date.now() }) {
    this.dbPath = dbPath;
    this.now = now;
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") {
      // WAL keeps a single writer fast while external readers stay safe.
      try {
        this.db.exec("PRAGMA journal_mode = WAL;");
      } catch {
        // In-memory or restricted filesystems may reject WAL; the default
        // journal still gives valid SQLite semantics.
      }
    }
    this.db.exec(SCHEMA);
  }

  close() {
    this.db.close();
  }

  // ── Messages ──────────────────────────────────────────────────────────────

  addMessage(role, text, turnId = null) {
    const info = this.db
      .prepare(
        "INSERT INTO messages (role, text, created_at, turn_id) VALUES (?, ?, ?, ?)",
      )
      .run(role, text, this.now(), turnId);
    return Number(info.lastInsertRowid);
  }

  recentMessages(limit = 100) {
    const rows = this.db
      .prepare(
        "SELECT seq, role, text, created_at, turn_id FROM messages ORDER BY seq DESC LIMIT ?",
      )
      .all(limit);
    return rows.reverse();
  }

  messageCount() {
    return Number(
      this.db.prepare("SELECT COUNT(*) AS n FROM messages").get().n,
    );
  }

  // ── Pinned state ──────────────────────────────────────────────────────────

  getPinned(key) {
    const row = this.db
      .prepare("SELECT value FROM pinned WHERE key = ?")
      .get(key);
    return row ? row.value : null;
  }

  setPinned(key, value) {
    this.db
      .prepare(
        `INSERT INTO pinned (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, String(value), this.now());
  }

  allPinned() {
    const rows = this.db
      .prepare("SELECT key, value, updated_at FROM pinned ORDER BY key")
      .all();
    return rows;
  }

  deletePinned(key) {
    this.db.prepare("DELETE FROM pinned WHERE key = ?").run(key);
  }

  // ── Tasks ─────────────────────────────────────────────────────────────────

  findTaskByRequestId(requestId) {
    if (!requestId) return null;
    return (
      this.db
        .prepare("SELECT * FROM tasks WHERE request_id = ?")
        .get(requestId) ?? null
    );
  }

  getTask(taskId) {
    return (
      this.db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId) ??
      null
    );
  }

  createTask({
    taskId,
    requestId = null,
    taskText,
    cwd = null,
    model = null,
    status = "queued",
  }) {
    this.db
      .prepare(
        `INSERT INTO tasks (task_id, request_id, task_text, cwd, model, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(taskId, requestId, taskText, cwd, model, status, this.now());
    return this.getTask(taskId);
  }

  updateTask(taskId, fields) {
    const allowed = [
      "status",
      "pid",
      "result_text",
      "error_text",
      "started_at",
      "ended_at",
      "model",
      "cwd",
    ];
    const keys = Object.keys(fields).filter((k) => allowed.includes(k));
    if (keys.length === 0) return this.getTask(taskId);
    const sets = keys.map((k) => `${k} = ?`).join(", ");
    this.db
      .prepare(`UPDATE tasks SET ${sets} WHERE task_id = ?`)
      .run(...keys.map((k) => fields[k]), taskId);
    return this.getTask(taskId);
  }

  listTasks({ status = null, limit = 50 } = {}) {
    if (status) {
      return this.db
        .prepare(
          "SELECT * FROM tasks WHERE status = ? ORDER BY created_at DESC LIMIT ?",
        )
        .all(status, limit);
    }
    return this.db
      .prepare("SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?")
      .all(limit);
  }

  taskCounts() {
    const rows = this.db
      .prepare("SELECT status, COUNT(*) AS n FROM tasks GROUP BY status")
      .all();
    const out = {};
    for (const row of rows) out[row.status] = Number(row.n);
    return out;
  }

  /**
   * Boot recovery: running tasks whose pid is no longer alive are marked
   * interrupted; queued tasks are returned so the runner can start them.
   */
  recoverTasks({ isPidAlive = defaultIsPidAlive } = {}) {
    const running = this.db
      .prepare("SELECT * FROM tasks WHERE status = 'running'")
      .all();
    const interrupted = [];
    for (const task of running) {
      const alive = typeof task.pid === "number" ? isPidAlive(task.pid) : false;
      if (!alive) {
        this.updateTask(task.task_id, {
          status: "interrupted",
          error_text:
            task.error_text || "daemon restarted while task was running",
          ended_at: this.now(),
        });
        interrupted.push(task.task_id);
      }
    }
    const queued = this.db
      .prepare(
        "SELECT * FROM tasks WHERE status = 'queued' ORDER BY created_at ASC",
      )
      .all();
    return { interrupted, queued };
  }

  // ── Memories ──────────────────────────────────────────────────────────────

  addMemory({
    kind = "semantic",
    content,
    tags = [],
    salience = 0.5,
    dedupe = true,
  }) {
    if (dedupe) {
      const existing = this.db
        .prepare(
          "SELECT * FROM memories WHERE kind = ? AND content = ? LIMIT 1",
        )
        .get(kind, content);
      if (existing) return existing;
    }
    const info = this.db
      .prepare(
        "INSERT INTO memories (kind, content, tags_json, salience, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(kind, content, JSON.stringify(tags), salience, this.now());
    return this.db
      .prepare("SELECT * FROM memories WHERE id = ?")
      .get(Number(info.lastInsertRowid));
  }

  listMemories({ kind = null, limit = 200 } = {}) {
    if (kind) {
      return this.db
        .prepare(
          "SELECT * FROM memories WHERE kind = ? ORDER BY salience DESC, created_at DESC LIMIT ?",
        )
        .all(kind, limit);
    }
    return this.db
      .prepare(
        "SELECT * FROM memories ORDER BY salience DESC, created_at DESC LIMIT ?",
      )
      .all(limit);
  }

  markMemoriesRecalled(ids) {
    if (ids.length === 0) return;
    const stmt = this.db.prepare(
      "UPDATE memories SET last_recalled_at = ?, recall_count = recall_count + 1 WHERE id = ?",
    );
    const now = this.now();
    for (const id of ids) stmt.run(now, id);
  }
}

export function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
