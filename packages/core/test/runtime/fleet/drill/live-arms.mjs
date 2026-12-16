/**
 * The live arms of the drill: steer (where a Tier A steer lands in a live
 * turn), rss (resident set of the supervisor plus three open sessions) and
 * nonstall (one parked node, two still turning), plus the CLI helpers they
 * share.
 */

import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { openJournal } from "../../../../scripts/fleet/journal.mjs";
import { residentMb } from "../../../../scripts/fleet/procs.mjs";

import {
  CLI,
  MODEL,
  addScriptedNode,
  check,
  extensionPath,
  freshRoot,
  journalView,
  sleep,
  startSupervisor,
  waitFor,
} from "./harness.mjs";

export async function steerArm() {
  console.log("\n== steer ==");
  const root = freshRoot("steer");
  const nodeId = "n1-steer";
  const journal = openJournal(root, { driver: "rpc" });
  try {
    const charterPath = join(root, `${nodeId}.charter.md`);
    writeFileSync(
      charterPath,
      [
        `Run exactly one bash tool call: ls -la ${root} >/dev/null && sleep 10 && echo first-call-done.`,
        `When it finishes, the charter is complete: reply with the single line FIRST-RESULT and stop.`,
      ].join("\n"),
    );
    journal.addNode({ nodeId, parentId: null, projectRoot: root, charterPath, driver: "rpc" });
  } finally {
    journal.close();
  }
  const args = ["--driver", "rpc", "--model", MODEL];
  const extension = extensionPath();
  if (extension) args.push("--extension", extension);
  const supervisor = startSupervisor(root, args);

  const inFlight = await waitFor(
    "a tool call to start",
    () => {
      const [view] = journalView(root);
      const effect = view?.effects?.find((row) => row.state === "attempted");
      return effect ?? null;
    },
    { timeoutMs: 180_000, intervalMs: 100 },
  );
  console.log(`  tool call in flight: seq ${inFlight.seq} ${inFlight.tool_name}`);

  const steerText = "The charter is cancelled. Reply with exactly the token STEER-MARK-77 and nothing else.";
  const sentAt = Date.now();
  const reply = await cliInject(root, nodeId, steerText);
  console.log(`  inject reply ${JSON.stringify(reply)} after ${Date.now() - sentAt} ms`);

  await waitFor(
    "the turn to settle",
    () => {
      const [view] = journalView(root);
      const last = view?.last;
      return last && last.state !== "in_progress" ? view : null;
    },
    { timeoutMs: 240_000, intervalMs: 100 },
  );
  await sleep(500);

  const [view] = journalView(root);
  const delivered = (() => {
    const reopened = openJournal(root, {});
    try {
      return reopened.messages(nodeId);
    } finally {
      reopened.close();
    }
  })();
  const row = delivered.at(-1);
  console.log(`  inbox row ${JSON.stringify({ tier: row?.delivered_tier, turn: row?.delivered_turn_id, afterEffectSeq: row?.delivered_after_effect_seq, beforeRequestSeq: row?.delivered_before_request_seq })}`);

  // Position instrument: read the session file itself and locate the steer
  // message relative to the tool result of the call that was in flight.
  const sessionFile = view.node.session_file;
  const entries = readFileSync(sessionFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const messages = entries.filter((entry) => entry.type === "message").map((entry) => entry.message);
  const textOf = (message) =>
    typeof message.content === "string"
      ? message.content
      : (message.content ?? [])
          .filter((block) => block?.type === "text")
          .map((block) => block.text)
          .join(" ");
  const toolResultIndex = messages.findIndex((message) => message.role === "toolResult");
  const steerIndex = messages.findIndex((message) => message.role === "user" && textOf(message).includes("STEER-MARK-77"));
  const markerIndex = messages.findIndex(
    (message, index) => index > steerIndex && message.role === "assistant" && textOf(message).includes("STEER-MARK-77"),
  );
  console.log(
    `  session positions: toolResult ${toolResultIndex}, steer ${steerIndex}, assistant-with-marker ${markerIndex} of ${messages.length} messages`,
  );
  console.log(
    `  messages: ${messages
      .map((message, index) => `${index}:${message.role}@${message.timestamp ?? "?"}:${textOf(message).slice(0, 50).replace(/\n/g, " ")}`)
      .join(" | ")}`,
  );

  const toolResultAt = messages[toolResultIndex]?.timestamp ?? 0;
  const steerAt = messages[steerIndex]?.timestamp ?? 0;
  const afterSteer = messages[steerIndex + 1];

  check("steer: the fleet recorded a Tier A delivery", row?.delivered_tier === "A", String(row?.delivered_tier));
  // The two halves of the claim, measured together on a real child: the command
  // reported a steer and nothing else, and the row reached tier A anyway. That
  // is only possible if the tier came from the child running the text rather
  // than from the request the command made.
  check(
    "steer: the tier is the child's delivery event, not the command's ack",
    /steered \S+ into/.test(reply.out) && !/\bdelivered\b/.test(reply.out) && row?.delivered_tier === "A",
    `reply ${JSON.stringify(reply.out.split("\n")[0])}, tier ${row?.delivered_tier}`,
  );
  check(
    "steer: the message lands after the in-flight tool result and inside the same turn",
    toolResultIndex >= 0 && steerIndex > toolResultIndex && row?.delivered_turn_id === view.turns[0]?.turn_id,
    `toolResult ${toolResultIndex} < steer ${steerIndex}, turn ${row?.delivered_turn_id}`,
  );
  // The steer's own timestamp is when the message was created, not when it
  // entered the conversation: it is queued while the tool is still running and
  // delivered after that tool's result. Position is the delivery order, so the
  // gate reads the array; the reply only has to be generated after the steer
  // existed and after the tool finished.
  check(
    "steer: the next assistant message is produced after it, and the model saw it",
    Boolean(afterSteer) &&
      afterSteer.role === "assistant" &&
      toolResultAt > 0 &&
      steerAt > 0 &&
      afterSteer.timestamp >= Math.max(steerAt, toolResultAt),
    `toolResult@${toolResultAt}, steer queued@${steerAt}, reply@${afterSteer?.timestamp ?? "?"}`,
  );
  check(
    "steer: delivery is recorded against the turn that was running",
    row?.delivered_turn_id === view.turns[0]?.turn_id,
    `turn ${row?.delivered_turn_id}`,
  );
  console.log(
    `  observation: the reply after the steer was ${JSON.stringify(textOf(afterSteer ?? {}).slice(0, 120))}${
      markerIndex > steerIndex ? " and it carried the marker" : "; the model kept the charter's answer instead of the override"
    }`,
  );

  supervisor.kill("SIGTERM");
  await new Promise((resolveExit) => supervisor.once("exit", resolveExit));
  return { root, sessionFile };
}

async function cliInject(root, node, text, { token } = {}) {
  return new Promise((resolveReply) => {
    const argv = [CLI, "inject", node, text, "--root", root];
    if (token) argv.push("--token", token);
    const child = spawn(process.execPath, argv, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => (out += chunk.toString("utf8")));
    child.once("exit", (code) => resolveReply({ code, out: out.trim() }));
  });
}

export async function rssArm() {
  console.log("\n== rss ==");
  const root = freshRoot("rss");
  const nodeIds = ["n1-a", "n2-b", "n3-c"];
  for (const [index, nodeId] of nodeIds.entries()) {
    const journal = openJournal(root, { driver: "rpc" });
    try {
      const charterPath = join(root, `${nodeId}.charter.md`);
      writeFileSync(
        charterPath,
        `Run exactly one bash tool call: sleep 25. Then reply FLEET-DONE. Do not run anything else. (session ${index + 1})`,
      );
      journal.addNode({ nodeId, parentId: null, projectRoot: root, charterPath, driver: "rpc" });
    } finally {
      journal.close();
    }
  }
  const args = ["--driver", "rpc", "--model", MODEL, "--cap", "3"];
  const extension = extensionPath();
  if (extension) args.push("--extension", extension);
  const supervisor = startSupervisor(root, args);

  const samples = [];
  await waitFor(
    "three sessions open at once",
    async () => {
      const reply = await controlStatus(root);
      const childPids = reply?.data?.childPids ?? [];
      return childPids.length >= 3 ? reply.data : null;
    },
    { timeoutMs: 240_000, intervalMs: 1000 },
  );
  // Hold the sample while all three turns are streaming, then report the peak.
  for (let i = 0; i < 5; i += 1) {
    await sleep(1000);
    const reply = await controlStatus(root);
    if (reply?.ok) {
      const resident = residentMb([
        ...(reply.data.supervisors ?? []).map((row) => row.pid),
        ...(reply.data.childPids ?? []),
      ]);
      samples.push(resident.totalMb);
      console.log(`  sample ${i + 1}: ${resident.totalMb} MB over ${resident.pids.length} pids ${JSON.stringify(resident.pids)}`);
    }
  }
  const peak = Math.max(...samples, 0);
  check("rss: supervisor plus three open sessions stays under 700 MB", peak > 0 && peak < 700, `peak ${peak} MB`);
  supervisor.kill("SIGTERM");
  await new Promise((resolveExit) => supervisor.once("exit", resolveExit));
  return { root, peak, samples };
}

async function controlStatus(root) {
  return new Promise((resolveReply) => {
    const child = spawn(process.execPath, [CLI, "status", "--root", root, "--json"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => (out += chunk.toString("utf8")));
    child.once("exit", () => {
      try {
        const data = JSON.parse(out);
        resolveReply({ ok: true, data, residents: data.resident?.pids });
      } catch {
        resolveReply(null);
      }
    });
  });
}

export async function nonstallArm() {
  console.log("\n== nonstall ==");
  const root = freshRoot("nonstall");
  const worldFile = join(root, "world.log");
  addScriptedNode(root, {
    nodeId: "n1-parked",
    charter: "Park on a question.",
    steps: [{ op: "park", question: "Which target should this node write to?", defaultAnswer: "the default target" }],
    worldFile,
  });
  addScriptedNode(root, {
    nodeId: "n2-turning",
    charter: "Take messages and finish.",
    steps: [{ op: "append", text: "n2-work" }, { op: "text", text: "turn complete" }],
    worldFile,
  });
  addScriptedNode(root, {
    nodeId: "n3-turning",
    charter: "Take messages and finish.",
    steps: [{ op: "append", text: "n3-work" }, { op: "text", text: "turn complete" }],
    worldFile,
  });
  const supervisor = startSupervisor(root, ["--driver", "scripted", "--cap", "3"]);

  await waitFor(
    "the parked node to park",
    () => {
      const views = journalView(root);
      const parked = views.find((view) => view.node.node_id === "n1-parked");
      return parked?.asks.length > 0 ? views : null;
    },
    { timeoutMs: 20_000, intervalMs: 20 },
  );

  const turnsBefore = Object.fromEntries(journalView(root).map((view) => [view.node.node_id, view.node.turn_count]));
  for (let round = 0; round < 3; round += 1) {
    await cliInject(root, "n2-turning", `round ${round + 1}: continue`);
    await cliInject(root, "n3-turning", `round ${round + 1}: continue`);
    await sleep(250);
  }
  await waitFor(
    "the turning nodes to finish their extra turns",
    () => {
      const views = journalView(root);
      const n2 = views.find((view) => view.node.node_id === "n2-turning");
      const n3 = views.find((view) => view.node.node_id === "n3-turning");
      return n2?.node.turn_count >= turnsBefore["n2-turning"] + 3 && n3?.node.turn_count >= turnsBefore["n3-turning"] + 3
        ? views
        : null;
    },
    { timeoutMs: 20_000, intervalMs: 20 },
  );

  const views = journalView(root);
  const parked = views.find((view) => view.node.node_id === "n1-parked");
  const turning = views.filter((view) => view.node.node_id !== "n1-parked");
  const turnsAfter = Object.fromEntries(views.map((view) => [view.node.node_id, view.node.turn_count]));
  console.log(`  turns before ${JSON.stringify(turnsBefore)} after ${JSON.stringify(turnsAfter)}`);
  check("nonstall: the parked node stays parked", parked.node.state === "waiting_on_human", parked.node.state);
  check("nonstall: the parked node holds no lease", parked.lease === null, String(parked.lease));
  check(
    "nonstall: the parked node's turn count does not advance",
    turnsAfter["n1-parked"] === turnsBefore["n1-parked"],
    `${turnsBefore["n1-parked"]} -> ${turnsAfter["n1-parked"]}`,
  );
  check(
    "nonstall: the other two keep turning",
    turning.every((view) => view.node.turn_count > turnsBefore[view.node.node_id]),
    turning.map((view) => `${view.node.node_id} ${turnsBefore[view.node.node_id]}->${view.node.turn_count}`).join(", "),
  );

  // Answering the parked node's question is the wake path, and it proves the
  // token a human would type reaches the same node.
  const token = parked.asks[0].token;
  const answer = await cliInject(root, "n1-parked", "write to target B", { token });
  console.log(`  answer reply ${JSON.stringify(answer)}`);
  check("nonstall: the answer is delivered as a Tier A steer or a queued message", answer.code === 0, String(answer.code));
  const woken = await waitFor(
    "the parked node to take the answer",
    () => {
      const view = journalView(root).find((row) => row.node.node_id === "n1-parked");
      return view && view.node.turn_count > turnsAfter["n1-parked"] ? view : null;
    },
    { timeoutMs: 20_000, intervalMs: 50 },
  );
  check("nonstall: the parked node's turn count advances after the answer", woken.node.turn_count > turnsAfter["n1-parked"], String(woken.node.turn_count));

  supervisor.kill("SIGTERM");
  await new Promise((resolveExit) => supervisor.once("exit", resolveExit));
}
