/**
 * The supervisor's driving half: child flags, driver construction, the turn
 * prompt and its journal records, the driver event fold, waiting for settle
 * and settling the turn.
 *
 * `SupervisorDrive` extends SupervisorMaintenance; supervisor.mjs completes
 * the class with the control channel, stop, status and the entry point.
 */

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { replayPolicy } from "./journal.mjs";
import { createRpcDriver, GUARD_EXTENSION, guardEnvironment } from "./driver-rpc.mjs";
import { createScriptedDriver } from "./driver-scripted.mjs";
import { SupervisorMaintenance } from "./supervisor-maintenance.mjs";
import {
  assistantText,
  carriedBy,
  charterPrompt,
  childStderrReport,
  isDone,
  messagePrompt,
  parseAsk,
  recoveryPrompt,
} from "./supervisor-prompts.mjs";

export const CHILD_FLAGS = [
  "--mode",
  "rpc",
  "--no-mcp",
  "--no-context-files",
  "--no-extensions",
  "--no-skills",
  "--no-prompt-templates",
  "--thinking",
  "off",
];

export class SupervisorDrive extends SupervisorMaintenance {
  createDriver(node, turnId) {
    const config = JSON.parse(node.driver_config || "{}");
    const sessionId = node.session_id ?? `fleet-${node.node_id}-${randomBytes(3).toString("hex")}`;
    if (node.driver === "scripted") {
      return createScriptedDriver({
        steps: config.steps ?? [],
        worldFile: config.worldFile ?? join(this.root, "world.log"),
        sessionId,
        sessionFile: node.session_file ?? join(this.root, "sessions", `${sessionId}.jsonl`),
      });
    }
    return createRpcDriver({
      piBin: this.options.piBin,
      cwd: node.project_root,
      sessionId,
      sessionDir: join(this.root, "sessions"),
      model: this.options.model,
      extensions: this.options.extensions,
      guardExtension: GUARD_EXTENSION,
      env: guardEnvironment({ root: this.root, nodeId: node.node_id, turnId }),
      extraArgs: this.options.extraArgs,
      fullDiscovery: this.options.fullDiscovery,
      thinking: this.options.thinking,
    });
  }

