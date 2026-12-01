/**
 * identity.test.mjs — the label every outbound message carries.
 *
 * The owner cannot tell two agents apart in one chat, so every message opens
 * with one line rendered from what the sending process actually knows. Pinned
 * here:
 *
 *   - two different processes produce two different lines, and one process
 *     produces the same line twice (that stability is what makes it a label);
 *   - the role has two observations and the marker is the stronger: a marker
 *     present at all decides the field, and only an absent one lets the poller
 *     lock speak — when that lock parses and names this process's pid;
 *   - a lock that is absent, unreadable, malformed or names another pid leaves
 *     the field exactly as an absent marker left it, and throws nothing;
 *   - a field the process cannot observe degrades honestly (`unknown role`,
 *     `unknown project`, `session unknown`) instead of being invented, and a
 *     role marker this build does not know is reported with its raw value;
 *   - the line is one physical line: separators, brackets and newlines in a
 *     field value cannot break the label or split it;
 *   - attaching is idempotent and single: a body that already carries a label
 *     is relabelled, never doubled, and only the label is escaped for the wire;
 *   - the module runs as its own script (a worker session registers no
 *     telegram surface, so this is the only way it can read its own label).
 *
 * No network, no Telegram client.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  IDENTITY_LOCK_FILE_ENV,
  IDENTITY_ROLE_ENV,
  attachIdentity,
  currentIdentityLine,
  isIdentityLine,
  renderIdentityLine,
  resetIdentityCache,
  setIdentitySessionSource,
  splitIdentity,
} from "../dist/lib/identity.js";
import { ENV_SESSION_ROLE } from "../dist/lib/session-role.js";

const PROJECT = "/srv/agents/demo-project";
const baseEnv = {
  PI_SESSION_ID: "9f3c1b22-aaaa-bbbb-cccc-0123456789ab",
};

test("two processes produce two different lines; one process produces the same line twice", () => {
  const seat = renderIdentityLine({
    env: { ...baseEnv, BRAID_SESSION_ROLE: "seat" },
    cwd: PROJECT,
    pid: 101,
  });
  const worker = renderIdentityLine({
    env: { ...baseEnv, BRAID_SESSION_ROLE: "worker" },
    cwd: PROJECT,
    pid: 202,
  });

  assert.equal(
    seat,
    "[braid · seat · demo-project · session 9f3c1b22 · pid 101]",
  );
  assert.equal(
    worker,
    "[braid · worker · demo-project · session 9f3c1b22 · pid 202]",
  );
  assert.notEqual(seat, worker, "two processes are two labels");

  // Same process, same inputs → the same line, twice.
  assert.equal(
    renderIdentityLine({
      env: { ...baseEnv, BRAID_SESSION_ROLE: "seat" },
      cwd: PROJECT,
      pid: 101,
    }),
    seat,
  );

  // Different session, same everything else → still two labels.
  assert.notEqual(
    renderIdentityLine({
      env: {
        ...baseEnv,
        PI_SESSION_ID: "00000000-aaaa-bbbb-cccc-0123456789ab",
        BRAID_SESSION_ROLE: "seat",
      },
      cwd: PROJECT,
      pid: 101,
    }),
    seat,
  );
});

test("unknown fields degrade honestly — nothing is invented", () => {
  // No role marker at all (the deployment without one), and no lock either:
  // both observations are absent, which is the only shape that answers
  // `unknown role` on its own (the lock fixtures below supply the second).
  assert.equal(
    renderIdentityLine({ env: baseEnv, cwd: PROJECT, pid: 7, lockPath: null }),
    "[braid · unknown role · demo-project · session 9f3c1b22 · pid 7]",
  );

  // A marker this build does not know: the raw value is reported, not upgraded
  // to a role the code does not have.
  assert.equal(
    renderIdentityLine({
      env: { ...baseEnv, BRAID_SESSION_ROLE: "oracle" },
      cwd: PROJECT,
      pid: 7,
    }),
    "[braid · unknown role (oracle) · demo-project · session 9f3c1b22 · pid 7]",
  );

  // No session id and no session file.
  assert.equal(
    renderIdentityLine({
      env: { BRAID_SESSION_ROLE: "seat" },
      cwd: PROJECT,
      pid: 7,
    }),
    "[braid · seat · demo-project · session unknown · pid 7]",
  );

  // The session file names the session when the id is absent.
  assert.equal(
    renderIdentityLine({
      env: {
        BRAID_SESSION_ROLE: "seat",
        PI_SESSION_FILE:
          "/srv/runner/.pi/agent/sessions/--srv-agents-demo--/2026-11-14T13-33-07-946Z_abcdef12-3456-7890-abcd-ef0123456789.jsonl",
      },
      cwd: PROJECT,
      pid: 7,
    }),
    "[braid · seat · demo-project · session abcdef12 · pid 7]",
  );

  // A working directory that names nothing (the root, or no cwd at all).
  assert.equal(
    renderIdentityLine({ env: baseEnv, cwd: "/", pid: 7, lockPath: null }),
    "[braid · unknown role · unknown project · session 9f3c1b22 · pid 7]",
  );
  assert.equal(
    renderIdentityLine({ env: baseEnv, cwd: "", pid: 7, lockPath: null }),
    "[braid · unknown role · unknown project · session 9f3c1b22 · pid 7]",
  );

  // An impossible pid is unknown too, rather than printed as 0/-1.
  assert.equal(
    renderIdentityLine({ env: baseEnv, cwd: PROJECT, pid: 0, lockPath: null }),
    "[braid · unknown role · demo-project · session 9f3c1b22 · pid unknown]",
  );
});

test("a process with no PI_SESSION_ID still names the session its context holds", () => {
  // What pi actually hands an extension: PI_SESSION_ID and PI_SESSION_FILE are
  // DELETED from the environment and re-injected only into bash children
  // (pi-core tools/bash.ts, resolveSpawnContext). The extension context is the
  // only place a loaded telegram surface can read the id, so this fixture's
  // own environment is that shape rather than a stub of it.
  const savedId = process.env.PI_SESSION_ID;
  const savedFile = process.env.PI_SESSION_FILE;
  const savedRole = process.env.BRAID_SESSION_ROLE;
  delete process.env.PI_SESSION_ID;
  delete process.env.PI_SESSION_FILE;
  process.env.BRAID_SESSION_ROLE = "seat";
  try {
    assert.equal(
      Object.prototype.hasOwnProperty.call(process.env, "PI_SESSION_ID"),
      false,
      "the fixture process carries no session id in its environment",
    );

    // The environment alone cannot name the session: this is the defect the
    // owner saw, reproduced as an assertion about what a label built from
    // `process.env` alone would print.
    assert.equal(
      renderIdentityLine({ env: {}, cwd: PROJECT, pid: 7, lockPath: null }),
      "[braid · unknown role · demo-project · session unknown · pid 7]",
      "env-only rendering has no session to name",
    );

    // The context can, and it wins over a stale environment value.
    const SESSION = "9f3c1b22-aaaa-bbbb-cccc-0123456789ab";
    assert.equal(
      renderIdentityLine({
        env: {},
        cwd: PROJECT,
        pid: 7,
        sessionId: SESSION,
        lockPath: null,
      }),
      "[braid · unknown role · demo-project · session 9f3c1b22 · pid 7]",
    );
    assert.equal(
      renderIdentityLine({
        env: { PI_SESSION_ID: "00000000-aaaa-bbbb-cccc-0123456789ab" },
        cwd: PROJECT,
        pid: 7,
        sessionId: SESSION,
      }),
      "[braid · unknown role · demo-project · session 9f3c1b22 · pid 7]",
      "the live context outranks the environment",
    );

    // The label this process actually attaches, through the same seam the
    // telegram factory registers: no environment id anywhere, and the session
    // still named.
    setIdentitySessionSource(() => SESSION);
    resetIdentityCache();
    const line = currentIdentityLine();
    assert.match(line, /· session 9f3c1b22 ·/, `label: ${line}`);
    assert.equal(line.includes("session unknown"), false, "no unknown field");
    assert.equal(line.includes(`pid ${process.pid}`), true);

    // A context from a replaced session throws on access; the label degrades
    // to the honest field instead of failing the send.
    setIdentitySessionSource(() => {
      throw new Error("replaced session");
    });
    resetIdentityCache();
    assert.equal(currentIdentityLine().includes("· session unknown ·"), true);
  } finally {
    setIdentitySessionSource(undefined);
    resetIdentityCache();
    if (savedId === undefined) delete process.env.PI_SESSION_ID;
    else process.env.PI_SESSION_ID = savedId;
    if (savedFile === undefined) delete process.env.PI_SESSION_FILE;
    else process.env.PI_SESSION_FILE = savedFile;
    if (savedRole === undefined) delete process.env.BRAID_SESSION_ROLE;
    else process.env.BRAID_SESSION_ROLE = savedRole;
  }
});

test("the label follows the session its getter answers with, and settles once it is stable", () => {
  const savedRole = process.env.BRAID_SESSION_ROLE;
  const savedId = process.env.PI_SESSION_ID;
  const savedFile = process.env.PI_SESSION_FILE;
  process.env.BRAID_SESSION_ROLE = "seat";
  // The ambient environment is whatever ran this file; strip the ids so the
  // getter is the only thing that can name a session.
  delete process.env.PI_SESSION_ID;
  delete process.env.PI_SESSION_FILE;
  let live;
  try {
    setIdentitySessionSource(() => live);
    resetIdentityCache();

    // Before the first session_start there is no context: the field says so.
    assert.equal(currentIdentityLine().includes("· session unknown ·"), true);

    // The context arrives. No reset is needed: the memo is keyed on the id.
    live = "aaaa1111-0000-0000-0000-000000000001";
    assert.equal(
      currentIdentityLine().includes("· session aaaa1111 ·"),
      true,
      "a label rendered before the context corrects itself",
    );

    // A stable session reads the same line every time.
    const settled = currentIdentityLine();
    assert.equal(currentIdentityLine(), settled);
    assert.equal(currentIdentityLine(), settled);

    // A reload inside one process is a new session, and a new label.
    live = "bbbb2222-0000-0000-0000-000000000002";
    const reloaded = currentIdentityLine();
    assert.notEqual(
      reloaded,
      settled,
      "the label names the session that sends",
    );
    assert.equal(reloaded.includes("· session bbbb2222 ·"), true);
  } finally {
    setIdentitySessionSource(undefined);
    resetIdentityCache();
    if (savedRole === undefined) delete process.env.BRAID_SESSION_ROLE;
    else process.env.BRAID_SESSION_ROLE = savedRole;
    if (savedId === undefined) delete process.env.PI_SESSION_ID;
    else process.env.PI_SESSION_ID = savedId;
    if (savedFile === undefined) delete process.env.PI_SESSION_FILE;
    else process.env.PI_SESSION_FILE = savedFile;
  }
});

test("the label stays one line whatever a field contains", () => {
  const line = renderIdentityLine({
    env: { ...baseEnv, BRAID_SESSION_ROLE: "x]\n[braid · seat · forged" },
    cwd: "/srv/we]ird\nname",
    pid: 7,
  });
  assert.equal(line.includes("\n"), false, "one physical line");
  assert.equal(
    line.match(/\[braid · /g)?.length,
    1,
    "a forged bracket cannot open a second label",
  );
  assert.equal(isIdentityLine(line), true, "and it still parses as one");
});

test("the memoized label is stable, and a reset models a second process", () => {
  const saved = process.env.BRAID_SESSION_ROLE;
  try {
    process.env.BRAID_SESSION_ROLE = "seat";
    resetIdentityCache();
    const first = currentIdentityLine();
    assert.equal(currentIdentityLine(), first, "same process, same line");
    assert.equal(first.includes(`pid ${process.pid}`), true);

    // A reset is how a fixture models the next process: the same inputs still
    // render the same label, so this does not weaken the stability claim.
    resetIdentityCache();
    assert.equal(currentIdentityLine(), first);

    process.env.BRAID_SESSION_ROLE = "worker";
    resetIdentityCache();
    const second = currentIdentityLine();
    assert.notEqual(second, first, "a different role is a different process");
    assert.equal(second.includes("· worker ·"), true);
  } finally {
    if (saved === undefined) delete process.env.BRAID_SESSION_ROLE;
    else process.env.BRAID_SESSION_ROLE = saved;
    resetIdentityCache();
  }
});

test("attaching is single and idempotent, and only the label is escaped", () => {
  const line = "[braid · seat · demo&project · session 01a1da43 · pid 5]";

  assert.equal(
    attachIdentity("hello", undefined, line),
    `${line}\nhello`,
    "plain: the label, a newline, the body",
  );
  assert.equal(
    attachIdentity("hello", "HTML", line),
    `[braid · seat · demo&amp;project · session 01a1da43 · pid 5]\nhello`,
    "HTML: only the label is escaped",
  );
  assert.equal(
    attachIdentity("see <b>x</b>", "HTML", line),
    `[braid · seat · demo&amp;project · session 01a1da43 · pid 5]\nsee <b>x</b>`,
    "the sender's body is never touched",
  );
  assert.equal(
    attachIdentity("hello", "Markdown", line),
    `\\[braid · seat · demo&project · session 01a1da43 · pid 5\\]\nhello`,
    "Markdown: the label's brackets are escaped so they render literally",
  );

  const once = attachIdentity("hello", undefined, line);
  assert.equal(attachIdentity(once, undefined, line), once, "never doubled");

  // A re-plan with a DIFFERENT label replaces the old one: one line, current.
  assert.equal(
    attachIdentity(once, undefined, "[braid · worker · other · pid 9]"),
    "[braid · worker · other · pid 9]\nhello",
  );

  // An empty body has nothing to label.
  assert.equal(attachIdentity("", undefined, line), "");
  assert.equal(attachIdentity("   ", undefined, line), "   ");
});

test("splitIdentity returns the label and the rest", () => {
  const line = "[braid · seat · demo-project · session 01a1da43 · pid 5]";
  assert.deepEqual(splitIdentity(`${line}\nbody text`), {
    line,
    body: "body text",
  });
  assert.deepEqual(splitIdentity(line), { line, body: "" });
  assert.deepEqual(splitIdentity("no label here"), { body: "no label here" });
  // The Markdown-escaped form is still the same label.
  assert.equal(
    splitIdentity(`\\[${line.slice(1, -1)}\\]`).line !== undefined,
    true,
  );
});

test("the env name matches the module that owns the role decision", () => {
  assert.equal(IDENTITY_ROLE_ENV, ENV_SESSION_ROLE);
});

test("the module runs as a script — the label a worker can read about itself", () => {
  const root = mkdtempSync(join(tmpdir(), "identity-"));
  const project = join(root, "demo-project");
  mkdirSync(project);
  const script = fileURLToPath(
    new URL("../src/lib/identity.ts", import.meta.url),
  );

  const run = (args, env) =>
    spawnSync(process.execPath, [script, ...args], {
      cwd: project,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        // A braid home of this fixture's own: the child must not read the
        // machine's real poller lock to answer for a pid it does not own.
        BRAID_HOME: join(root, "braid-home"),
        ...env,
      },
    });

  const out = run(["--pid", "4242"], {
    BRAID_SESSION_ROLE: "worker",
    PI_SESSION_ID: "deadbeef-0000-0000-0000-000000000000",
  });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(
    out.stdout.trim(),
    "[braid · worker · demo-project · session deadbeef · pid 4242]",
  );

  // Without --pid the script answers for the process that ran it.
  const self = run([], { BRAID_SESSION_ROLE: "worker" });
  assert.equal(self.status, 0, self.stderr);
  assert.match(self.stdout.trim(), /· pid \d+\]$/);
  assert.equal(
    self.stdout.trim().includes("session unknown"),
    true,
    "no session env in the child → session unknown",
  );

  const bad = run(["--pid", "nope"], {});
  assert.equal(bad.status, 2, "a bad pid is a usage error, not a label");
  assert.match(bad.stderr, /--pid needs a positive integer/);

  const help = run(["--help"], {});
  assert.equal(help.status, 0);
  assert.match(help.stdout, /identity\.ts \[--pid <pid>\]/);
});

test("the script runs when its path reaches it through a symlink", () => {
  // macOS `/tmp` is a symlink to `/private/tmp`, so the path a shell types and
  // the path node resolves name one file and differ as strings: the entry
  // check compares real paths, and this pins that it does.
  const root = mkdtempSync(join(tmpdir(), "identity-link-"));
  const project = join(root, "demo-project");
  mkdirSync(project);
  const target = fileURLToPath(
    new URL("../src/lib/identity.ts", import.meta.url),
  );
  const link = join(root, "identity-link.ts");
  symlinkSync(target, link);

  const out = spawnSync(process.execPath, [link, "--pid", "4242"], {
    cwd: project,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      BRAID_HOME: join(root, "braid-home"),
    },
  });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(
    out.stdout.trim().endsWith("· pid 4242]"),
    true,
    `ran through the symlink: ${out.stdout.trim()}`,
  );
});

// ── The role's second observation: the poller lock ──────────────────────────
//
// The seat is started with no role marker, so the only thing on the machine
// that says which pid holds the channel is the poller lock — and it records
// the role that pid claimed. These fixtures pin the precedence between the two
// observations and the refusal contract around the file: anything the lock
// cannot say leaves the field exactly as an absent marker left it.

const LOCK_NAME = "telegram-poller.lock";

/** A braid home holding one lock file with `content` verbatim. */
function braidHomeWith(content) {
  const home = mkdtempSync(join(tmpdir(), "identity-braid-"));
  writeFileSync(join(home, LOCK_NAME), content);
  return home;
}

