/**
 * The crash arm: kill the supervisor mid-turn, restart it, and compare the
 * world file with the journal (guarded and naive modes, scripted or rpc).
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { openJournal } from "../../../../scripts/fleet/journal.mjs";
import { groupIsAlive } from "../../../../scripts/fleet/procs.mjs";

import {
  MODEL,
  addScriptedNode,
  check,
  extensionPath,
  freshRoot,
  journalView,
  sleep,
  startSupervisor,
  waitFor,
  worldLines,
} from "./harness.mjs";

// ── arms ────────────────────────────────────────────────────────────────────

const CRASH_STEPS = [
  { op: "append", text: "effect-1" },
  { op: "append", text: "effect-2" },
  { op: "sleep", ms: 3_000 },
  { op: "done" },
];

/**
 * Kill the supervisor while a third tool call is in flight and two effects are
 * already recorded, then restart it. The guarded arm resumes from the journal;
 * the naive arm reopens the session and replays the turn.
 */
export async function crashArm({ naive = false, driver = "scripted" } = {}) {
  const label = `crash-${driver}-${naive ? "naive" : "guarded"}`;
  console.log(`\n== ${label} ==`);
  const root = freshRoot(label);
  const worldFile = join(root, "world.log");
  const charter = "Run the two recorded effects, then hold the turn open.";
  const nodeId = "n1-crash";

  if (driver === "scripted") {
    addScriptedNode(root, { nodeId, charter, steps: CRASH_STEPS, worldFile });
  } else {
    const journal = openJournal(root, { driver: "rpc" });
    try {
      const charterPath = join(root, `${nodeId}.charter.md`);
      writeFileSync(
        charterPath,
        [
          `Run exactly these three bash tool calls, one per call, in this order, and nothing else:`,
          `1) printf 'effect-1\\n' >> ${worldFile}`,
          `2) printf 'effect-2\\n' >> ${worldFile}`,
          `3) sleep 45`,
          `After the third command finishes, reply with the single line FLEET-DONE.`,
        ].join("\n"),
      );
      journal.addNode({ nodeId, parentId: null, projectRoot: root, charterPath, driver: "rpc" });
    } finally {
      journal.close();
    }
  }

  const supArgs = ["--driver", driver];
  if (driver === "rpc") {
    const extension = extensionPath();
    if (extension) supArgs.push("--extension", extension);
    supArgs.push("--model", MODEL);
  }
  let supervisor = startSupervisor(root, supArgs);

  // The kill window: two effects complete, the third call has started.
  const beforeKill = await waitFor(
    "two completed effects and one in flight",
    () => {
      const [view] = journalView(root);
      if (!view?.last) return null;
      const effects = view.effects;
      const completed = effects.filter((effect) => effect.state === "completed").length;
      const attempted = effects.filter((effect) => effect.state === "attempted").length;
      return completed >= 2 && attempted >= 1 ? view : null;
    },
    { timeoutMs: driver === "rpc" ? 180_000 : 20_000, intervalMs: driver === "rpc" ? 250 : 20 },
  );

  const sessionBefore = beforeKill.node.session_id;
  const turnBefore = beforeKill.last.turn_id;
  const effectsBefore = beforeKill.effects.map((effect) => ({
    seq: effect.seq,
    tool: effect.tool_name,
    state: effect.state,
    key: effect.idempotency_key,
  }));
  const worldBefore = worldLines(worldFile);
  const childBefore = beforeKill.last.child_pgid;

  process.kill(supervisor.pid, "SIGKILL");
  await new Promise((resolveExit) => supervisor.once("exit", resolveExit));
  console.log(`  killed supervisor pid ${supervisor.pid} at turn ${turnBefore} (effects ${JSON.stringify(effectsBefore)})`);
  if (driver === "scripted" && childBefore) {
    console.log(`  process group recorded for the turn: ${childBefore}`);
  }

  const restartArgs = [...supArgs];
  if (naive) restartArgs.push("--naive");
  supervisor = startSupervisor(root, restartArgs);

  await waitFor(
    "the node to settle after the restart",
    () => {
      const [view] = journalView(root);
      if (!view) return null;
      const turns = view.turns;
      const last = turns.at(-1);
      if (turns.length < 2) return null;
      if (last.state === "in_progress") return null;
      return view;
    },
    { timeoutMs: driver === "rpc" ? 240_000 : 30_000, intervalMs: 100 },
  );
  await sleep(300);

  const [after] = journalView(root);
  const worldAfter = worldLines(worldFile);
  const recoveryEffects = after.allEffects.filter((effect) => effect.turn_id !== turnBefore);
  const fenced = JSON.parse(
    (() => {
      const journal = openJournal(root, {});
      try {
        return journal.meta().fences ?? "[]";
      } finally {
        journal.close();
      }
    })(),
  );

  console.log(`  session before ${sessionBefore} / after ${after.node.session_id}`);
  console.log(`  turns ${after.turns.map((turn) => `${turn.turn_id}:${turn.kind}:${turn.state}`).join(" ")}`);
  console.log(`  effects per turn ${after.turns.map((turn) => `${turn.turn_id}[${after.allEffects.filter((effect) => effect.turn_id === turn.turn_id).map((effect) => `${effect.seq}:${effect.state}`).join(",")}]`).join(" ")}`);
  console.log(`  world before ${JSON.stringify(worldBefore)} after ${JSON.stringify(worldAfter)}`);
  console.log(
    `  effects after the restart: ${
      recoveryEffects.map((effect) => `seq ${effect.seq} ${effect.tool_name} ${effect.state}: ${String(effect.args_json).slice(0, 120)}`).join(" | ") || "(none)"
    }`,
  );
  if (fenced.length > 0) console.log(`  fences ${JSON.stringify(fenced)}`);

  const completedAfter = after.allEffects.filter((effect) => effect.state === "completed");
  const duplicateWorld = worldAfter.length !== new Set(worldAfter).size;

  const interruptedCompleted = completedAfter.filter((effect) => effect.turn_id === turnBefore);
  const repeatedArguments = completedAfter
    .filter((effect) => effect.turn_id !== turnBefore)
    .filter((effect) =>
      interruptedCompleted.some((original) => original.args_json === effect.args_json && original.tool_name === effect.tool_name),
    );

  if (naive) {
    // The control arm. With the scripted driver the replay is deterministic:
    // the same instruction produces the same effects, so duplication shows up
    // in both instruments. With a real model the reopened session's own
    // history is a second guard the naive path does not remove, so what the
    // model does is measured and reported rather than assumed.
    if (driver === "scripted") {
      check(`${label}: the naive replay duplicates an effect in the world`, duplicateWorld, `world lines ${worldAfter.length}`);
      check(
        `${label}: the naive replay leaves more than the two original effects recorded`,
        completedAfter.length > 2,
        `completed rows ${completedAfter.length}`,
      );
    } else {
      check(
        `${label}: the naive path really did re-send the interrupted turn`,
        after.turns.some((turn) => turn.kind === "naive-replay"),
        after.turns.map((turn) => turn.kind).join(","),
      );
      console.log(
        `  control observation: a real model ${duplicateWorld ? "DID repeat an effect" : "did not repeat an effect"} after the naive re-prompt (world lines ${worldAfter.length})`,
      );
      const agrees = duplicateWorld === (repeatedArguments.length > 0);
      check(
        `${label}: the world file agrees with the journal about repetition`,
        agrees,
        `duplicateWorld ${duplicateWorld}, repeated arguments ${repeatedArguments.length}`,
      );
    }
  } else {
    check(`${label}: no completed effect is repeated in the world`, !duplicateWorld, `world lines ${worldAfter.length}`);
    check(
      `${label}: the interrupted turn still records exactly its two completed effects`,
      interruptedCompleted.length === 2,
      `completed rows ${interruptedCompleted.length}`,
    );
    check(
      `${label}: no later turn repeats a recorded effect's arguments`,
      repeatedArguments.length === 0,
      repeatedArguments.map((effect) => String(effect.args_json).slice(0, 60)).join(" | ") || "none",
    );
    check(`${label}: the node's session id is unchanged`, sessionBefore === after.node.session_id, `${sessionBefore}`);
    check(`${label}: the node is not lost`, after.turns.length >= 2 && after.node.state !== "waiting_on_child", after.node.state);
    check(
      `${label}: the interrupted turn recorded its in-flight effect as unknown`,
      after.allEffects.some((effect) => effect.turn_id === turnBefore && effect.state === "unknown"),
      after.allEffects.filter((effect) => effect.turn_id === turnBefore).map((effect) => effect.state).join(","),
    );
    if (driver === "scripted") {
      check(`${label}: the orphan group is gone`, childBefore ? !groupIsAlive(childBefore) : true, `pgid ${childBefore ?? "-"}`);
    } else {
      check(
        `${label}: the dead predecessor's child was fenced`,
        fenced.length > 0 && fenced.every((fence) => fence.aliveAfter === false),
        JSON.stringify(fenced.map((fence) => ({ pgid: fence.pgid, killed: fence.killed, aliveAfter: fence.aliveAfter }))),
      );
    }
  }

  supervisor.kill("SIGTERM");
  await new Promise((resolveExit) => supervisor.once("exit", resolveExit));
  return { root, worldAfter, effectsBefore, sessionBefore };
}