  async driveNode(node, kind) {
    const lease = this.journal.acquireLease({
      nodeId: node.node_id,
      ownerPid: process.pid,
      epoch: this.epoch,
    });
    if (!lease) return;
    const ctx = {
      nodeId: node.node_id,
      turnId: null,
      driver: null,
      kind,
      toolEnds: 0,
      requestSeq: 0,
      effectSeq: 0,
      usage: { input: 0, output: 0 },
      settled: false,
      settleResolve: null,
      finalText: "",
      lastAssistantText: "",
      error: null,
      startedAt: Date.now(),
      // What this turn's prompt carries, and what was steered into it. Both are
      // decided by the turn itself; the settle gate retires exactly these.
      carried: [],
      steeredIds: [],
    };
    ctx.settlePromise = new Promise((resolveSettle) => {
      ctx.settleResolve = resolveSettle;
    });
    this.active.set(node.node_id, ctx);
    try {
      const refusal = this.journal.budgetRefusal(node.project_root, node.node_id);
      if (refusal) {
        this.journal.setNodeState(node.node_id, "failed", { done_reason: `budget: ${refusal}` });
        return;
      }
      const pending = this.journal.pendingMessages(node.node_id);
      // What the prompt is built with. The queue arm is the only caller that
      // passes none while messages are waiting, and it does so to build the
      // prompt the old carrier could not tell from a delivery: the body present
      // in the text, and no section that put it there.
      const queued = this.options.queueSection === false ? [] : pending;
      const turns = this.journal.turnsFor(node.node_id);
      const interrupted = turns.at(-1)?.state === "interrupted" ? turns.at(-1) : null;
      let built;
      let promptKind = kind;
      if (kind === "recovery" && interrupted) {
        built = recoveryPrompt({
          node,
          interruptedTurn: interrupted,
          completed: this.journal.settledEffects(interrupted.turn_id),
          unknown: this.journal
            .effects(interrupted.turn_id)
            .filter((effect) => effect.state === "unknown" || effect.state === "attempted"),
          pending: queued,
          // In-process only, and no command-line flag maps to it: the
          // note-removal arm is the single caller that turns the note off.
          note: this.options.recoveryNote !== false,
        });
      } else if (kind === "message") {
        built = messagePrompt(queued);
      } else {
        built = charterPrompt(node, this._charter(node), queued);
        if (kind === "naive") promptKind = "naive-replay";
      }
      const prompt = built.prompt;
      // The messages this turn carried, from the section the builder appended
      // and the text that holds it - never from a search of the finished prompt
      // for a body. A charter that repeats an operator instruction is not a
      // delivery of the message that happens to say the same thing: the row
      // keeps waiting, and the next turn that carries it retires it.
      ctx.carried = carriedBy(prompt, built.section);
      this.journal.setNodeState(node.node_id, "waiting_on_child");
      const turnId = this.journal.beginTurn(node.node_id, {
        kind: promptKind,
        promptText: prompt,
        sessionId: node.session_id,
        supervisorEpoch: this.epoch,
      });
      ctx.turnId = turnId;
      for (const msgId of ctx.carried) {
        this.journal.markMessageDelivered(msgId, {
          tier: "B",
          turnId,
          afterEffectSeq: 0,
          beforeRequestSeq: 0,
        });
      }
      const driver = this.createDriver(node, turnId);
      ctx.driver = driver;
      driver.onEvent((event) => this._onDriverEvent(ctx, event));
      const { sessionId, sessionFile } = await driver.start();
      ctx.sessionId = sessionId;
      this.journal.setNodeSession(node.node_id, { sessionId, sessionFile });
      if (driver.pid) this.journal.setTurnChild(turnId, { pid: driver.pid, pgid: driver.pgid });
      await driver.prompt(prompt);
      await this._waitForSettle(ctx);
      await this._settleTurn(node, ctx);
    } catch (error) {
      ctx.error = error.message;
      if (ctx.turnId) {
        this.journal.markUnknownEffects(ctx.turnId);
        this.journal.endTurn(ctx.turnId, { state: "failed", ...this._usage(ctx) });
        // The prompt went out and the turn did not finish it, so its messages
        // are queued again rather than left in a `delivered` row nothing will
        // ever read.
        this.journal.releaseMessages([...ctx.carried, ...ctx.steeredIds]);
        this.journal.bumpAttempt(node.node_id);
      }
      this.journal.setNodeState(node.node_id, "failed", { done_reason: `turn failed: ${error.message}` });
      this.log(`fleet: node ${node.node_id} turn failed: ${error.message}`);
    } finally {
      if (ctx.driver) await ctx.driver.stop().catch(() => {});
      // After the child is gone, so stderr written on the way out is included.
      const report = childStderrReport(ctx.driver?.stderr);
      if (report) {
        this.log(
          `fleet: node ${node.node_id} turn ${ctx.turnId ?? "-"} child stderr ${report.chars} chars: ${report.shown}`,
        );
      }
      this.journal.releaseLease(node.node_id, this.epoch);
      this.active.delete(node.node_id);
    }
  }

  _charter(node) {
    try {
      return readFileSync(node.charter_path, "utf8");
    } catch (error) {
      return `(charter unreadable at ${node.charter_path}: ${error.code ?? error.message})`;
    }
  }

  _usage(ctx) {
    return {
      tokensIn: ctx.usage.input,
      tokensOut: ctx.usage.output,
      spendUsd: 0,
    };
  }

