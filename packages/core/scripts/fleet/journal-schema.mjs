/**
 * fleet journal schema: the store's version, its durable-pragma defaults, the
 * field census the crash-survival design requires, the DDL that enforces it,
 * and the two helpers that read and relax an existing store's shape on open.
 *
 * Pure definitions and schema reads: this module holds no state and imports
 * nothing outside itself.
 */

/**
 * The shape a store has once `openJournal` returns.
 *
 * Version 2 is version 1 with the lease's expiry column nullable and unset. The
 * column stays because the build that shipped version 1 names it in its lease
 * write, so a store without it is a store that build cannot open: a rollback
 * would die on "no such column" instead of on something an operator can act on.
 * Nothing here reads or writes it (see the leases DDL for why).
 *
 * A store recording a version above this one is refused rather than opened. Its
 * shape is one this code does not know, and `CREATE TABLE IF NOT EXISTS` would
 * leave it looking fine and then fail inside a statement far from the reason.
 */
export const SCHEMA_VERSION = 2;
export const JOURNAL_FILE = "fleet.sqlite";

/**
 * How long one statement waits for the write lock before SQLite reports it
 * busy, in milliseconds.
 *
 * 5000 was too small. Every write here commits with `synchronous = FULL`, so a
 * single commit is an fsync, and a supervisor draining a few hundred overdue
 * asks holds the lock for as long as that takes on a loaded box. A drainer that
 * met contention therefore threw `database is locked` at five seconds - a
 * legitimate drain under load, reported as a crash. Ten seconds is the wait
 * that turns that class of contention into waiting.
 *
 * It bounds one statement. Not a pass, and not a lease: a pass with its own
 * budget (the drain) or its own record (the tick's maintenance) sets the wait
 * per call with `withBusyTimeout`, and a node lease is not time-bounded at all
 * - exclusivity is its owner answering for it, as `acquireLease` explains.
 */
export const BUSY_TIMEOUT_MS = 10_000;

/**
 * The twelve things the journal must hold, in the design's order. `columns`
 * are `table.column`; `failure` is what breaks without the field, quoted so
 * the reason survives independently of the design document.
 */
export const FLEET_JOURNAL_FIELDS = [
  {
    n: 1,
    what: "node id, parent id, project root, charter path",
    columns: [
      "nodes.node_id",
      "nodes.parent_id",
      "nodes.project_root",
      "nodes.charter_path",
    ],
    failure: "a resumed fleet cannot say which nodes existed or where they belong",
  },
  {
    n: 2,
    what: "pi session id and session file path",
    columns: ["nodes.session_id", "nodes.session_file", "turns.session_id"],
    failure: "resume cannot reopen the same conversation, so it restarts the node",
  },
  {
    n: 3,
    what: "node state and attempt counter",
    columns: ["nodes.state", "nodes.attempts", "nodes.turn_count"],
    failure: "a crashed turn is indistinguishable from a finished one, and a lost node is silent",
  },
  {
    n: 4,
    what: "turn id, prompt ref, per-turn message history reference",
    columns: [
      "turns.turn_id",
      "turns.node_id",
      "turns.prompt_text",
      "model_requests.turn_id",
      "model_requests.seq",
      "model_requests.message_count",
      "model_requests.tool_count",
    ],
    failure: "the parent cannot tell in-flight work from queued work, or see what it sent",
  },
  {
    n: 5,
    what: "each completed effect, its idempotency key, its replay policy",
    columns: [
      "effects.tool_call_id",
      "effects.tool_name",
      "effects.idempotency_key",
      "effects.replay",
      "effects.state",
      "effects.result_json",
    ],
    failure: "the resume repeats the effect",
  },
  {
    n: 6,
    what: "parked ask: token, priority, question, proposed default, deadline, answer, answer source",
    columns: [
      "asks.token",
      "asks.priority",
      "asks.question",
      "asks.default_answer",
      "asks.deadline_at",
      "asks.state",
      "asks.answer_text",
      "asks.answer_source",
    ],
    failure: "a parked node's deadline passes with an answer no one can route",
  },
  {
    n: 7,
    what: "token and spend budget per node and per project",
    columns: [
      "nodes.token_cap",
      "nodes.spend_cap_usd",
      "nodes.tokens_in",
      "nodes.tokens_out",
      "nodes.spend_usd",
      "projects.token_cap",
      "projects.spend_cap_usd",
      "projects.tokens_in",
      "projects.tokens_out",
      "projects.spend_usd",
    ],
    failure: "a queued fleet is a bill with no ceiling",
  },
  {
    n: 8,
    what: "the lock each node holds on its workspace paths",
    columns: ["locks.path", "locks.owner_node", "locks.owner_epoch", "locks.acquired_at"],
    failure: "two nodes write the same file after a restart",
  },
  {
    n: 9,
    what: "the child process id per turn, with its start time",
    columns: ["turns.child_pid", "turns.child_pgid", "turns.started_at", "turns.supervisor_epoch"],
    failure: "an orphaned node keeps writing after the supervisor died",
  },
  {
    n: 10,
    what: "the message id, the node it was routed to, its delivery state",
    columns: [
      "inbox.msg_id",
      "inbox.node_id",
      "inbox.state",
      "inbox.delivered_tier",
      "inbox.delivered_turn_id",
      "routes.msg_id",
      "routes.node_id",
      "routes.delivery_state",
    ],
    failure: "a steered message is delivered twice or lost",
  },
  {
    n: 11,
    what: "the node lease: its owner, epoch, heartbeat and state",
    columns: ["leases.node_id", "leases.owner_pid", "leases.epoch", "leases.heartbeat_at", "leases.state"],
    failure: "two supervisors both believe they own one node",
  },
  {
    n: 12,
    what: "the supervisor's own epoch, so a restart can tell itself from a stale predecessor",
    columns: ["supervisors.pid", "supervisors.epoch", "supervisors.state", "supervisors.heartbeat_at"],
    failure: "a restarted supervisor waits on work its own dead predecessor still appears to hold",
  },
];

