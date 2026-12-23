// Voice harness: scenario validation paths, seeded determinism, real VAD
// opening and closing synthesized turns, the voice-gate and addressee showings,
// the pure metric formulas, compareRuns, and the CLI commands with exit codes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { createTurnTracker } from "../turn-gate.mjs";
import {
  commitsBySpeaker,
  clearsByReason,
  compareRuns,
  computeMetrics,
  falseSuppressRate,
  meanBestScoreBySpeaker,
  ownerMarginMean,
  ownerMarginMin,
  unaddressedCatchRate,
  unknownCandidateCount,
  wallMsPerTurn,
} from "../harness/metrics.mjs";
import { RUN_DIR_PREFIX, runScenario } from "../harness/run.mjs";
import { randomScenario, validateScenario } from "../harness/scenario.mjs";
import { RATE, TRAILING_SILENCE_MS, turnPcm } from "../harness/synth.mjs";

const VOICE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(VOICE_DIR, "harness");
const CLI = join(HARNESS, "cli.mjs");
const OFFICE_PATH = join(HARNESS, "scenarios", "office.json");

const readBuiltin = (path) => JSON.parse(readFileSync(path, "utf8"));
const clone = (value) => JSON.parse(JSON.stringify(value));

function withoutWall(result) {
  const copy = JSON.parse(JSON.stringify(result));
  delete copy.metrics.wallMsPerTurn;
  return copy;
}

function harnessDirs() {
  return readdirSync(tmpdir())
    .filter((name) => name.startsWith(RUN_DIR_PREFIX))
    .sort();
}

function runCli(args) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function minimalScenario() {
  return {
    name: "minimal",
    seed: 1,
    people: [{ id: "owner", name: "Owner", capabilities: [] }],
    config: {
      vad: {},
      speaker: { cosineThreshold: 0.6, marginThreshold: 0.08 },
      addressee: { mode: "off", arm: "rule" },
    },
    turns: [
      {
        speaker: "owner",
        text: "Бриджет, проверь почту",
        speechMs: 1500,
        rmsDb: -20,
      },
    ],
  };
}

test("scenario validation refuses each bad shape and names the path", () => {
  const base = minimalScenario();
  assert.doesNotThrow(() => validateScenario(base));

  const refusals = [
    [
      "scenario.surprise",
      () => {
        const s = clone(base);
        s.surprise = true;
        return s;
      },
      /scenario\.surprise: unknown key/,
    ],
    [
      "config unknown key",
      () => {
        const s = clone(base);
        s.config.bogus = 1;
        return s;
      },
      /scenario\.config\.bogus: unknown key/,
    ],
    [
      "vad unknown key",
      () => {
        const s = clone(base);
        s.config.vad.mystery = 1;
        return s;
      },
      /scenario\.config\.vad\.mystery: unknown vad key/,
    ],
    [
      "speaker unknown key",
      () => {
        const s = clone(base);
        s.config.speaker.extra = 1;
        return s;
      },
      /scenario\.config\.speaker\.extra: unknown key/,
    ],
    [
      "addressee bad mode",
      () => {
        const s = clone(base);
        s.config.addressee.mode = "maybe";
        return s;
      },
      /scenario\.config\.addressee\.mode: must be "off", "shadow" or "on"/,
    ],
    [
      "turn unknown key",
      () => {
        const s = clone(base);
        s.turns[0].mystery = 1;
        return s;
      },
      /scenario\.turns\[0\]\.mystery: unknown key/,
    ],
    [
      "bad speaker id kind",
      () => {
        const s = clone(base);
        s.turns[0].speaker = 42;
        return s;
      },
      /scenario\.turns\[0\]\.speaker: must be a non-empty string/,
    ],
    [
      "speaker not declared",
      () => {
        const s = clone(base);
        s.turns[0].speaker = "ghost";
        return s;
      },
      /scenario\.turns\[0\]\.speaker: unknown speaker "ghost"/,
    ],
    [
      "turn without text",
      () => {
        const s = clone(base);
        delete s.turns[0].text;
        return s;
      },
      /scenario\.turns\[0\]\.text: must be a non-empty string/,
    ],
    [
      "turn with blank text",
      () => {
        const s = clone(base);
        s.turns[0].text = "   ";
        return s;
      },
      /scenario\.turns\[0\]\.text: must be a non-empty string/,
    ],
    [
      "person bad id",
      () => {
        const s = clone(base);
        s.people[0].id = "bad id";
        return s;
      },
      /scenario\.people\[0\]\.id/,
    ],
    [
      "person unknown capability",
      () => {
        const s = clone(base);
        s.people[0].capabilities = ["teleport"];
        return s;
      },
      /scenario\.people\[0\]\.capabilities\[0\]: unknown capability/,
    ],
    [
      "reserved person id",
      () => {
        const s = clone(base);
        s.people[0].id = "unknown";
        return s;
      },
      /scenario\.people\[0\]\.id: reserved speaker id/,
    ],
    [
      "missing turns",
      () => {
        const s = clone(base);
        s.turns = [];
        return s;
      },
      /scenario\.turns: must be a non-empty array/,
    ],
  ];
  for (const [label, make, pattern] of refusals) {
    assert.throws(() => validateScenario(make()), pattern, label);
  }
  assert.throws(
    () => validateScenario([]),
    /^Error: scenario: must be an object$/,
  );
});

