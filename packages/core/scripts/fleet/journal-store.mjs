/**
 * fleet journal store: the root-to-file discovery rule, the clock every row
 * stamps, and the Journal base class's connection, metadata, node, turn and
 * effect operations, plus the effect identity and replay policy the guard
 * shares.
 *
 * The coordination side of the journal - asks, inbox/routes, supervisors,
 * leases and locks - extends this base in journal-coordination.mjs.
 */

import { createHash } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";

import { BUSY_TIMEOUT_MS, JOURNAL_FILE } from "./journal-schema.mjs";

export const now = () => Date.now();

/** A fleet root is an absolute directory; a relative one resolves against cwd. */
export function resolveFleetRoot(root) {
  const absolute = resolve(root);
  if (!isAbsolute(absolute)) throw new Error(`fleet root must be absolute: ${root}`);
  return absolute;
}

export function journalPath(root) {
  return join(resolveFleetRoot(root), JOURNAL_FILE);
}

/**
 * Discovery: `<root>/fleet.sqlite` is the fleet's journal, and that path is
 * recorded inside the file. A copy that travels without its root still says
 * which root it came from; two roots are two fleets and never one store.
 */

export class JournalBase {
  constructor(db, root) {
    this.db = db;
    this.root = root;
    this.path = journalPath(root);
    this._cache = new Map();
    this.busyTimeoutMs = BUSY_TIMEOUT_MS;
  }

  close() {
    this.db.close();
  }

