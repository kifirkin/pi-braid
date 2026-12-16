/**
 * The fleet control channel's transport: the socket path for a root (falling
 * back to a short hashed name when the root is too deep for a unix socket),
 * the arrival probe timeout, the path identity check, and the one-request
 * client the supervisor's own probe and the commands share.
 */

import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveFleetRoot } from "./journal.mjs";

/**
 * Where the control socket lives.
 *
 * A unix socket path is capped (104 bytes on macOS, 108 on Linux), and a fleet
 * root can be deeper than that - a nested project, a scratch tree, a CI
 * workspace. The socket therefore falls back to a short hashed name in the
 * system temp directory, and both the supervisor and the commands derive the
 * same path from the root, so the channel does not depend on where the store
 * happens to sit. The chosen path is journalled as `control_socket`.
 */
export function controlSocketPath(root) {
  const absolute = resolveFleetRoot(root);
  const local = join(absolute, "control.sock");
  if (Buffer.byteLength(local) <= 100) return local;
  const hash = createHash("sha256").update(absolute).digest("hex").slice(0, 12);
  return join(tmpdir(), `pi-fleet-${hash}.sock`);
}

/**
 * How long the arrival probe waits for an answer before it treats the path as a
 * departed binder's leavings. A supervisor answers a ping in microseconds; the
 * wait is long enough that a busy tick is not mistaken for a dead channel.
 */
export const CONTROL_PROBE_MS = 1_000;

/**
 * The identity of whatever file sits at `path`: a unix socket's device and
 * inode are stable for the life of the file, and a rebind at the same path
 * creates a different inode. Used to answer "is the path still the one this
 * process bound?" from the filesystem rather than from memory of a name.
 *
 * Returns null when nothing is there, and throws when the question cannot be
 * answered at all: a caller that cannot tell must not delete.
 */
export function fileIdentity(path) {
  try {
    const stat = statSync(path);
    return { dev: stat.dev, ino: stat.ino };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * One request, one response line, over a unix socket path. Resolves `null` when
 * the path does not answer within the timeout: absent, refused, or silent. The
 * wire format lives with the server it speaks to, so the supervisor's own
 * arrival probe and the commands share one implementation.
 */
export function requestOnControlSocket(path, request, { timeoutMs = 10_000 } = {}) {
  return new Promise((resolveReply) => {
    const socket = connect(path);
    let buffer = "";
    const finish = (reply) => {
      socket.destroy();
      resolveReply(reply);
    };
    socket.setTimeout(timeoutMs, () => finish(null));
    socket.on("connect", () => socket.write(JSON.stringify(request) + "\n"));
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const index = buffer.indexOf("\n");
      if (index < 0) return;
      try {
        finish(JSON.parse(buffer.slice(0, index)));
      } catch {
        finish(null);
      }
    });
    socket.on("error", () => finish(null));
  });
}