/** A lock record as the poller writes it. */
function lockRecord(pid, role) {
  const record = { pid, startedAt: Date.now(), heartbeatAt: Date.now() };
  if (role !== undefined) record.role = role;
  return JSON.stringify(record);
}

test("an empty environment with a lock naming this pid says seat", () => {
  const home = braidHomeWith(lockRecord(process.pid, "seat"));
  assert.equal(
    renderIdentityLine({ env: { BRAID_HOME: home }, cwd: PROJECT }),
    `[braid · seat · demo-project · session unknown · pid ${process.pid}]`,
  );
});

test("a worker marker still wins over a lock that names this pid", () => {
  const home = braidHomeWith(lockRecord(process.pid, "seat"));
  assert.equal(
    renderIdentityLine({
      env: { BRAID_HOME: home, BRAID_SESSION_ROLE: "worker" },
      cwd: PROJECT,
    }),
    `[braid · worker · demo-project · session unknown · pid ${process.pid}]`,
  );
});

test("a marker this build does not know is reported, not upgraded by the lock", () => {
  const home = braidHomeWith(lockRecord(process.pid, "seat"));
  assert.equal(
    renderIdentityLine({
      env: { BRAID_HOME: home, BRAID_SESSION_ROLE: "oracle" },
      cwd: PROJECT,
    }),
    `[braid · unknown role (oracle) · demo-project · session unknown · pid ${process.pid}]`,
  );
});