export const DDL = `
CREATE TABLE IF NOT EXISTS fleet_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  project_root TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  spend_usd REAL NOT NULL DEFAULT 0,
  token_cap INTEGER,
  spend_cap_usd REAL
);

CREATE TABLE IF NOT EXISTS nodes (
  node_id TEXT PRIMARY KEY,
  parent_id TEXT,
  project_root TEXT NOT NULL,
  charter_path TEXT NOT NULL,
  driver TEXT NOT NULL,
  driver_config TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  turn_count INTEGER NOT NULL DEFAULT 0,
  session_id TEXT,
  session_file TEXT,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  spend_usd REAL NOT NULL DEFAULT 0,
  token_cap INTEGER,
  spend_cap_usd REAL,
  done_reason TEXT,
  state_changed_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS turns (
  turn_id INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  prompt_text TEXT,
  session_id TEXT,
  child_pid INTEGER,
  child_pgid INTEGER,
  supervisor_epoch INTEGER,
  model_requests INTEGER NOT NULL DEFAULT 0,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  spend_usd REAL NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);

CREATE TABLE IF NOT EXISTS model_requests (
  turn_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  tool_count INTEGER NOT NULL DEFAULT 0,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL,
  PRIMARY KEY (turn_id, seq)
);

CREATE TABLE IF NOT EXISTS effects (
  turn_id INTEGER NOT NULL,
  node_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  tool_name TEXT NOT NULL,
  args_json TEXT NOT NULL,
  replay TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  state TEXT NOT NULL,
  result_json TEXT,
  is_error INTEGER,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  PRIMARY KEY (turn_id, tool_call_id)
);
CREATE INDEX IF NOT EXISTS effects_idempotency_key ON effects(idempotency_key);
-- One node's calls to one tool, oldest turn first: the read the duplication
-- guard makes before every refusable call. Without it SQLite walks every effect
-- in the store and sorts the matches, so the refusal path costs more as the
-- project's history grows. The columns are the guard's own filters in its own
-- order - the node and tool are equalities, the turn is the range that bounds
-- its recovery window - so the ORDER BY ends on seq and is the index walk
-- rather than a temp b-tree. What is left (the state disjunction and is_error)
-- filters the handful of rows the window holds, which is why it is not in the
-- key: an equality-shaped index would leave the rows unordered by turn.
CREATE INDEX IF NOT EXISTS effects_call_history ON effects(node_id, tool_name, turn_id, seq);

CREATE TABLE IF NOT EXISTS asks (
  token TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  turn_id INTEGER,
  priority INTEGER NOT NULL DEFAULT 0,
  question TEXT NOT NULL,
  default_answer TEXT NOT NULL,
  deadline_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  answer_text TEXT,
  answer_source TEXT,
  asked_at INTEGER NOT NULL,
  answered_at INTEGER
);

CREATE TABLE IF NOT EXISTS inbox (
  msg_id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  state TEXT NOT NULL,
  token TEXT,
  recorded_at INTEGER NOT NULL,
  delivered_at INTEGER,
  delivered_tier TEXT,
  delivered_turn_id INTEGER,
  delivered_after_effect_seq INTEGER,
  delivered_before_request_seq INTEGER
);
CREATE INDEX IF NOT EXISTS inbox_pending ON inbox(node_id, state);

CREATE TABLE IF NOT EXISTS routes (
  msg_id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  token TEXT,
  decided_at INTEGER NOT NULL,
  delivery_state TEXT NOT NULL
);

-- expires_at is kept here, and left unset. The build that shipped schema version 1
-- writes it by name in its lease INSERT, so a store without the column is a store
-- that build cannot open. Nothing here reads it or writes it: a lease is
-- exclusive for as long as its owner answers for the node (see acquireLease), so
-- the value bounded nothing, and an expiry sitting in it is a number an operator
-- could read and be wrong about. A version-1 store is relaxed to this shape on
-- open and its stale values are cleared, so the column says "unset" afterwards.
CREATE TABLE IF NOT EXISTS leases (
  lease_id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  owner_pid INTEGER NOT NULL,
  epoch INTEGER NOT NULL,
  acquired_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  expires_at INTEGER,
  released_at INTEGER,
  state TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS leases_node ON leases(node_id, state);

CREATE TABLE IF NOT EXISTS supervisors (
  pid INTEGER PRIMARY KEY,
  epoch INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  driver TEXT NOT NULL,
  child_args TEXT NOT NULL,
  pi_version TEXT
);

CREATE TABLE IF NOT EXISTS locks (
  path TEXT PRIMARY KEY,
  owner_node TEXT NOT NULL,
  owner_epoch INTEGER NOT NULL,
  acquired_at INTEGER NOT NULL,
  released_at INTEGER
);
`;