test("synthesized PCM opens and closes real VAD turns, and quiet audio never opens one", () => {
  const pcm = turnPcm({
    seed: 5,
    index: 0,
    speaker: "owner",
    speechMs: 1500,
    rmsDb: -20,
  });
  assert.equal(
    pcm.length,
    ((1500 + TRAILING_SILENCE_MS) / 1000) * RATE * 2,
    "PCM carries the declared speech plus trailing silence",
  );
  const tracker = createTurnTracker({ vad: {} });
  const events = tracker.push(pcm);
  assert.deepEqual(
    events.map((event) => event.type),
    ["turn_start", "turn_end"],
  );
  const end = events[1];
  assert.equal(end.speechMs, 1500);
  assert.equal(end.decision, "commit");
  assert.equal(end.reason, "gate_open");
  assert.ok(
    end.pcm.equals(pcm),
    "the tracker saw exactly the synthesized turn",
  );

  const shortPcm = turnPcm({
    seed: 5,
    index: 1,
    speaker: "owner",
    speechMs: 200,
    rmsDb: -20,
  });
  const shortEvents = createTurnTracker({ vad: {} }).push(shortPcm);
  assert.equal(shortEvents.length, 2);
  assert.equal(shortEvents[1].speechMs, 200);
  assert.equal(shortEvents[1].decision, "clear");
  assert.equal(shortEvents[1].reason, "too_short");

  const quietPcm = turnPcm({
    seed: 5,
    index: 2,
    speaker: "noise",
    speechMs: 1500,
    rmsDb: -60,
  });
  assert.deepEqual(createTurnTracker({ vad: {} }).push(quietPcm), []);
});

test("same seed gives the same run and a different seed differs; no run directory is left behind", async () => {
  const scenario = randomScenario({
    seed: 1234,
    turns: 5,
    speakers: ["owner", "unknown"],
  });
  validateScenario(scenario);
  const before = harnessDirs();
  const first = await runScenario(scenario);
  const second = await runScenario(scenario);
  assert.deepEqual(harnessDirs(), before, "temporary run directories cleaned");
  assert.deepEqual(withoutWall(first), withoutWall(second));
  assert.equal(typeof first.metrics.wallMsPerTurn, "number");
  assert.ok(first.metrics.wallMsPerTurn >= 0);

  const otherScenario = clone(scenario);
  otherScenario.seed = 98765;
  const other = await runScenario(otherScenario);
  assert.notDeepEqual(
    withoutWall(first).turns,
    withoutWall(other).turns,
    "a different seed moves the embeddings and scores",
  );

  assert.deepEqual(
    randomScenario({ seed: 99, turns: 3, speakers: ["owner", "alice"] }),
    randomScenario({ seed: 99, turns: 3, speakers: ["owner", "alice"] }),
  );
  assert.notDeepEqual(
    randomScenario({ seed: 99, turns: 3, speakers: ["owner", "alice"] }),
    randomScenario({ seed: 100, turns: 3, speakers: ["owner", "alice"] }),
  );
});

