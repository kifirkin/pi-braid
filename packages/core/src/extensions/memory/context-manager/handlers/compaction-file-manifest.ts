// File-operation manifest for extension compaction results.
//
// pi-core's own compaction populates `details.readFiles` / `details.modifiedFiles`
// from the summarized messages so post-compaction consumers (the curator's
// instruction-file re-injection) know what the session read or changed. An
// extension compaction result bypasses that computation, so the same extraction
// runs here: `read` -> readFiles, `write`/`edit` -> modifiedFiles, a file that
// was both read and modified appears only in modifiedFiles, lists are sorted,
// and a prior compaction's details are carried forward so the manifest does not
// reset on every cut.

export interface CompactionFileDetails {
  readFiles: string[];
  modifiedFiles: string[];
}

interface FileOperationSets {
  read: Set<string>;
  written: Set<string>;
  edited: Set<string>;
}

function createOps(): FileOperationSets {
  return { read: new Set(), written: new Set(), edited: new Set() };
}

function addFileOp(toolName: unknown, args: unknown, ops: FileOperationSets): void {
  if (typeof toolName !== "string" || !args || typeof args !== "object") return;
  const path = (args as { path?: unknown }).path;
  if (typeof path !== "string" || path.length === 0) return;
  switch (toolName) {
    case "read":
      ops.read.add(path);
      break;
    case "write":
      ops.written.add(path);
      break;
    case "edit":
      ops.edited.add(path);
      break;
  }
}

function extractFromMessage(message: unknown, ops: FileOperationSets): void {
  if (!message || typeof message !== "object") return;
  const msg = message as {
    role?: unknown;
    content?: unknown;
    nestedCalls?: { calls?: unknown };
  };
  if (msg.role === "toolResult") {
    // Calls made from codemode scripts are recorded on the script's result.
    const calls = msg.nestedCalls?.calls;
    if (!Array.isArray(calls)) return;
    for (const call of calls) {
      if (!call || typeof call !== "object") continue;
      const c = call as { name?: unknown; arguments?: unknown };
      addFileOp(c.name, c.arguments, ops);
    }
    return;
  }
  if (msg.role !== "assistant" || !Array.isArray(msg.content)) return;
  for (const block of msg.content) {
    if (!block || typeof block !== "object") continue;
    const b = block as { type?: unknown; name?: unknown; arguments?: unknown };
    if (b.type !== "toolCall") continue;
    addFileOp(b.name, b.arguments, ops);
  }
}

function addDetails(details: unknown, ops: FileOperationSets): void {
  if (!details || typeof details !== "object") return;
  const d = details as { readFiles?: unknown; modifiedFiles?: unknown };
  if (Array.isArray(d.readFiles)) {
    for (const f of d.readFiles) if (typeof f === "string") ops.read.add(f);
  }
  if (Array.isArray(d.modifiedFiles)) {
    for (const f of d.modifiedFiles) if (typeof f === "string") ops.edited.add(f);
  }
}

function addFileOpSets(fileOps: unknown, ops: FileOperationSets): void {
  if (!fileOps || typeof fileOps !== "object") return;
  const f = fileOps as { read?: unknown; written?: unknown; edited?: unknown };
  const add = (source: unknown, target: Set<string>): void => {
    if (!source) return;
    if (source instanceof Set || Array.isArray(source)) {
      for (const item of source) if (typeof item === "string") target.add(item);
    }
  };
  add(f.read, ops.read);
  add(f.written, ops.written);
  add(f.edited, ops.edited);
}

/** Details of the most recent compaction entry on the branch, if any. */
function lastCompactionDetails(branch: unknown): unknown {
  if (!Array.isArray(branch)) return undefined;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (!entry || typeof entry !== "object") continue;
    const e = entry as { type?: unknown; details?: unknown };
    if (e.type === "compaction" && e.details && typeof e.details === "object") return e.details;
  }
  return undefined;
}

/**
 * Collect the file manifest a compaction result should carry.
 *
 * Sources, unioned as sets: prior compaction details (explicit
 * `options.previousDetails`, else the last compaction entry on `branch`),
 * optional prepared `fileOps` (pi-core's own extraction including split-turn
 * prefixes), tool calls in `spanMessages`, and tool calls in `extraMessages`
 * (e.g. split-turn `turnPrefixMessages`). Never throws on malformed input.
 */
export function collectCompactionFileDetails(
  branch: unknown,
  spanMessages: readonly unknown[] | undefined,
  options: {
    previousDetails?: unknown;
    extraMessages?: readonly unknown[];
    fileOps?: unknown;
  } = {},
): CompactionFileDetails {
  const ops = createOps();
  const prior =
    options.previousDetails !== undefined ? options.previousDetails : lastCompactionDetails(branch);
  addDetails(prior, ops);
  addFileOpSets(options.fileOps, ops);
  for (const message of spanMessages ?? []) extractFromMessage(message, ops);
  for (const message of options.extraMessages ?? []) extractFromMessage(message, ops);

  const modified = new Set([...ops.edited, ...ops.written]);
  const readFiles = [...ops.read].filter((f) => !modified.has(f)).sort();
  const modifiedFiles = [...modified].sort();
  return { readFiles, modifiedFiles };
}