test("a lock naming another pid changes nothing", () => {
  const OTHER_PID = 4243;
  const home = braidHomeWith(lockRecord(OTHER_PID, "seat"));
  assert.equal(
    renderIdentityLine({ env: { BRAID_HOME: home }, cwd: PROJECT }),
    `[braid · unknown role · demo-project · session unknown · pid ${process.pid}]`,
  );

  // The pid the header prints is the pid the lock is compared against, so a
  // fixture asking about another process reads that process's record.
  assert.equal(
    renderIdentityLine({
      env: { BRAID_HOME: home },
      cwd: PROJECT,
      pid: OTHER_PID,
    }),
    "[braid · seat · demo-project · session unknown · pid 4243]",
  );
});

test("a broken lock changes nothing, and throws nothing", () => {
  const truncated = braidHomeWith('{"pid":4242,"startedAt":1735');
  const nullRecord = braidHomeWith("null");
  const emptyFile = braidHomeWith("");
  const arrayRecord = braidHomeWith("[4242]");
  const stringPid = braidHomeWith('{"pid":"4242","role":"seat"}');
  const dirHome = mkdtempSync(join(tmpdir(), "identity-braid-"));
  mkdirSync(join(dirHome, LOCK_NAME));

  const cases = [
    ["truncated json", { BRAID_HOME: truncated }],
    ["null", { BRAID_HOME: nullRecord }],
    ["directory where the file should be", { BRAID_HOME: dirHome }],
    ["empty file", { BRAID_HOME: emptyFile }],
    ["array", { BRAID_HOME: arrayRecord }],
    ["pid as a string", { BRAID_HOME: stringPid }],
    [
      "a braid home with no lock file in it",
      { BRAID_HOME: mkdtempSync(join(tmpdir(), "identity-braid-")) },
    ],
    [
      "a braid home that resolves no absolute root",
      { BRAID_HOME: "relative/braid-home" },
    ],
    ["no lock to read at all", {}, { lockPath: null }],
  ];
  for (const [what, env, extra] of cases) {
    let line;
    assert.doesNotThrow(() => {
      line = renderIdentityLine({ env, cwd: PROJECT, pid: 4242, ...extra });
    }, `${what} must not escape the header builder`);
    assert.equal(
      line,
      "[braid · unknown role · demo-project · session unknown · pid 4242]",
      what,
    );
  }
});

