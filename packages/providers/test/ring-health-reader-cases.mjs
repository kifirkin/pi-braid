/**
 * ring-health-reader-cases.mjs
 *
 * Reader behavior cases: read tolerance, the ring envelope and entry mapping,
 * lenient normalization, the routeHealth union, the default path, the
 * writer/reader schema round trip and the read-only guarantee (sections 1-6).
 */
import { mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  REREAD_CHILD,
  check,
  hashKey,
  readViaChild,
} from "./ring-health-harness.mjs";

export function runReaderCases(ctx) {
  const { caseDir, writeRing, ringHealth, routeHealth, keyRing } = ctx;

  // ── 1. Read tolerance ───────────────────────────────────────────────
  {
    const dir = caseDir("absent");
    const { out, lines } = readViaChild("route-absent", dir);
    check(
      "absent ring file ⇒ present:false, no diagnostic and no throw",
      out.threw === undefined &&
        out.provider === "route-absent" &&
        out.present === false &&
        lines.length === 0,
      JSON.stringify({ out, lines }),
    );
  }
  for (const [name, content] of [
    ["malformed", "{not json at all"],
    ["partial", '{"version":1,"rev":1,"savedAt":1,"entries":['],
    ["wrong-version", '{"version":2,"rev":1,"savedAt":1,"entries":[]}'],
    ["entries-not-array", '{"version":1,"rev":1,"savedAt":1,"entries":"nope"}'],
    ["json-null", "null"],
    ["json-array", "[]"],
    ["json-string", '"just a string"'],
  ]) {
    const dir = caseDir(`corrupt-${name}`);
    writeRing(dir, "route-corrupt", content);
    const { out, lines } = readViaChild("route-corrupt", dir);
    check(
      `${name} ring file ⇒ present:false, exactly ONE diagnostic, no throw`,
      out.threw === undefined &&
        out.present === false &&
        out.provider === "route-corrupt" &&
        lines.length === 1 &&
        lines[0].includes("ignoring unreadable key-ring state file"),
      JSON.stringify({ out, lines }),
    );
  }
  {
    const dir = caseDir("throttle");
    writeRing(dir, "route-throttle", "{broken");
    const { lines } = readViaChild("route-throttle", dir, REREAD_CHILD);
    check(
      "three reads of the same bad file stay at ONE diagnostic",
      lines.length === 1,
      JSON.stringify(lines),
    );
  }

  // ── 2. Envelope and entry mapping ───────────────────────────────────
  {
    const dir = caseDir("present");
    const key = ["sk", "ring", "identity", "abcdefghijklmnop"].join("-");
    const hash = hashKey(key);
    writeRing(dir, "route-live", {
      version: 1,
      rev: 7,
      savedAt: 1700000000000,
      activeIndex: 1,
      entries: [
        {
          hash,
          exhausted: true,
          exhaustedAt: 1700000000000,
          retryCount: 2,
          exhaustedBy: process.pid,
          key,
        },
        {
          hash: "hash-clear",
          exhausted: false,
          exhaustedAt: 0,
          retryCount: 0,
        },
      ],
    });
    const out = ringHealth("route-live", { stateDir: dir });
    check(
      "present ring file ⇒ the envelope is carried through",
      out.present === true &&
        out.provider === "route-live" &&
        out.rev === 7 &&
        out.savedAt === 1700000000000 &&
        out.activeIndex === 1 &&
        out.entries.length === 2,
      JSON.stringify(out),
    );
    check(
      "an exhausted entry maps all five fields",
      out.entries[0].exhausted === true &&
        out.entries[0].exhaustedAt === 1700000000000 &&
        out.entries[0].retryCount === 2 &&
        out.entries[0].exhaustedBy === process.pid &&
        out.entries[0].keyHash === hash,
      JSON.stringify(out.entries[0]),
    );
    check(
      "a clear entry reports exhausted:false and exhaustedBy:null",
      out.entries[1].exhausted === false &&
        out.entries[1].exhaustedBy === null &&
        out.entries[1].exhaustedAt === 0 &&
        out.entries[1].keyHash === "hash-clear",
      JSON.stringify(out.entries[1]),
    );
    const text = JSON.stringify(out);
    check(
      "the reader copies named fields only - the sibling key value never surfaces",
      text.includes(hash) && !text.includes(key),
      text,
    );
  }

  // ── 3. Lenient per-entry normalization ──────────────────────────────
  {
    const dir = caseDir("partial-entry");
    writeRing(dir, "route-partial", {
      version: 1,
      rev: 1,
      savedAt: 1,
      activeIndex: 0,
      entries: [
        { exhausted: true, exhaustedAt: 5, retryCount: 1 },
        { hash: "keep-me", exhausted: false, exhaustedAt: 0, retryCount: 0 },
        "not an object",
      ],
    });
    const out = ringHealth("route-partial", { stateDir: dir });
    check(
      "an entry without a hash is dropped; the rest survive",
      out.present === true &&
        out.entries.length === 1 &&
        out.entries[0].keyHash === "keep-me",
      JSON.stringify(out),
    );
  }

  // ── 4. routeHealth: union, facts, and per-route absence ─────────────
  {
    const dir = caseDir("route-health");
    writeRing(dir, "route-only-ring", {
      version: 1,
      rev: 3,
      savedAt: 30,
      activeIndex: 0,
      entries: [
        { hash: "h1", exhausted: false, exhaustedAt: 0, retryCount: 0 },
      ],
    });
    const routeState = {
      version: 1,
      rev: 9,
      savedAt: 90,
      routes: {
        "route-with-state": {
          lastProbe: { state: "degraded", at: 42, headroomPct: 7 },
          deathClass: "quota",
          deathAt: 41,
          deathKeyHash: "death-hash",
          failback: { target: "route-other", at: 43 },
          warmModels: ["m-1", "m-2"],
        },
      },
    };
    const out = routeHealth({
      stateDir: dir,
      providers: ["route-explicit"],
      routeState,
    });
    const byId = Object.fromEntries(out.map((r) => [r.provider, r]));
    check(
      "routeHealth reports the union: named + recorded + ring-file providers",
      Object.keys(byId).sort().join(",") ===
        "route-explicit,route-only-ring,route-with-state",
      Object.keys(byId).join(","),
    );
    check(
      "a route's recorded facts are carried through",
      byId["route-with-state"].lastProbe.state === "degraded" &&
        byId["route-with-state"].lastProbe.headroomPct === 7 &&
        byId["route-with-state"].deathClass === "quota" &&
        byId["route-with-state"].deathAt === 41 &&
        byId["route-with-state"].failback.target === "route-other" &&
        byId["route-with-state"].warmModels.join(",") === "m-1,m-2",
      JSON.stringify(byId["route-with-state"]),
    );
    check(
      "a route with a ring but no recorded facts reports the ring and empty facts",
      byId["route-only-ring"].ring.present === true &&
        byId["route-only-ring"].ring.rev === 3 &&
        byId["route-only-ring"].lastProbe === null &&
        byId["route-only-ring"].deathClass === null &&
        byId["route-only-ring"].deathAt === 0 &&
        byId["route-only-ring"].failback === null &&
        byId["route-only-ring"].warmModels.length === 0,
      JSON.stringify(byId["route-only-ring"]),
    );
    check(
      "a route with recorded facts but no ring file reports present:false",
      byId["route-with-state"].ring.present === false,
      JSON.stringify(byId["route-with-state"].ring),
    );
    check(
      "a named route with nothing recorded is reported empty",
      byId["route-explicit"].ring.present === false &&
        byId["route-explicit"].lastProbe === null &&
        byId["route-explicit"].deathAt === 0,
      JSON.stringify(byId["route-explicit"]),
    );
    check(
      "the reported route set is deterministic (sorted ring discovery)",
      JSON.stringify(out.map((r) => r.provider)) ===
        JSON.stringify([
          "route-explicit",
          "route-with-state",
          "route-only-ring",
        ]),
      JSON.stringify(out.map((r) => r.provider)),
    );
  }
  {
    const dir = caseDir("empty");
    const out = routeHealth({
      stateDir: dir,
      routeState: { version: 1, rev: 0, savedAt: 0, routes: {} },
    });
    check(
      "nothing recorded and no ring files ⇒ an empty report",
      Array.isArray(out) && out.length === 0,
      JSON.stringify(out),
    );
  }

  // ── 5. Default path and writer/reader agreement ─────────────────────
  {
    const dir = caseDir("home-default");
    const agentDir = join(dir, ".pi", "agent");
    mkdirSync(agentDir, { recursive: true });
    writeRing(agentDir, "route-home", {
      version: 1,
      rev: 5,
      savedAt: 55,
      activeIndex: 0,
      entries: [],
    });
    const prevHome = process.env.HOME;
    process.env.HOME = dir;
    let out;
    try {
      out = ringHealth("route-home");
    } finally {
      process.env.HOME = prevHome;
    }
    check(
      "with no path given, the reader looks where the writer writes",
      out.present === true && out.rev === 5 && out.entries.length === 0,
      JSON.stringify(out),
    );
  }
  {
    const dir = caseDir("writer-reader");
    mkdirSync(join(dir, ".pi", "agent"), { recursive: true });
    const prefix = "RH_TEST_KEY";
    const key = ["sk", "ring", "value", "zzzzzzzzzzzzzzzzzzzz"].join("-");
    const prevHome = process.env.HOME;
    process.env.HOME = dir;
    process.env[`${prefix}_P0`] = key;
    let out;
    try {
      const ring = keyRing.createKeyRing({
        prefix,
        stateFile: "route-e2e",
      });
      ring.exhaustActiveKey();
      out = ringHealth("route-e2e");
    } finally {
      process.env.HOME = prevHome;
      delete process.env[`${prefix}_P0`];
    }
    check(
      "a real ring exhaustion is read back: envelope, hash-only entry, writer's pid",
      out.present === true &&
        out.entries.length === 1 &&
        out.entries[0].exhausted === true &&
        out.entries[0].keyHash === hashKey(key) &&
        out.entries[0].exhaustedBy === process.pid &&
        !JSON.stringify(out).includes(key),
      JSON.stringify(out),
    );
  }

  // ── 6. Read-only ────────────────────────────────────────────────────
  {
    const dir = caseDir("read-only");
    const file = writeRing(dir, "route-ro", {
      version: 1,
      rev: 4,
      savedAt: 4,
      activeIndex: 0,
      entries: [{ hash: "h", exhausted: true, exhaustedAt: 4, retryCount: 1 }],
    });
    const before = readFileSync(file, "utf8");
    const beforeMtime = statSync(file).mtimeMs;
    const beforeDir = readdirSync(dir).sort().join(",");
    ringHealth("route-ro", { stateDir: dir });
    routeHealth({
      stateDir: dir,
      providers: ["route-ro"],
      routeState: { version: 1, rev: 1, savedAt: 1, routes: {} },
    });
    const after = readFileSync(file, "utf8");
    const afterDir = readdirSync(dir).sort().join(",");
    check(
      "the reader mutates nothing: bytes, mtime and directory listing unchanged",
      before === after &&
        statSync(file).mtimeMs === beforeMtime &&
        beforeDir === afterDir,
      JSON.stringify({ beforeDir, afterDir }),
    );
  }
}