test("a caller-named voice directory keeps the people snapshot and permissions", async () => {
  const base = mkdtempSync(join(tmpdir(), "voice-harness-owned-"));
  const voiceDir = join(base, "voice");
  const scenario = minimalScenario();
  scenario.people.push({
    id: "alice",
    name: "Alice",
    capabilities: ["read_status"],
  });
  scenario.turns.push({
    speaker: "alice",
    text: "Бриджет, помогай",
    speechMs: 1500,
    rmsDb: -20,
  });
  try {
    const run = await runScenario(scenario, { voiceDir });
    assert.equal(run.turns[0].decision, "commit");
    assert.equal(run.turns[0].personId, "owner");
    assert.equal(run.turns[1].decision, "commit");
    assert.equal(run.turns[1].personId, "alice");
    const people = JSON.parse(
      readFileSync(join(voiceDir, "memory", "people.json"), "utf8"),
    );
    assert.deepEqual(Object.keys(people).sort(), ["alice", "owner"]);
    const permissions = readFileSync(
      join(voiceDir, "memory", "permissions.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(permissions.length, 1);
    assert.equal(permissions[0].personId, "alice");
    assert.equal(permissions[0].capability, "read_status");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("office: owner turns commit, colleague turns clear unknown_speaker, three colleague turns make one candidate", async () => {
  const office = readBuiltin(OFFICE_PATH);
  const run = await runScenario(office);
  assert.equal(run.scenario.name, "office");
  assert.deepEqual(
    run.turns.map((turn) => turn.decision),
    ["commit", "clear", "commit", "clear", "commit", "clear", "commit"],
  );
  for (const index of [0, 2, 4, 6]) {
    const turn = run.turns[index];
    assert.equal(turn.speaker, "owner");
    assert.equal(turn.reason, "speaker_permitted");
    assert.equal(turn.personId, "owner");
    assert.deepEqual(turn.ask, { path: "fallback", chars: turn.text.length });
    assert.equal(
      turn.answerChars,
      `Ответ на: ${turn.text}`.length,
      `answer length for turn ${index}`,
    );
  }
  assert.deepEqual(
    run.turns
      .filter((turn) => turn.speaker === "owner")
      .map((t) => t.bestScore),
    [0.656, 0.629, 0.691, 0.719],
  );
  for (const index of [1, 3, 5]) {
    const turn = run.turns[index];
    assert.equal(turn.speaker, "unknown");
    assert.equal(turn.reason, "unknown_speaker");
    assert.equal(turn.personId, "unknown");
    assert.equal(turn.ask, null);
    assert.equal(turn.answerChars, 0);
  }
  assert.equal(run.turns[4].candidates.length, 0);
  const candidate = run.turns[5].candidates[0];
  assert.equal(candidate.candidateId, "cand_1");
  assert.equal(candidate.size, 3);
  assert.equal(candidate.suggestedLabel, "unknown-1");
  assert.equal(candidate.meanScore, -0.002);
  assert.equal("embedding" in candidate, false);
  assert.equal("centroid" in candidate, false);
  assert.match(candidate.firstSeen, /^\d{4}-\d{2}-\d{2}T/);

  assert.deepEqual(run.metrics.commitsBySpeaker, { owner: 4, unknown: 0 });
  assert.deepEqual(run.metrics.clearsByReason, { unknown_speaker: 3 });
  assert.equal(run.metrics.unknownCandidates, 1);
  assert.equal(run.metrics.ownerMarginMean, 1.6738);
  assert.equal(run.metrics.ownerMarginMin, 1.629);
  assert.deepEqual(run.metrics.meanBestScoreBySpeaker, {
    owner: 0.6738,
    unknown: -0.0023,
  });
});

test("raising cosineThreshold to 0.70 flips three owner turns, and compare names them", async () => {
  const office = readBuiltin(OFFICE_PATH);
  const base = await runScenario(office);
  const raised = clone(office);
  raised.config.speaker.cosineThreshold = 0.7;
  const high = await runScenario(raised);
  assert.deepEqual(
    high.turns.map((turn) => turn.decision),
    ["clear", "clear", "clear", "clear", "clear", "clear", "commit"],
  );
  assert.equal(high.turns[6].personId, "owner");
  const comparison = compareRuns(base, high);
  assert.deepEqual(
    comparison.changedTurns.map((change) => change.index),
    [0, 2, 4],
  );
  for (const change of comparison.changedTurns) {
    assert.equal(change.speaker, "owner");
    assert.equal(change.from.decision, "commit");
    assert.equal(change.from.personId, "owner");
    assert.equal(change.to.decision, "clear");
    assert.equal(change.to.reason, "unknown_speaker");
    assert.equal(change.to.personId, "unknown");
    assert.equal(change.to.ask, null);
  }
  assert.deepEqual(comparison.deltas.commitsBySpeaker.owner, {
    a: 4,
    b: 1,
    delta: -3,
  });
  assert.deepEqual(comparison.deltas.clearsByReason.unknown_speaker, {
    a: 3,
    b: 6,
    delta: 3,
  });
  assert.deepEqual(comparison.deltas.unknownCandidates, {
    a: 1,
    b: 1,
    delta: 0,
  });
});

test("addressee rule arm: the cue-less turn is suppressed when on and asks when off; shadow records without changing", async () => {
  const office = readBuiltin(OFFICE_PATH);
  const off = await runScenario(office);
  const cueLess = off.turns[2];
  assert.equal(cueLess.addressee, null);
  assert.deepEqual(cueLess.ask, {
    path: "fallback",
    chars: cueLess.text.length,
  });
  assert.equal(cueLess.answerChars, `Ответ на: ${cueLess.text}`.length);

  const onScenario = clone(office);
  onScenario.config.addressee = { mode: "on", arm: "rule" };
  const on = await runScenario(onScenario);
  assert.deepEqual(on.turns[2].addressee, {
    mode: "on",
    arm: "rule",
    decision: "suppress",
    addressed: false,
    reason: "no_address_cue",
  });
  assert.equal(on.turns[2].decision, "commit");
  assert.equal(on.turns[2].ask, null);
  assert.equal(on.turns[2].answerChars, 0);
  for (const index of [0, 4, 6]) {
    assert.deepEqual(on.turns[index].addressee, {
      mode: "on",
      arm: "rule",
      decision: "address",
      addressed: true,
      reason: "address_cue",
    });
    assert.deepEqual(on.turns[index].ask, {
      path: "fallback",
      chars: on.turns[index].text.length,
    });
  }
  assert.equal(on.metrics.falseSuppressRate, 0);
  assert.equal(on.metrics.unaddressedCatchRate, 1);

  const shadowScenario = clone(office);
  shadowScenario.config.addressee = { mode: "shadow", arm: "rule" };
  const shadow = await runScenario(shadowScenario);
  assert.equal(shadow.turns[2].addressee.decision, "suppress");
  assert.equal(shadow.turns[2].addressee.mode, "shadow");
  assert.ok(shadow.turns[2].ask, "shadow changes nothing");
  assert.equal(shadow.metrics.unaddressedCatchRate, 0);

  const direct = minimalScenario();
  direct.name = "direct-reply";
  direct.config.addressee = { mode: "on", arm: "rule" };
  direct.turns = [
    {
      speaker: "owner",
      text: "Нормально",
      speechMs: 1500,
      rmsDb: -20,
      afterAssistant: "Как дела?",
    },
  ];
  const directRun = await runScenario(direct);
  assert.deepEqual(directRun.turns[0].addressee, {
    mode: "on",
    arm: "rule",
    decision: "address",
    addressed: true,
    reason: "direct_reply",
  });
  assert.ok(directRun.turns[0].ask);
});

test("addressee jev arm: the injected stub drives suppression, and a stub error fails open with the ask kept", async () => {
  const office = readBuiltin(OFFICE_PATH);
  const scenario = clone(office);
  scenario.config.addressee = { mode: "on", arm: "jev" };
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    fetchCalls += 1;
    throw new Error("network forbidden in harness");
  };
  try {
    const selective = await runScenario(scenario, {
      jev: ({ callerText }) => ({ addressed: callerText.includes("Бриджет") }),
    });
    assert.equal(selective.turns[2].addressee.decision, "suppress");
    assert.equal(selective.turns[2].addressee.addressed, false);
    assert.equal(selective.turns[2].addressee.arm, "jev");
    assert.equal(selective.turns[2].ask, null);
    assert.equal(selective.turns[2].answerChars, 0);
    assert.equal(selective.turns[0].addressee.decision, "address");
    assert.equal(selective.turns[0].addressee.addressed, true);
    assert.ok(selective.turns[0].ask);

    const allFalse = await runScenario(scenario, {
      jev: () => ({ addressed: false }),
    });
    for (const index of [0, 2, 4, 6]) {
      assert.equal(allFalse.turns[index].addressee.decision, "suppress");
      assert.equal(allFalse.turns[index].addressee.addressed, false);
      assert.equal(allFalse.turns[index].ask, null);
      assert.equal(allFalse.turns[index].answerChars, 0);
    }

    const failing = await runScenario(scenario, {
      jev: () => {
        throw new Error("stub down");
      },
    });
    for (const index of [0, 2, 4, 6]) {
      const turn = failing.turns[index];
      assert.deepEqual(turn.addressee, {
        mode: "on",
        arm: "jev",
        decision: "fail_open",
        addressed: true,
        reason: "error",
      });
      assert.deepEqual(turn.ask, {
        path: "fallback",
        chars: turn.text.length,
      });
      assert.equal(turn.answerChars, `Ответ на: ${turn.text}`.length);
    }
    assert.equal(fetchCalls, 0, "the harness made no network call");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function attachWall(turns, values) {
  turns.forEach((turn, index) => {
    Object.defineProperty(turn, "wallMs", {
      value: values[index],
      enumerable: false,
    });
  });
  return turns;
}

test("metric formulas over a fixture of turns", () => {
  const turns = attachWall(
    [
      {
        index: 0,
        speaker: "owner",
        text: "Бриджет, привет",
        decision: "commit",
        reason: "speaker_permitted",
        personId: "owner",
        bestScore: 0.8,
        margin: 1.8,
        candidates: [],
        addressee: {
          mode: "on",
          arm: "rule",
          decision: "address",
          addressed: true,
          reason: "address_cue",
        },
        ask: { path: "fallback", chars: 12 },
      },
      {
        index: 1,
        speaker: "unknown",
        text: "просто болтаю",
        decision: "clear",
        reason: "unknown_speaker",
        personId: "unknown",
        bestScore: 0.1,
        margin: 1.1,
        candidates: [{ candidateId: "cand_1" }],
      },
      {
        index: 2,
        speaker: "owner",
        text: "просто болтаю",
        decision: "commit",
        reason: "speaker_permitted",
        personId: "owner",
        bestScore: 0.6,
        margin: 1.6,
        candidates: [],
        addressee: {
          mode: "on",
          arm: "rule",
          decision: "suppress",
          addressed: false,
          reason: "no_address_cue",
        },
        ask: null,
      },
      {
        index: 3,
        speaker: "owner",
        text: "Бриджет, помоги",
        decision: "commit",
        reason: "speaker_permitted",
        personId: "owner",
        bestScore: 0.5,
        margin: 1.5,
        candidates: [],
        addressee: {
          mode: "on",
          arm: "rule",
          decision: "suppress",
          addressed: false,
          reason: "no_address_cue",
        },
        ask: null,
      },
      {
        index: 4,
        speaker: "alice",
        text: "да",
        decision: "commit",
        reason: "speaker_permitted",
        personId: "alice",
        bestScore: 0.2,
        margin: 0.1,
        candidates: [{ candidateId: "cand_1" }, { candidateId: "cand_2" }],
        addressee: {
          mode: "on",
          arm: "jev",
          decision: "fail_open",
          addressed: true,
          reason: "error",
        },
        ask: { path: "fallback", chars: 2 },
      },
      {
        index: 5,
        speaker: "owner",
        text: "Бриджет, ещё",
        decision: "commit",
        reason: "speaker_permitted",
        personId: "owner",
        bestScore: 0.4,
        margin: 1.4,
        candidates: [],
        addressee: {
          mode: "shadow",
          arm: "rule",
          decision: "suppress",
          addressed: false,
          reason: "no_address_cue",
        },
        ask: { path: "fallback", chars: 10 },
      },
    ],
    [10, 20, 30, 40, 50, 60],
  );

  assert.deepEqual(commitsBySpeaker(turns), {
    owner: 4,
    unknown: 0,
    alice: 1,
  });
  assert.deepEqual(clearsByReason(turns), { unknown_speaker: 1 });
  assert.equal(unknownCandidateCount(turns), 2);
  assert.equal(falseSuppressRate(turns), 0.3333);
  assert.equal(unaddressedCatchRate(turns), 0.5);
  assert.equal(ownerMarginMean(turns), 1.575);
  assert.equal(ownerMarginMin(turns), 1.4);
  assert.deepEqual(meanBestScoreBySpeaker(turns), {
    owner: 0.575,
    unknown: 0.1,
    alice: 0.2,
  });
  assert.equal(wallMsPerTurn(turns), 35);
  assert.deepEqual(computeMetrics(turns), {
    commitsBySpeaker: { owner: 4, unknown: 0, alice: 1 },
    clearsByReason: { unknown_speaker: 1 },
    unknownCandidates: 2,
    falseSuppressRate: 0.3333,
    unaddressedCatchRate: 0.5,
    ownerMarginMean: 1.575,
    ownerMarginMin: 1.4,
    meanBestScoreBySpeaker: { owner: 0.575, unknown: 0.1, alice: 0.2 },
    wallMsPerTurn: 35,
  });

  assert.deepEqual(commitsBySpeaker([]), {});
  assert.deepEqual(clearsByReason([]), {});
  assert.equal(unknownCandidateCount([]), 0);
  assert.equal(falseSuppressRate([]), null);
  assert.equal(unaddressedCatchRate([]), null);
  assert.equal(ownerMarginMean([]), null);
  assert.equal(ownerMarginMin([]), null);
  assert.deepEqual(meanBestScoreBySpeaker([]), {});
  assert.equal(wallMsPerTurn([]), null);
});

test("compareRuns reports metric deltas and every turn whose decision snapshot changed", () => {
  const base = {
    turns: [
      {
        index: 0,
        speaker: "owner",
        text: "Бриджет, проверь почту",
        decision: "commit",
        reason: "speaker_permitted",
        personId: "owner",
        bestScore: 0.7,
        margin: 1.7,
        candidates: [],
        addressee: null,
        ask: { path: "fallback", chars: 12 },
      },
      {
        index: 1,
        speaker: "unknown",
        text: "болтаю",
        decision: "clear",
        reason: "unknown_speaker",
        personId: "unknown",
        bestScore: 0.1,
        margin: 1.1,
        candidates: [],
      },
    ],
  };
  const raised = {
    turns: [
      {
        ...base.turns[0],
        decision: "clear",
        reason: "unknown_speaker",
        personId: "unknown",
        ask: null,
      },
      { ...base.turns[1] },
    ],
  };
  const comparison = compareRuns(base, raised);
  assert.deepEqual(comparison.changedTurns, [
    {
      index: 0,
      speaker: "owner",
      text: "Бриджет, проверь почту",
      from: {
        decision: "commit",
        reason: "speaker_permitted",
        personId: "owner",
        addressee: null,
        ask: { path: "fallback", chars: 12 },
      },
      to: {
        decision: "clear",
        reason: "unknown_speaker",
        personId: "unknown",
        addressee: null,
        ask: null,
      },
    },
  ]);
  assert.deepEqual(comparison.deltas.commitsBySpeaker.owner, {
    a: 1,
    b: 0,
    delta: -1,
  });
  assert.deepEqual(comparison.deltas.clearsByReason.unknown_speaker, {
    a: 1,
    b: 2,
    delta: 1,
  });

  const same = compareRuns(base, clone(base));
  assert.deepEqual(same.changedTurns, []);

  const suppressed = {
    turns: [
      {
        ...base.turns[0],
        addressee: {
          mode: "on",
          arm: "rule",
          decision: "suppress",
          addressed: false,
          reason: "no_address_cue",
        },
        ask: null,
      },
    ],
  };
  const gateChange = compareRuns(suppressed, {
    turns: [{ ...base.turns[0], addressee: null }],
  });
  assert.equal(gateChange.changedTurns.length, 1);
  assert.equal(gateChange.changedTurns[0].from.addressee.decision, "suppress");
  assert.equal(gateChange.changedTurns[0].from.ask, null);
  assert.equal(gateChange.changedTurns[0].to.addressee, null);
  assert.deepEqual(gateChange.changedTurns[0].to.ask, {
    path: "fallback",
    chars: 12,
  });
});

test("CLI: list, run, compare exit 0, and usage or scenario errors exit 2 naming the path", () => {
  const before = harnessDirs();
  const listed = runCli(["list"]);
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /builtin:office/);
  assert.match(listed.stdout, /builtin:owner-only/);
  const listedJson = runCli(["list", "--json"]);
  assert.equal(listedJson.status, 0);
  assert.deepEqual(JSON.parse(listedJson.stdout), [
    { spec: "builtin:office", name: "office" },
    { spec: "builtin:owner-only", name: "owner-only" },
  ]);

  const officeJson = runCli(["run", "builtin:office", "--json"]);
  assert.equal(officeJson.status, 0, officeJson.stderr);
  const parsed = JSON.parse(officeJson.stdout);
  assert.equal(parsed.scenario.name, "office");
  assert.equal(parsed.turns.length, 7);
  assert.equal(parsed.metrics.unknownCandidates, 1);
  assert.equal("wallMs" in parsed.turns[0], false);

  const dir = mkdtempSync(join(tmpdir(), "voice-harness-cli-"));
  try {
    const outFile = join(dir, "owner.json");
    const ownerOnly = runCli(["run", "builtin:owner-only", "--out", outFile]);
    assert.equal(ownerOnly.status, 0, ownerOnly.stderr);
    const ownerRun = JSON.parse(readFileSync(outFile, "utf8"));
    assert.equal(ownerRun.scenario.name, "owner-only");
    assert.equal(ownerRun.turns.length, 4);

    const office = readBuiltin(OFFICE_PATH);
    const customPath = join(dir, "custom.json");
    writeFileSync(customPath, JSON.stringify(office));
    const custom = runCli(["run", customPath, "--json"]);
    assert.equal(custom.status, 0, custom.stderr);
    assert.equal(JSON.parse(custom.stdout).scenario.name, "office");

    const raised = clone(office);
    raised.config.speaker.cosineThreshold = 0.7;
    const raisedPath = join(dir, "raised.json");
    writeFileSync(raisedPath, JSON.stringify(raised));
    const beforeFile = join(dir, "before.json");
    const afterFile = join(dir, "after.json");
    assert.equal(
      runCli(["run", "builtin:office", "--out", beforeFile]).status,
      0,
    );
    assert.equal(runCli(["run", raisedPath, "--out", afterFile]).status, 0);
    const compared = runCli(["compare", beforeFile, afterFile, "--json"]);
    assert.equal(compared.status, 0, compared.stderr);
    const comparison = JSON.parse(compared.stdout);
    assert.equal(comparison.changedTurns.length, 3);
    assert.deepEqual(comparison.deltas.commitsBySpeaker.owner, {
      a: 4,
      b: 1,
      delta: -3,
    });
    const humanCompare = runCli(["compare", beforeFile, afterFile]);
    assert.equal(humanCompare.status, 0);
    assert.match(humanCompare.stdout, /changed turns: 3/);
    assert.match(humanCompare.stdout, /commitsBySpeaker\.owner: 4 -> 1/);

    const badScenarioPath = join(dir, "bad.json");
    const bad = clone(office);
    delete bad.turns[0].text;
    writeFileSync(badScenarioPath, JSON.stringify(bad));
    const badRun = runCli(["run", badScenarioPath, "--json"]);
    assert.equal(badRun.status, 2);
    assert.equal(badRun.stderr.trim().split("\n").length, 1);
    assert.match(badRun.stderr, /turns\[0\]\.text/);
    assert.ok(badRun.stderr.includes("bad.json"));

    const malformedPath = join(dir, "broken.json");
    writeFileSync(malformedPath, "{ not json");
    const malformed = runCli(["run", malformedPath]);
    assert.equal(malformed.status, 2);
    assert.equal(malformed.stderr.trim().split("\n").length, 1);
    assert.ok(malformed.stderr.includes("broken.json"));

    const missingPath = join(dir, "missing.json");
    const missing = runCli(["run", missingPath]);
    assert.equal(missing.status, 2);
    assert.equal(missing.stderr.trim().split("\n").length, 1);
    assert.ok(missing.stderr.includes("missing.json"));

    const unknownBuiltin = runCli(["run", "builtin:nope"]);
    assert.equal(unknownBuiltin.status, 2);
    assert.match(unknownBuiltin.stderr, /builtin:nope/);

    const missingComparePath = join(dir, "gone.json");
    const compareMissing = runCli(["compare", beforeFile, missingComparePath]);
    assert.equal(compareMissing.status, 2);
    assert.equal(compareMissing.stderr.trim().split("\n").length, 1);
    assert.ok(compareMissing.stderr.includes("gone.json"));

    const noArgs = runCli([]);
    assert.equal(noArgs.status, 2);
    assert.equal(noArgs.stderr.trim().split("\n").length, 1);
    const unknownCommand = runCli(["frobnicate"]);
    assert.equal(unknownCommand.status, 2);
    assert.equal(unknownCommand.stderr.trim().split("\n").length, 1);
    assert.match(unknownCommand.stderr, /frobnicate/);

    assert.equal(existsSync(beforeFile), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(harnessDirs(), before, "CLI runs left no run directory");
});