test("the lock's path is the poller's own resolution: its override, else the braid home", () => {
  const home = braidHomeWith(lockRecord(4242, "seat"));
  const elsewhere = braidHomeWith(lockRecord(4242, "worker"));

  assert.equal(
    renderIdentityLine({ env: { BRAID_HOME: home }, cwd: PROJECT, pid: 4242 }),
    "[braid · seat · demo-project · session unknown · pid 4242]",
    "the braid home's own lock file",
  );
  assert.equal(
    renderIdentityLine({
      env: {
        BRAID_HOME: home,
        BRAID_TG_POLLER_LOCK_FILE: join(elsewhere, LOCK_NAME),
      },
      cwd: PROJECT,
      pid: 4242,
    }),
    "[braid · worker · demo-project · session unknown · pid 4242]",
    "the explicit override wins, as it does in the poller",
  );
  assert.equal(
    renderIdentityLine({
      env: {
        BRAID_HOME: home,
        TELEGRAM_POLLER_LOCK_FILE: join(elsewhere, LOCK_NAME),
      },
      cwd: PROJECT,
      pid: 4242,
    }),
    "[braid · worker · demo-project · session unknown · pid 4242]",
    "the legacy alias the extension resolves for the same key",
  );
  assert.equal(
    renderIdentityLine({
      env: { BRAID_HOME: "relative/braid-home" },
      cwd: PROJECT,
      pid: 4242,
    }),
    "[braid · unknown role · demo-project · session unknown · pid 4242]",
    "a relative braid home resolves no root, so no lock is read",
  );
});

