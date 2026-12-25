// Single-instance claim for the voice client. The pid file names the previous
// process, but a pid can be dead, reused by an unrelated process, or point at
// ourselves; signalling it without checking who it is could end anything.
// Verify the pid is alive and its command line is this client before SIGTERM,
// and leave a distinct skip log with the reason otherwise.
import { execFileSync } from "node:child_process";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";

export const CLIENT_BASENAME = "fish-realtime-voice.mjs";

/** Command line of a pid, from /proc on Linux or `ps` elsewhere. Empty when
 *  the process table cannot be read, which callers treat as unverifiable. */
export function readCommandLine(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8")
      .replace(/\0/g, " ")
      .trim();
  } catch {}
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function claimSingleInstance({
  pidFile,
  pid = process.pid,
  clientBasename = CLIENT_BASENAME,
  readCmdline = readCommandLine,
  alive = isAlive,
  signal: sendSignal = (target, sig) => process.kill(target, sig),
  log = () => {},
  readFile = (path) => readFileSync(path, "utf8"),
  writeFile = (path, text) => writeFileSync(path, text),
  unlinkFile = (path) => unlinkSync(path),
  onExit = (fn) => process.on("exit", fn),
} = {}) {
  try {
    const previous = Number(String(readFile(pidFile)).trim());
    if (Number.isFinite(previous) && previous > 0) {
      if (previous === pid) {
        log("stale_instance_skipped", { pid: previous, reason: "own_pid" });
      } else if (!alive(previous)) {
        log("stale_instance_skipped", { pid: previous, reason: "not_alive" });
      } else {
        const cmdline = String(readCmdline(previous) ?? "").trim();
        if (!cmdline) {
          log("stale_instance_skipped", {
            pid: previous,
            reason: "identity_unreadable",
          });
        } else if (!cmdline.includes(clientBasename)) {
          log("stale_instance_skipped", {
            pid: previous,
            reason: "identity_mismatch",
          });
        } else {
          try {
            sendSignal(previous, "SIGTERM");
            log("stale_instance_terminated", { pid: previous });
          } catch {
            log("stale_instance_skipped", {
              pid: previous,
              reason: "kill_failed",
            });
          }
        }
      }
    }
  } catch {}
  try {
    writeFile(pidFile, `${pid}\n`);
  } catch {}
  onExit(() => {
    try {
      if (Number(String(readFile(pidFile)).trim()) === pid) unlinkFile(pidFile);
    } catch {}
  });
}