/** The schema version a store records, or null when it has never been written. */
export function readStoredSchemaVersion(db) {
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'fleet_meta'").get();
  if (!table) return null;
  const row = db.prepare("SELECT value FROM fleet_meta WHERE key = 'schema_version'").get();
  const version = Number(row?.value);
  return Number.isFinite(version) ? version : null;
}

/**
 * Relax `leases.expires_at` from NOT NULL to nullable, clearing every value, so
 * that a store written by the version-1 build opens here and that build's own
 * lease write keeps working after a rollback.
 *
 * SQLite cannot change a column in place, so the table is rebuilt once: every
 * row and the index come with it. The values do not - a stale expiry is the one
 * thing this column must not carry, because the column says nothing about the
 * lease and a number in it reads like something that does.
 */
export function relaxLeaseExpiry(db) {
  const column = db
    .prepare("PRAGMA table_info(leases)")
    .all()
    .find((entry) => entry.name === "expires_at");
  if (!column || column.notnull === 0) return false;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`CREATE TABLE leases_relaxed (
  lease_id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  owner_pid INTEGER NOT NULL,
  epoch INTEGER NOT NULL,
  acquired_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  expires_at INTEGER,
  released_at INTEGER,
  state TEXT NOT NULL
)`);
    db.exec(`INSERT INTO leases_relaxed (lease_id, node_id, owner_pid, epoch, acquired_at, heartbeat_at, expires_at, released_at, state)
  SELECT lease_id, node_id, owner_pid, epoch, acquired_at, heartbeat_at, NULL, released_at, state FROM leases`);
    db.exec("DROP TABLE leases");
    db.exec("ALTER TABLE leases_relaxed RENAME TO leases");
    db.exec("CREATE INDEX IF NOT EXISTS leases_node ON leases(node_id, state)");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return true;
}