test("the script names the seat from the braid home's lock", () => {
  const home = braidHomeWith(lockRecord(4242, "seat"));
  const root = mkdtempSync(join(tmpdir(), "identity-cli-lock-"));
  const project = join(root, "demo-project");
  mkdirSync(project);
  const script = fileURLToPath(
    new URL("../src/lib/identity.ts", import.meta.url),
  );
  const run = (env) =>
    spawnSync(process.execPath, [script, "--pid", "4242"], {
      cwd: project,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    });

  const held = run({ BRAID_HOME: home });
  assert.equal(held.status, 0, held.stderr);
  assert.equal(
    held.stdout.trim(),
    "[braid · seat · demo-project · session unknown · pid 4242]",
  );

  const unheld = run({ BRAID_HOME: join(root, "empty-braid-home") });
  assert.equal(unheld.status, 0, unheld.stderr);
  assert.equal(
    unheld.stdout.trim(),
    "[braid · unknown role · demo-project · session unknown · pid 4242]",
  );
});

test("the label this process attaches reads the lock when no marker is set", () => {
  const home = braidHomeWith(lockRecord(process.pid, "seat"));
  const saved = {
    role: process.env.BRAID_SESSION_ROLE,
    home: process.env.BRAID_HOME,
    lock: process.env.BRAID_TG_POLLER_LOCK_FILE,
    alias: process.env.TELEGRAM_POLLER_LOCK_FILE,
  };
  delete process.env.BRAID_SESSION_ROLE;
  delete process.env.BRAID_HOME;
  delete process.env.TELEGRAM_POLLER_LOCK_FILE;
  process.env.BRAID_TG_POLLER_LOCK_FILE = join(home, LOCK_NAME);
  try {
    resetIdentityCache();
    const line = currentIdentityLine();
    assert.match(line, /^\[braid · seat · /, `attached label: ${line}`);
    assert.equal(line.includes("unknown role"), false);
    assert.equal(currentIdentityLine(), line, "and it stays one line");
  } finally {
    for (const [key, value] of [
      ["BRAID_SESSION_ROLE", saved.role],
      ["BRAID_HOME", saved.home],
      ["BRAID_TG_POLLER_LOCK_FILE", saved.lock],
      ["TELEGRAM_POLLER_LOCK_FILE", saved.alias],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetIdentityCache();
  }
});

test("the lock-file env name matches the module that owns the path", async () => {
  const { ENV_POLLER_LOCK_FILE } = await import("../dist/index.js");
  assert.equal(IDENTITY_LOCK_FILE_ENV, ENV_POLLER_LOCK_FILE);
});

test("CONTROL: with no lock, the same empty environment still says unknown role", () => {
  // Reddens a builder that defaults an absent marker to seat: the lock is what
  // makes the field `seat`, and nothing else may.
  const empty = mkdtempSync(join(tmpdir(), "identity-braid-"));
  const expected =
    "[braid · unknown role · demo-project · session unknown · pid 4242]";
  assert.equal(
    renderIdentityLine({ env: { BRAID_HOME: empty }, cwd: PROJECT, pid: 4242 }),
    expected,
  );
  assert.equal(
    renderIdentityLine({ env: {}, cwd: PROJECT, pid: 4242, lockPath: null }),
    expected,
  );
});

test("CONTROL: a matching pid is not a role — the lock's own word is what is read", () => {
  // Reddens a lookup that answers `seat` for any lock naming this pid: the
  // record must carry a role word, and a word this build does not have stays
  // raw rather than being upgraded.
  const bare = braidHomeWith(lockRecord(4242));
  assert.equal(
    renderIdentityLine({ env: { BRAID_HOME: bare }, cwd: PROJECT, pid: 4242 }),
    "[braid · unknown role · demo-project · session unknown · pid 4242]",
  );
  const odd = braidHomeWith(lockRecord(4242, "oracle"));
  assert.equal(
    renderIdentityLine({ env: { BRAID_HOME: odd }, cwd: PROJECT, pid: 4242 }),
    "[braid · unknown role (oracle) · demo-project · session unknown · pid 4242]",
  );
});