  /**
   * Run `body` as one write transaction.
   *
   * `BEGIN IMMEDIATE` takes the write lock before the body reads, so two
   * processes that both intend to act on the same rows serialize: the second
   * one's read happens after the first one's commit, rather than against the
   * state the first one was about to change. A body that throws is rolled back
   * whole, which is what lets a caller treat several statements as one edit.
   *
   * `busyTimeoutMs` is the wait this transaction may spend acquiring that
   * lock, and it is per-connection state, so it is restored afterwards: a
   * caller with a bounded window of its own (the drain, whose retry loop is the
   * policy) does not leave every later statement in the process with it.
   */
  transaction(body, { busyTimeoutMs } = {}) {
    const previous = this.busyTimeoutMs;
    if (busyTimeoutMs != null && busyTimeoutMs !== previous) {
      this.db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(busyTimeoutMs))}`);
      this.busyTimeoutMs = Math.max(0, Math.floor(busyTimeoutMs));
    }
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const result = body();
        this.db.exec("COMMIT");
        return result;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      if (this.busyTimeoutMs !== previous) {
        this.db.exec(`PRAGMA busy_timeout = ${previous}`);
        this.busyTimeoutMs = previous;
      }
    }
  }

  /**
   * Run `body` with a statement wait of `ms`, restoring the previous one after.
   *
   * The wait is per-connection state, and a caller with a bounded budget of its
   * own (the tick's maintenance passes, which must not block on a lock another
   * process may hold for as long as it likes) sets it here rather than leaving
   * every later statement in the process with it.
   */
  withBusyTimeout(ms, body) {
    const previous = this.busyTimeoutMs;
    const bounded = Math.max(0, Math.floor(ms));
    if (bounded !== previous) {
      this.db.exec(`PRAGMA busy_timeout = ${bounded}`);
      this.busyTimeoutMs = bounded;
    }
    try {
      return body();
    } finally {
      if (bounded !== previous) {
        this.db.exec(`PRAGMA busy_timeout = ${previous}`);
        this.busyTimeoutMs = previous;
      }
    }
  }

  _stmt(sql) {
    let stmt = this._cache.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this._cache.set(sql, stmt);
    }
    return stmt;
  }

  meta() {
    const rows = this._stmt("SELECT key, value FROM fleet_meta").all();
    return Object.fromEntries(rows.map((row) => [row.key, row.value]));
  }

  setMeta(key, value) {
    this._stmt("INSERT INTO fleet_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
      key,
      String(value),
    );
  }

  /** Drop a meta key, for a fact that stops being true (a deferral that recovered). */
  clearMeta(key) {
    this._stmt("DELETE FROM fleet_meta WHERE key = ?").run(key);
  }

  // ── nodes ────────────────────────────────────────────────────────────────

  addNode(node) {
    this._stmt(
      `INSERT INTO nodes (node_id, parent_id, project_root, charter_path, driver, driver_config,
        state, attempts, turn_count, token_cap, spend_cap_usd, state_changed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`,
    ).run(
      node.nodeId,
      node.parentId ?? null,
      resolve(node.projectRoot),
      node.charterPath,
      node.driver ?? "rpc",
      JSON.stringify(node.driverConfig ?? {}),
      node.state ?? "settled",
      node.tokenCap ?? null,
      node.spendCapUsd ?? null,
      now(),
      now(),
    );
    return this.getNode(node.nodeId);
  }

  getNode(nodeId) {
    return this._stmt("SELECT * FROM nodes WHERE node_id = ?").get(nodeId) ?? null;
  }

  listNodes() {
    return this._stmt("SELECT * FROM nodes ORDER BY created_at, node_id").all();
  }

  setNodeState(nodeId, state, extra = {}) {
    const fields = ["state = ?", "state_changed_at = ?"];
    const values = [state, now()];
    for (const [key, value] of Object.entries(extra)) {
      fields.push(`${key} = ?`);
      values.push(value);
    }
    values.push(nodeId);
    this._stmt(`UPDATE nodes SET ${fields.join(", ")} WHERE node_id = ?`).run(...values);
  }

  setNodeSession(nodeId, { sessionId, sessionFile }) {
    this._stmt("UPDATE nodes SET session_id = ?, session_file = ? WHERE node_id = ?").run(
      sessionId,
      sessionFile,
      nodeId,
    );
  }

  addNodeUsage(nodeId, { tokensIn = 0, tokensOut = 0, spendUsd = 0, projectRoot }) {
    this._stmt(
      "UPDATE nodes SET tokens_in = tokens_in + ?, tokens_out = tokens_out + ?, spend_usd = spend_usd + ? WHERE node_id = ?",
    ).run(tokensIn, tokensOut, spendUsd, nodeId);
    if (projectRoot) {
      this._stmt(
        "UPDATE projects SET tokens_in = tokens_in + ?, tokens_out = tokens_out + ?, spend_usd = spend_usd + ? WHERE project_root = ?",
      ).run(tokensIn, tokensOut, spendUsd, projectRoot);
    }
  }

  project(projectRoot) {
    return (
      this._stmt("SELECT * FROM projects WHERE project_root = ?").get(projectRoot) ?? {
        project_root: projectRoot,
        tokens_in: 0,
        tokens_out: 0,
        spend_usd: 0,
        token_cap: null,
        spend_cap_usd: null,
      }
    );
  }

  /** A budget refusal is a decision, so it reads both caps and returns a reason. */
  budgetRefusal(projectRoot, nodeId) {
    const node = this.getNode(nodeId);
    const project = this.project(projectRoot);
    const over = (used, cap, label) =>
      cap != null && used >= cap ? `${label} spent ${Math.round(used)} of cap ${Math.round(cap)}` : null;
    return (
      over(node.tokens_in + node.tokens_out, node.token_cap, "node tokens") ??
      over(node.spend_usd, node.spend_cap_usd, "node spend") ??
      over(project.tokens_in + project.tokens_out, project.token_cap, "project tokens") ??
      over(project.spend_usd, project.spend_cap_usd, "project spend")
    );
  }

  // ── turns ────────────────────────────────────────────────────────────────

  /**
   * A turn is not an attempt. `attempts` counts recoveries and failures, so a
   * node that works steadily never accumulates one; the turn carries the
   * attempt number it was started under for the reader.
   */
  beginTurn(nodeId, { kind, promptText, sessionId, supervisorEpoch }) {
    const node = this.getNode(nodeId);
    const attempt = node?.attempts ?? 0;
    this._stmt("UPDATE nodes SET turn_count = turn_count + 1 WHERE node_id = ?").run(nodeId);
    const info = this._stmt(
      `INSERT INTO turns (node_id, attempt, kind, state, prompt_text, session_id, supervisor_epoch, started_at)
       VALUES (?, ?, ?, 'in_progress', ?, ?, ?, ?)`,
    ).run(nodeId, attempt, kind, promptText, sessionId ?? null, supervisorEpoch ?? null, now());
    return Number(info.lastInsertRowid);
  }

  turn(turnId) {
    return this._stmt("SELECT * FROM turns WHERE turn_id = ?").get(turnId) ?? null;
  }

  turnsFor(nodeId) {
    return this._stmt("SELECT * FROM turns WHERE node_id = ? ORDER BY turn_id").all(nodeId);
  }

  bumpAttempt(nodeId) {
    this._stmt("UPDATE nodes SET attempts = attempts + 1 WHERE node_id = ?").run(nodeId);
  }

  openTurns(nodeId) {
    return this._stmt("SELECT * FROM turns WHERE node_id = ? AND state = 'in_progress'").all(nodeId);
  }

  allOpenTurns() {
    return this._stmt("SELECT * FROM turns WHERE state = 'in_progress'").all();
  }

  setTurnChild(turnId, { pid, pgid }) {
    this._stmt("UPDATE turns SET child_pid = ?, child_pgid = ? WHERE turn_id = ?").run(pid, pgid, turnId);
  }

  endTurn(turnId, { state, tokensIn = 0, tokensOut = 0, spendUsd = 0, sessionId }) {
    this._stmt(
      `UPDATE turns SET state = ?, ended_at = ?, tokens_in = ?, tokens_out = ?, spend_usd = ?,
        session_id = COALESCE(?, session_id) WHERE turn_id = ?`,
    ).run(state, now(), tokensIn, tokensOut, spendUsd, sessionId ?? null, turnId);
  }

  recordModelRequest(turnId, { messageCount, toolCount, tokensIn = 0, tokensOut = 0 }) {
    const row = this._stmt("SELECT model_requests AS n FROM turns WHERE turn_id = ?").get(turnId);
    const seq = (row?.n ?? 0) + 1;
    this._stmt(
      "INSERT INTO model_requests (turn_id, seq, message_count, tool_count, tokens_in, tokens_out, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(turnId, seq, messageCount, toolCount, tokensIn, tokensOut, now());
    this._stmt("UPDATE turns SET model_requests = ? WHERE turn_id = ?").run(seq, turnId);
    return seq;
  }

  modelRequests(turnId) {
    return this._stmt("SELECT * FROM model_requests WHERE turn_id = ? ORDER BY seq").all(turnId);
  }

  // ── effects ──────────────────────────────────────────────────────────────

  /**
   * Record the attempt before the tool runs. Two calls with the same identity
   * collapse into the first row (`INSERT OR IGNORE`): a replayed event stream
   * cannot invent a second attempt.
   */
  effectAttempted({ turnId, nodeId, toolCallId, toolName, args, replay, seq }) {
    const idempotencyKey = effectKey({ nodeId, turnId, toolCallId });
    this._stmt(
      `INSERT OR IGNORE INTO effects (turn_id, node_id, tool_call_id, seq, tool_name, args_json,
        replay, idempotency_key, state, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'attempted', ?)`,
    ).run(
      turnId,
      nodeId,
      toolCallId,
      seq ?? 0,
      toolName,
      JSON.stringify(args ?? null),
      replay,
      idempotencyKey,
      now(),
    );
    return idempotencyKey;
  }

  effectSettled({ turnId, toolCallId, result, isError }) {
    this._stmt(
      "UPDATE effects SET state = 'completed', result_json = ?, is_error = ?, ended_at = ? WHERE turn_id = ? AND tool_call_id = ? AND state = 'attempted'",
    ).run(JSON.stringify(result ?? null), isError ? 1 : 0, now(), turnId, toolCallId);
  }

  /**
   * An attempt with no end is the crash residue: the effect may or may not
   * have reached the world. It stays visible with `state = 'unknown'` so the
   * next turn is told about it instead of quietly repeating it.
   *
   * This state is inside the duplication guard, and the note says so. An
   * `unknown` row counts as history: a call it matches is refused before it
   * runs, because an effect that may have reached the world is the one class
   * where repeating is dangerous and the record cannot settle it. The guard's
   * window is the run being resumed - its current turn back to the last turn
   * that ended normally - so this is not "never again": a turn that finished its
   * work retires the run, and an operator retires a single row.
   *
   * Two instruments cover this class and they must agree: the guard refuses the
   * call, and `recoveryPrompt` in supervisor.mjs names every unknown effect with
   * the idempotency key that identifies it and tells the node the guard will
   * refuse a repeat. The interrupted turn this row belongs to is never a settled
   * turn, so it is inside the window of the turn that resumes it by
   * construction; a note that promised a refusal the guard does not make, or a
   * guard that refused without the note naming why, would each be half a fact.
   */
  markUnknownEffects(turnId) {
    const rows = this.attemptedEffects(turnId);
    this._stmt("UPDATE effects SET state = 'unknown' WHERE turn_id = ? AND state = 'attempted'").run(turnId);
    return rows;
  }

  attemptedEffects(turnId) {
    return this._stmt("SELECT * FROM effects WHERE turn_id = ? AND state = 'attempted' ORDER BY seq").all(turnId);
  }

  effects(turnId) {
    return this._stmt("SELECT * FROM effects WHERE turn_id = ? ORDER BY seq").all(turnId);
  }

  /** Effects a resumed turn must know about, in journal order. */
  settledEffects(turnId) {
    return this._stmt(
      "SELECT * FROM effects WHERE turn_id = ? AND state = 'completed' ORDER BY seq",
    ).all(turnId);
  }

  effectsByKey(idempotencyKey) {
    return this._stmt("SELECT * FROM effects WHERE idempotency_key = ? ORDER BY turn_id").all(idempotencyKey);
  }
}

/**
 * The effect's identity across a crash. A resumed turn that re-issues the same
 * tool call inside the same turn produces this key again, and the world can
 * dedupe on it; a naive resume that starts a fresh turn gets a different key,
 * which is exactly why the journal cannot be the only instrument measuring
 * duplication and the drill counts the world file too.
 */
export function effectKey({ nodeId, turnId, toolCallId }) {
  return createHash("sha256").update(`${nodeId}\n${turnId}\n${toolCallId}`).digest("hex").slice(0, 32);
}

/**
 * Replay policy per tool name, recorded before the attempt. `safe` means the
 * call can be run again without a second effect; everything else is `never`
 * until its end event lands, because the journal observed the effect rather
 * than owning it.
 */
export function replayPolicy(toolName) {
  return /^(read|ls|find|grep|glob|list|view|get_state|get_messages)$/i.test(toolName ?? "") ? "safe" : "never";
}