  _onDriverEvent(ctx, event) {
    if (!ctx.turnId) return;
    switch (event.type) {
      case "tool_start":
        ctx.effectSeq += 1;
        this.journal.effectAttempted({
          turnId: ctx.turnId,
          nodeId: ctx.nodeId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
          replay: replayPolicy(event.toolName),
          seq: ctx.effectSeq,
        });
        break;
      case "tool_end":
        ctx.toolEnds += 1;
        this.journal.effectSettled({
          turnId: ctx.turnId,
          toolCallId: event.toolCallId,
          result: event.result,
          isError: event.isError,
        });
        break;
      case "model_request":
        ctx.requestSeq = this.journal.recordModelRequest(ctx.turnId, {
          messageCount: event.messageCount,
          toolCount: event.toolCount,
        });
        break;
      case "message_end":
        if (event.role === "assistant") {
          ctx.lastAssistantText = assistantText(event.message);
          const usage = event.message?.usage;
          if (usage) {
            ctx.usage.input += Number(usage.input ?? 0);
            ctx.usage.output += Number(usage.output ?? 0);
          }
        }
        break;
      case "final_text":
        ctx.finalText = event.text;
        ctx.settled = true;
        ctx.settleResolve?.();
        break;
      case "steer_delivered": {
        // The only delivery this fleet can testify to: the child ran the text it
        // was given, in this turn. Rows are matched by the body the child
        // carried, so a delivery cannot be charged to a message that was never
        // run. Every message is recorded before the steer is requested, which
        // is what makes an event that arrives before the ack findable.
        const waiting = this.journal.pendingMessages(ctx.nodeId);
        if (event.text == null) {
          // A driver that cannot name the body leaves the oldest waiting row as
          // the only honest candidate; saying so is better than a silent guess.
          this.log(`fleet: node ${ctx.nodeId} reported a steer with no body; the oldest waiting message is charged with it`);
        }
        const matched = event.text == null ? waiting.slice(0, 1) : waiting.filter((message) => message.body === event.text);
        if (event.text != null && matched.length === 0) {
          this.log(`fleet: node ${ctx.nodeId} ran a steered message no queued row carried, so no row is marked delivered`);
        }
        for (const message of matched) {
          this.journal.markMessageDelivered(message.msg_id, {
            tier: "A",
            turnId: ctx.turnId,
            afterEffectSeq: event.afterEffectSeq,
            beforeRequestSeq: ctx.requestSeq,
          });
          if (!ctx.steeredIds.includes(message.msg_id)) ctx.steeredIds.push(message.msg_id);
        }
        break;
      }
      case "settled":
        ctx.finalText = ctx.finalText || ctx.lastAssistantText;
        ctx.settled = true;
        ctx.settleResolve?.();
        break;
      default:
        break;
    }
  }

  async _waitForSettle(ctx) {
    const deadline = Date.now() + this.options.turnTimeoutMs;
    while (!ctx.settled) {
      if (Date.now() > deadline) throw new Error(`turn exceeded ${this.options.turnTimeoutMs} ms`);
      if (ctx.driver?.exit) {
        const exited = await Promise.race([ctx.driver.exit.then(() => true), new Promise((resolveWait) => setTimeout(() => resolveWait(false), 50))]);
        if (exited && !ctx.settled) throw new Error("driver exited before settling");
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
  }

  async _settleTurn(node, ctx) {
    const text = ctx.finalText || ctx.lastAssistantText;
    const ask = parseAsk(text);
    let turnState = "settled";
    let nodeState = "settled";
    let doneReason = null;
    if (ask) {
      const token = `ask-${randomBytes(6).toString("hex")}`;
      this.journal.recordAsk({
        token,
        nodeId: node.node_id,
        turnId: ctx.turnId,
        priority: ask.priority,
        question: ask.question,
        defaultAnswer: ask.defaultAnswer,
        deadlineAt: Date.now() + this.options.askTtlMs,
      });
      turnState = "parked";
      nodeState = "waiting_on_human";
      doneReason = `parked on ${token}`;
      this.log(`fleet: node ${node.node_id} parked on ${token}: ${ask.question}`);
    } else if (isDone(text)) {
      turnState = "done";
      nodeState = "done";
      doneReason = "charter reported done";
    }
    this.journal.endTurn(ctx.turnId, { state: turnState, ...this._usage(ctx), sessionId: ctx.sessionId });
    this.journal.addNodeUsage(node.node_id, {
      tokensIn: this._usage(ctx).tokensIn,
      tokensOut: this._usage(ctx).tokensOut,
      projectRoot: node.project_root,
    });
    // Only what this turn's prompt carried is retired. A message whose body was
    // not in the prompt keeps the state that makes the next turn pick it up,
    // which is what makes `consumed` a record of what a model read.
    this.journal.consumeMessages([...ctx.carried, ...ctx.steeredIds]);
    this.journal.setNodeState(node.node_id, nodeState, doneReason ? { done_reason: doneReason } : {});
    this.log(
      `fleet: node ${node.node_id} turn ${ctx.turnId} ${turnState} effects=${this.journal.effects(ctx.turnId).length} requests=${ctx.requestSeq}`,
    );
  }
}
