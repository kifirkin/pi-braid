/**
 * fleet journal coordination: the Journal class's parked asks, inbox
 * delivery and routes, supervisor records, node leases and workspace locks.
 *
 * These methods extend the base class in journal-store.mjs and rely only on
 * its statement cache and clock; they never import the public entry.
 */

import { JournalBase, now } from "./journal-store.mjs";

export class Journal extends JournalBase {
  // ── asks and inbox ───────────────────────────────────────────────────────

  recordAsk(ask) {
    this._stmt(
      `INSERT INTO asks (token, node_id, turn_id, priority, question, default_answer, deadline_at, state, asked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
    ).run(
      ask.token,
      ask.nodeId,
      ask.turnId ?? null,
      Number(ask.priority ?? 0),
      ask.question,
      ask.defaultAnswer,
      ask.deadlineAt,
      now(),
    );
    return this.getAsk(ask.token);
  }

  getAsk(token) {
    return this._stmt("SELECT * FROM asks WHERE token = ?").get(token) ?? null;
  }

  /**
   * Open asks, most urgent first. Priority orders the head's attention; it
   * never changes the deadline, because a high priority that postponed the
   * default would be a park with extra steps.
   */
  openAsks(nodeId) {
    return nodeId
      ? this._stmt("SELECT * FROM asks WHERE node_id = ? AND state = 'open' ORDER BY priority DESC, asked_at").all(nodeId)
      : this._stmt("SELECT * FROM asks WHERE state = 'open' ORDER BY priority DESC, asked_at").all();
  }

  resolveAsk(token, { answerText, answerSource }) {
    this._stmt(
      "UPDATE asks SET state = 'answered', answer_text = ?, answer_source = ?, answered_at = ? WHERE token = ? AND state = 'open'",
    ).run(answerText, answerSource, now(), token);
    return this.getAsk(token);
  }

  /**
   * Parked work whose deadline passed takes its default. This is what keeps a
   * deadline from being decoration: the answer source says nobody answered.
   *
   * Returns only the asks THIS call claimed, and the claim is the conditional
   * UPDATE rather than the read. Two supervisors that both read the same
   * overdue rows must not both report them: each caller queues one message per
   * returned row, so a shared read set gives a parked node two copies of its
   * default in one prompt. `changes` is what decides, so the loser of the race
   * returns nothing and queues nothing.
   */
  expireAsks(at = now()) {
    const claimed = [];
    for (const ask of this.openAsks().filter((ask) => ask.deadline_at <= at)) {
      const result = this._stmt(
        "UPDATE asks SET state = 'answered', answer_text = ?, answer_source = ?, answered_at = ? WHERE token = ? AND state = 'open'",
      ).run(ask.default_answer, "deadline-default", now(), ask.token);
      if (result.changes > 0) {
        claimed.push({
          ...ask,
          state: "answered",
          answer_text: ask.default_answer,
          answer_source: "deadline-default",
        });
      }
    }
    return claimed;
  }

  addMessage(msg) {
    this._stmt(
      `INSERT INTO inbox (msg_id, node_id, kind, body, state, token, recorded_at)
       VALUES (?, ?, ?, ?, 'recorded', ?, ?)`,
    ).run(msg.msgId, msg.nodeId, msg.kind, msg.body, msg.token ?? null, now());
    this._stmt("INSERT OR REPLACE INTO routes (msg_id, node_id, token, decided_at, delivery_state) VALUES (?, ?, ?, ?, 'pending')").run(
      msg.msgId,
      msg.nodeId,
      msg.token ?? null,
      now(),
    );
    return this.getMessage(msg.msgId);
  }

  getMessage(msgId) {
    return this._stmt("SELECT * FROM inbox WHERE msg_id = ?").get(msgId) ?? null;
  }

  pendingMessages(nodeId) {
    return this._stmt(
      "SELECT * FROM inbox WHERE node_id = ? AND state = 'recorded' ORDER BY recorded_at, msg_id",
    ).all(nodeId);
  }

  markMessageDelivered(msgId, { tier, turnId, afterEffectSeq, beforeRequestSeq }) {
    this._stmt(
      `UPDATE inbox SET state = 'delivered', delivered_at = ?, delivered_tier = ?, delivered_turn_id = ?,
        delivered_after_effect_seq = ?, delivered_before_request_seq = ? WHERE msg_id = ?`,
    ).run(now(), tier, turnId ?? null, afterEffectSeq ?? null, beforeRequestSeq ?? null, msgId);
    this._stmt("UPDATE routes SET delivery_state = ? WHERE msg_id = ?").run(tier === "A" ? "steered" : "delivered", msgId);
  }

  /**
   * Retire every delivered row a node holds.
   *
   * Node-wide, so it cannot tell a message a prompt carried from one it did
   * not: the settle gate uses `consumeMessages` with the turn's own list, and
   * this remains the blunt instrument for callers that mean all of them.
   */
  markMessagesConsumed(nodeId) {
    this._stmt("UPDATE inbox SET state = 'consumed' WHERE node_id = ? AND state = 'delivered'").run(nodeId);
  }

  /**
   * Retire exactly the messages a turn carried.
   *
   * The ids are the turn's own account of what its prompt contained, so this
   * consumes what a model read and nothing else: a row that reached `delivered`
   * another way stays where it is, for the next turn that actually carries it.
   */
  consumeMessages(msgIds) {
    let consumed = 0;
    for (const msgId of msgIds) {
      consumed += this._stmt("UPDATE inbox SET state = 'consumed' WHERE msg_id = ? AND state = 'delivered'").run(msgId).changes;
    }
    return consumed;
  }

  /**
   * Put delivered messages back in the queue.
   *
   * A turn that never settled sent its prompt and did not finish: the body
   * reached a model and nothing acted on it, so the delivery columns are
   * cleared and the next turn carries it again. For an operator's instruction
   * the safe side to err on is at-least-once, and the recovery prompt is the
   * instrument that keeps the repetition visible.
   */
  releaseMessages(msgIds) {
    let released = 0;
    for (const msgId of msgIds) {
      released += this._stmt(
        `UPDATE inbox SET state = 'recorded', delivered_at = NULL, delivered_tier = NULL, delivered_turn_id = NULL,
          delivered_after_effect_seq = NULL, delivered_before_request_seq = NULL
         WHERE msg_id = ? AND state = 'delivered'`,
      ).run(msgId).changes;
    }
    return released;
  }

  /**
   * The terminal state for a message no turn will ever carry: the node it was
   * routed to is finished, or failed at its attempt bound, so the promise a
   * `recorded` row makes cannot be kept. Only the rows this call transitions
   * are returned, so two sweepers do not both report the same message.
   */
  markMessagesUndeliverable(nodeId) {
    const claimed = [];
    for (const message of this.pendingMessages(nodeId)) {
      const result = this._stmt("UPDATE inbox SET state = 'undeliverable' WHERE msg_id = ? AND state = 'recorded'").run(
        message.msg_id,
      );
      if (result.changes > 0) claimed.push({ ...message, state: "undeliverable" });
    }
    return claimed;
  }

  messages(nodeId) {
    return nodeId
      ? this._stmt("SELECT * FROM inbox WHERE node_id = ? ORDER BY recorded_at, msg_id").all(nodeId)
      : this._stmt("SELECT * FROM inbox ORDER BY recorded_at, msg_id").all();
  }

  // ── leases, supervisors, locks ───────────────────────────────────────────

  nextEpoch() {
    const row = this._stmt("SELECT MAX(epoch) AS epoch FROM supervisors").get();
    return Number(row?.epoch ?? 0) + 1;
  }

  registerSupervisor({ pid, driver, childArgs, piVersion }) {
    const epoch = this.nextEpoch();
    this._stmt(
      "INSERT INTO supervisors (pid, epoch, started_at, heartbeat_at, state, driver, child_args, pi_version) VALUES (?, ?, ?, ?, 'live', ?, ?, ?)",
    ).run(pid, epoch, now(), now(), driver, JSON.stringify(childArgs ?? []), piVersion ?? null);
    return epoch;
  }

  heartbeatSupervisor(pid) {
    this._stmt("UPDATE supervisors SET heartbeat_at = ? WHERE pid = ?").run(now(), pid);
  }

  setSupervisorState(pid, state) {
    this._stmt("UPDATE supervisors SET state = ? WHERE pid = ?").run(state, pid);
  }

  supervisors() {
    return this._stmt("SELECT * FROM supervisors ORDER BY epoch").all();
  }

  /**
   * Take or renew this epoch's lease on one node.
   *
   * Exclusivity is the owner answering for the node, not a clock. A lease lives
   * as long as its owner keeps renewing it, and a predecessor's lease ends in
   * reconciliation, which asks whether that owner is still there before it
   * touches anything.
   *
   * There is no expiry here, and the stored column of that name is deliberately
   * neither read nor written: a wall-clock bound was measured into disrepute (one
   * legitimate tick ran 32.7s under write contention, so any TTL short enough to
   * name lapsed mid-turn, and a lapsed lease a second supervisor may claim puts
   * one node under two drivers). Reconciliation refuses to fence a live owner's
   * turn for the same reason: a clock cannot see whether a child is still
   * working. The column survives only so the build that shipped it can still
   * open the store - see the leases DDL.
   */
  acquireLease({ nodeId, ownerPid, epoch }) {
    const existing = this.liveLease(nodeId);
    if (existing && existing.epoch !== epoch) return null;
    const leaseId = `${nodeId}:${epoch}`;
    this._stmt(
      `INSERT INTO leases (lease_id, node_id, owner_pid, epoch, acquired_at, heartbeat_at, state)
       VALUES (?, ?, ?, ?, ?, ?, 'live')
       ON CONFLICT(lease_id) DO UPDATE SET heartbeat_at = excluded.heartbeat_at, state = 'live'`,
    ).run(leaseId, nodeId, ownerPid, epoch, now(), now());
    return this._stmt("SELECT * FROM leases WHERE lease_id = ?").get(leaseId);
  }

  liveLease(nodeId) {
    return (
      this._stmt("SELECT * FROM leases WHERE node_id = ? AND state = 'live' ORDER BY epoch DESC LIMIT 1").get(nodeId) ??
      null
    );
  }

  liveLeases() {
    return this._stmt("SELECT * FROM leases WHERE state = 'live' ORDER BY node_id").all();
  }

  releaseLease(nodeId, epoch) {
    this._stmt("UPDATE leases SET state = 'released', released_at = ? WHERE lease_id = ?").run(now(), `${nodeId}:${epoch}`);
  }

  expireLease(leaseId) {
    this._stmt("UPDATE leases SET state = 'expired', released_at = ? WHERE lease_id = ?").run(now(), leaseId);
  }

  acquireLock({ path, ownerNode, ownerEpoch }) {
    const held = this._stmt("SELECT * FROM locks WHERE path = ? AND released_at IS NULL").get(path);
    if (held && held.owner_node !== ownerNode) return null;
    this._stmt(
      `INSERT INTO locks (path, owner_node, owner_epoch, acquired_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET owner_node = excluded.owner_node, owner_epoch = excluded.owner_epoch,
         acquired_at = excluded.acquired_at, released_at = NULL`,
    ).run(path, ownerNode, ownerEpoch, now());
    return this._stmt("SELECT * FROM locks WHERE path = ?").get(path);
  }

  releaseLocks(ownerNode) {
    this._stmt("UPDATE locks SET released_at = ? WHERE owner_node = ? AND released_at IS NULL").run(now(), ownerNode);
  }

  locks() {
    return this._stmt("SELECT * FROM locks ORDER BY path").all();
  }
}
