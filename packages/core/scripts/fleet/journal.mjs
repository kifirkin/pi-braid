/**
 * fleet journal: the single SQLite file a fleet supervisor and its nodes
 * resume from, and the discovery record that says which file is the fleet's.
 *
 * The design constrains what a crash must survive; each of those constraints
 * is a field here, and `FLEET_JOURNAL_FIELDS` names the field-to-column
 * mapping next to the failure it prevents. Tests read that export and derive
 * the schema census from it, so a column dropped from the DDL fails a test
 * without anyone editing a second list.
 *
 * Two invariants the DDL enforces rather than documents:
 *
 *   - An effect is recorded at `tool_execution_start`, before the tool runs,
 *     and settled at `tool_execution_end`. `attempted` without an end is the
 *     only legal state a crash can leave, and it is what makes an unknown
 *     effect visible to the next turn.
 *   - Effect identity is `(turn_id, tool_call_id)`, so a resumed turn can
 *     never write a second row for a call it already recorded.
 *
 * Every write is synchronous and durable (`journal_mode = WAL`,
 * `synchronous = FULL`): a journal that can lose its last record across a
 * power cut is not the durable half of anything.
 */

import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { Journal } from "./journal-coordination.mjs";
import {
  BUSY_TIMEOUT_MS,
  DDL,
  readStoredSchemaVersion,
  relaxLeaseExpiry,
  SCHEMA_VERSION,
} from "./journal-schema.mjs";
import { journalPath, now, resolveFleetRoot } from "./journal-store.mjs";

export { BUSY_TIMEOUT_MS, FLEET_JOURNAL_FIELDS, JOURNAL_FILE, SCHEMA_VERSION } from "./journal-schema.mjs";
export { effectKey, journalPath, replayPolicy, resolveFleetRoot } from "./journal-store.mjs";
export { Journal } from "./journal-coordination.mjs";

/**
 * The fleet's only way in to SQLite, and the answer to what its import costs.
 *
 * `node:sqlite` says it is experimental on stderr, once per process, at the moment
 * it is imported: true of every 24 release up to 24.14, and no longer true from
 * 24.15, where the module became a release candidate and the warning stopped
 * (measured: 24.0.0 and 24.14.0 warn, 24.15.0 and 24.22.1 are silent). The floor
 * `engines` declares is 24.0.0, so without this block a user on the floor meets a
 * warning nobody documented, and every command that asserts an empty stderr - the
 * fleet's own arms among them - fails on a healthy run. Once Node's whole supported
 * line is past 24.15 this block answers nothing and can be deleted with its test.
 *
 * Every process that opens a journal pays it: the four commands, the supervisor
 * they start, the drivers, and the guard extension. One import, answered once, is
 * why they do not each need their own handling - `DatabaseSync` is re-exported for
 * the guard rather than imported there a second time.
 *
 * The answer is matched on the warning's own type and text, and it lasts for the
 * length of that import only: the original emitter is restored in `finally`, so a
 * warning from any other module - another experimental API, a deprecation -
 * reaches stderr exactly as it would without this file. The flags that would also
 * remove this line, `--disable-warning` and `NODE_OPTIONS`, silence the whole
 * ExperimentalWarning class for the entire process, which would hide those.
 *
 * A `warning` listener is not an alternative: it cannot suppress anything. Node's
 * default printer is registered by the runtime, and it prints whether or not
 * another listener exists (measured on 22.19.0, 22.23.4 and 24.0.0 - the listener
 * sees the warning and stderr gets it too), so the emitter call itself is answered
 * here, inside an import nobody else can route around.
 */
const SQLITE_WARNING_TYPE = "ExperimentalWarning";
const SQLITE_WARNING_TEXT = "SQLite is an experimental feature and might change at any time";

/** The runtime's emitter, with the SQLite import's one warning withheld. */
function answerSqliteWarning(emit) {
  return function (warning, type, ...rest) {
    const text = typeof warning === "string" ? warning : warning?.message;
    const name = type ?? warning?.name;
    if (text === SQLITE_WARNING_TEXT && name === SQLITE_WARNING_TYPE) return undefined;
    return emit.call(process, warning, type, ...rest);
  };
}

