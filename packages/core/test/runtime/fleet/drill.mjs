/**
 * The fleet crash drill and its companions.
 *
 * One question decides the fleet: after a SIGKILL, is any completed effect
 * repeated, and is any node silently lost? Every arm here answers it with two
 * instruments that cannot be satisfied by editing each other - the world file
 * the node writes, and the journal the supervisor keeps.
 *
 * Arms:
 *   crash    kill the supervisor mid-turn, restart, compare (scripted driver by
 *            default; `--driver rpc` uses a real pi session and a real model)
 *   steer    measure where a Tier A steer lands inside a live turn, and that
 *            the tier is written when the child runs the text rather than when
 *            it acknowledges the request
 *   rss      resident set of the supervisor plus three open sessions
 *   nonstall one node parked on a question, the other two still turning
 *   nonote   a resumed turn whose recovery prompt carries no journal note, run
 *            against a real pi child and a model that re-issues the completed
 *            calls: the unguarded arm duplicates in the world, the guarded one
 *            does not
 *
 * With no arguments the scripted `crash` arms run, both the guarded and the
 * naive one; the others are opt-in because they cost a real model call and a
 * real wait.
 */

import { crashArm } from "./drill/crash-arm.mjs";
import { counts, killSpawned } from "./drill/harness.mjs";
import { nonstallArm, rssArm, steerArm } from "./drill/live-arms.mjs";
import { noNoteArm } from "./drill/nonote-arm.mjs";

// ── argv ────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = { _: [], arms: null };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      args._.push(token);
      continue;
    }
    const [key, inline] = token.slice(2).split("=");
    const value = inline ?? argv[++i];
    if (key === "arms") args.arms = (value ?? "").split(",").filter(Boolean);
    else args[key] = value ?? true;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("usage: drill.mjs [--driver scripted|rpc] [--arms crash,steer,rss,nonstall,nonote] [--guard on|off]");
    return;
  }
  const arms = args.arms ?? ["crash"];
  if (arms.includes("crash")) {
    await crashArm({ naive: false, driver: args.driver ?? "scripted" });
    await crashArm({ naive: true, driver: args.driver ?? "scripted" });
  }
  if (arms.includes("steer")) await steerArm();
  if (arms.includes("rss")) await rssArm();
  if (arms.includes("nonstall")) await nonstallArm();
  if (arms.includes("nonote")) await noNoteArm({ guard: args.guard !== "off" });
  const { passed, failed } = counts();
  console.log(`\nResults: ${passed} passed, ${failed} failed`);
  process.exitCode = failed > 0 ? 1 : 0;
}

main().catch((error) => {
  console.error(`drill: ${error.stack ?? error.message}`);
  killSpawned();
  process.exit(1);
});

process.on("exit", killSpawned);
