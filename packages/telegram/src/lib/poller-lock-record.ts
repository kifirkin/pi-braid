/**
 * Lock-record I/O and boot identity: read and atomically write the lock
 * record, and resolve the boot identity the acquisition rule judges liveness
 * against.
 */

import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import type {
  PollerLockInfo,
  PollerLockWriteFailure,
} from "./poller-lock-types.js";

/** Read the lock file; absent/corrupt/unreadable reads as "no holder". */
export function readPollerLock(path: string): PollerLockInfo | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as PollerLockInfo;
    if (Number.isFinite(parsed?.pid)) return parsed;
  } catch {
    // A file that does not parse names no holder.
  }
  return undefined;
}

/**
 * Live-pid probe. Signal-0 errors with EPERM when the pid exists but is not
 * ours to signal (still alive); ESRCH means the pid is gone. Meaningful only to
 * the boot that wrote the pid, which is why the acquisition rule gates it on
 * the instance identity.
 */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** Boot identity recorded when the kernel offers no readable name at all. */
const BOOT_IDENTITY_FALLBACK = "boot-unknown";

/** Injectable kernel probes for the boot identity. Each returns the raw text
 *  its source offers, or undefined when that source is unreadable here. */
export interface BootIdentityProbes {
  /** Contents of `/proc/sys/kernel/random/boot_id`, where procfs is mounted. */
  readProcBootId?: () => string | undefined;
  /** `sysctl -n <name>` on this host. */
  readSysctl?: (name: string) => string | undefined;
}

/** The Linux kernel's own name for the boot. Absent where procfs is not mounted
 *  in this namespace. */
function readProcBootIdFile(): string | undefined {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8");
  } catch {
    return undefined;
  }
}

/** One `sysctl -n <name>` read: undefined when the name does not exist on this
 *  platform or sysctl refuses. */
function runSysctl(name: string): string | undefined {
  try {
    return execFileSync("sysctl", ["-n", name], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }
}

/** A probe's answer names a boot only when it carries text: an empty read falls
 *  through to the next source. */
function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * The kernel's boot identity, in the order the kernel can be trusted to keep it.
 * `/proc/sys/kernel/random/boot_id` is written once per boot and is free where
 * procfs exists; `kern.bootsessionuuid` is darwin's name for the same fact.
 * `kern.boottime` is the wall clock minus uptime, so a clock step moves it and
 * two processes on one boot then compute different identities: it stays only as
 * the last resort, a documented degradation rather than the darwin default. The
 * recorded fallback covers a kernel that offers none of the three; two boots
 * that both fall back and share a hostname look identical, which the heartbeat
 * then has to cover.
 *
 * Probes are injected so a fixture can answer for two readings of one boot and
 * observe which source the identity took. The live path passes none and reads
 * this machine.
 */
export function readBootIdentity(probes: BootIdentityProbes = {}): string {
  const readProc = probes.readProcBootId ?? readProcBootIdFile;
  const sysctl = probes.readSysctl ?? runSysctl;
  const probe = (read: () => string | undefined): string | undefined => {
    try {
      return nonEmpty(read());
    } catch {
      // A probe that throws did not read its source.
      return undefined;
    }
  };
  const kernelId = probe(readProc);
  if (kernelId) return kernelId;
  const sessionUuid = probe(() => sysctl("kern.bootsessionuuid"));
  if (sessionUuid) return sessionUuid;
  const bootTime = probe(() => sysctl("kern.boottime"));
  if (bootTime) return bootTime;
  return BOOT_IDENTITY_FALLBACK;
}

let cachedInstanceId: string | undefined;

/**
 * Identity of the boot this process runs on: hostname plus the kernel's boot
 * id, so two boots, and a container's boot against its host's, never share
 * one. Memoized: the answer cannot change inside a process.
 */
export function resolveInstanceId(): string {
  cachedInstanceId ??= `${hostname()}:${readBootIdentity()}`;
  return cachedInstanceId;
}

/** What a refused write reports: the errno when the filesystem gave one, and a
 *  sentence that names the file. */
function describeWriteFailure(
  path: string,
  error: unknown,
): PollerLockWriteFailure {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const detail = error instanceof Error ? error.message : String(error);
  return {
    code: typeof code === "string" ? code : undefined,
    message: `could not write ${path}: ${detail}`,
  };
}

/**
 * Write the record whole or not at all: a staging file beside the target is
 * renamed over it, so a reader sees either the previous record or the new one.
 * A direct `writeFileSync` on the target truncates before it writes, which is
 * how a failed beat could erase the record that says who holds the channel.
 *
 * The failure is returned rather than thrown for the same reason it is
 * recorded: the callers are a timer, a start path and an exit hook, and none of
 * them may end the process over a file it could not write.
 */
export function writeLock(
  path: string,
  info: PollerLockInfo,
): PollerLockWriteFailure | undefined {
  const staging = `${path}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(staging, JSON.stringify(info));
    renameSync(staging, path);
    return undefined;
  } catch (error) {
    // A staging file that was created but not renamed is this process's to
    // remove; one that never existed fails this too. The record on disk is
    // untouched whether this succeeds or not.
    try {
      unlinkSync(staging);
    } catch {
      // Nothing staged to remove, or the same condition that refused the write.
    }
    return describeWriteFailure(path, error);
  }
}