async function importSqlite() {
  const emit = process.emitWarning;
  process.emitWarning = answerSqliteWarning(emit);
  try {
    return await import("node:sqlite");
  } finally {
    process.emitWarning = emit;
  }
}

export const { DatabaseSync } = await importSqlite();

export function openJournal(root, options = {}) {
  const fleetRoot = resolveFleetRoot(root);
  mkdirSync(dirname(journalPath(fleetRoot)), { recursive: true });
  const db = new DatabaseSync(journalPath(fleetRoot));
  // The wait goes first. Every statement below can block on another process's
  // write, and a busy handler installed after them never applies to them: setting
  // the journal mode on a store another process is writing raises
  // "database is locked" immediately, because at that point this connection has
  // no handler and SQLite cannot wait. Measured: a two-drainer race failed about
  // one run in twenty at this line, before the timeout was ever in force.
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  // The mode is a property of the file, not of this connection. Asking first
  // means a reader never has to take the exclusive lock that changing the mode
  // needs, and on a store that is already WAL the answer costs one pragma read.
  // The mode is a property of the file, not of this connection, so ask before
  // setting it: a reader never needs the exclusive lock that changing it takes.
  const isWal = () => String(Object.values(db.prepare("PRAGMA journal_mode").get() ?? {})[0] ?? "").toLowerCase() === "wal";
  if (!isWal()) {
    // Setting the mode needs an exclusive lock, and SQLite answers SQLITE_BUSY
    // for that statement without consulting the busy handler, so waiting on it is
    // not available. Two processes initialising one fresh store therefore race
    // and one of them throws. Retry a bounded number of times, and treat "someone
    // else already made it WAL" as success.
    const deadline = Date.now() + BUSY_TIMEOUT_MS;
    for (let attempt = 0; ; attempt += 1) {
      try {
        db.exec("PRAGMA journal_mode = WAL");
        break;
      } catch (error) {
        if (isWal()) break;
        if (Date.now() >= deadline) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(50 * (attempt + 1), 250));
      }
    }
  }
  db.exec("PRAGMA synchronous = FULL");
  // Before the DDL, because the DDL is written for this version's shape and a
  // store from a newer build has one this code does not know.
  const storedVersion = readStoredSchemaVersion(db);
  if (storedVersion != null && storedVersion > SCHEMA_VERSION) {
    throw new Error(
      `fleet store ${journalPath(fleetRoot)} was written by a newer build (schema ${storedVersion}; this build speaks ${SCHEMA_VERSION}): open it with that build, or move it aside and start a new root`,
    );
  }
  db.exec(DDL);
  relaxLeaseExpiry(db);
  const projectRoot = options.projectRoot ? resolve(options.projectRoot) : fleetRoot;
  const meta = {
    store_path: journalPath(fleetRoot),
    schema_version: String(SCHEMA_VERSION),
    project_root: projectRoot,
    driver: options.driver ?? "unset",
    child_args: JSON.stringify(options.childArgs ?? []),
    pi_version: options.piVersion ?? "unset",
    created_at: String(now()),
  };
  const insertMeta = db.prepare("INSERT OR IGNORE INTO fleet_meta(key, value) VALUES (?, ?)");
  for (const [key, value] of Object.entries(meta)) insertMeta.run(key, value);
  // A store opened here records the shape it now has. The insert above ignores a
  // row that already exists, so a store migrated from an older version needs the
  // value written rather than inserted.
  if (storedVersion !== SCHEMA_VERSION) {
    db.prepare("UPDATE fleet_meta SET value = ? WHERE key = 'schema_version'").run(String(SCHEMA_VERSION));
  }
  db.prepare("INSERT OR IGNORE INTO projects(project_root, created_at) VALUES (?, ?)").run(projectRoot, now());
  return new Journal(db, fleetRoot);
}
