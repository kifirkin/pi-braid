// Replay one scenario through the real voice modules: the turn tracker with
// its own VAD and speaker gate, the speaker-id matcher over a fake sherpa
// addon, the unknown-voice store, voice memory, and the addressee decision.
// No network, no audio device, no microphone; the Jev arm is an injected
// function that defaults to a deterministic stub.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  classifyAddressee,
  decideRule,
  failOpenDecision,
  hasAddressCue,
} from "../addressee.mjs";
import { createSpeakerId, pcm24kTo16k } from "../speaker-id.mjs";
import { createTurnTracker } from "../turn-gate.mjs";
import { createUnknownSpeakers } from "../unknown-speakers.mjs";
import { createVoiceMemory } from "../voice-memory.mjs";
import { computeMetrics } from "./metrics.mjs";
import { resolveConfig, validateScenario } from "./scenario.mjs";
import {
  createFakeSherpa,
  createRng,
  embeddingKey,
  speakerVector,
  turnEmbedding,
  turnPcm,
} from "./synth.mjs";

export const RUN_DIR_PREFIX = "voice-harness-";

// The controller bridge the harness stands in for sets its speaker-id minimum
// duration from VOICE_SPEAKER_MIN_DURATION_DEFAULT_SEC (0.8 s).
const SPEAKER_MIN_DURATION_SEC = 0.8;

/** Deterministic stand-in for the Jev decision call; never touches a network. */
export function defaultJevStub({ callerText } = {}) {
  const addressed = hasAddressCue(callerText);
  return {
    addressed,
    p: addressed ? 0.9 : 0.1,
    reason: addressed ? "address_cue" : "no_address_cue",
  };
}

function turnLevels(turn) {
  const noise = turn.speaker === "noise";
  return {
    speechMs: turn.speechMs ?? (noise ? 200 : 1500),
    rmsDb: turn.rmsDb ?? (noise ? -35 : -20),
  };
}

async function decideAddressee({ mode, arm, text, priorTurn, speaker, jev }) {
  if (arm === "rule") {
    const outcome = decideRule({ callerText: text, priorTurn });
    return {
      mode,
      arm,
      decision: outcome.addressed ? "address" : "suppress",
      addressed: outcome.addressed,
      reason: outcome.reason,
    };
  }
  try {
    if (typeof jev !== "function") {
      throw new Error("harness: jev stub is not a function");
    }
    const result = await jev({
      callerText: text,
      priorTurn,
      speaker,
      config: { mode, arm },
    });
    if (typeof result?.addressed === "boolean") {
      const action =
        result.action ?? (result.addressed ? "address" : "suppress");
      return {
        mode,
        arm,
        decision: action,
        addressed: result.addressed,
        reason: result.reason ?? action,
      };
    }
    if (typeof result?.p === "number" && Number.isFinite(result.p)) {
      const action = classifyAddressee(result.p);
      return {
        mode,
        arm,
        decision: action,
        addressed: action !== "suppress",
        reason: result.reason ?? action,
      };
    }
    throw new Error("harness: jev stub returned neither addressed nor p");
  } catch (err) {
    const fail = failOpenDecision(arm, String(err?.message ?? err));
    return {
      mode,
      arm,
      decision: fail.action,
      addressed: fail.addressed,
      reason: fail.reason,
    };
  }
}

/**
 * Run one scenario against the voice modules and return the per-turn results
 * and the metrics. When voiceDir is omitted the temporary directory is removed
 * on return or on error; when given, the voice directory files stay under it.
 */
export async function runScenario(scenario, { voiceDir, jev } = {}) {
  validateScenario(scenario);
  const config = resolveConfig(scenario);
  const temporary = !voiceDir;
  const dir = voiceDir
    ? (mkdirSync(voiceDir, { recursive: true }), voiceDir)
    : mkdtempSync(join(tmpdir(), RUN_DIR_PREFIX));
  const jevStub = typeof jev === "function" ? jev : defaultJevStub;

  try {
    const peopleIds = scenario.people.map((person) => person.id);
    const names = new Map(
      scenario.people.map((person) => [person.id, person.name]),
    );
    const memory = createVoiceMemory(dir);
    for (const person of scenario.people) {
      memory.enrollPerson(
        person.id,
        person.name,
        speakerVector(scenario.seed, person.id),
        { by: "system" },
      );
      for (const capability of person.capabilities ?? []) {
        if (person.id !== "owner") {
          memory.grant(person.id, capability, { by: "owner" });
        }
      }
    }

    const embeddingByKey = new Map();
    const prepared = scenario.turns.map((turn, index) => {
      const { speechMs, rmsDb } = turnLevels(turn);
      const audio = turnPcm({
        seed: scenario.seed,
        index,
        speaker: turn.speaker,
        speechMs,
        rmsDb,
      });
      const embedding = turnEmbedding({
        seed: scenario.seed,
        speaker: turn.speaker,
        index,
        people: peopleIds,
      });
      const samples = pcm24kTo16k(audio);
      embeddingByKey.set(embeddingKey(samples), embedding);
      return { turn, index, audio };
    });

    const sherpa = createFakeSherpa({
      resolveEmbedding: (samples) =>
        embeddingByKey.get(embeddingKey(samples)) ?? null,
    });
    const speakerId = createSpeakerId({
      sherpa,
      model: join(dir, "speaker-model.onnx"),
      cosineThreshold: config.speaker.cosineThreshold,
      marginThreshold: config.speaker.marginThreshold,
      minDurationSec: SPEAKER_MIN_DURATION_SEC,
    });
    speakerId.loadCentroids(memory.people());

    function resolveSpeaker(pcm) {
      const samples = pcm24kTo16k(pcm);
      const result = speakerId.resolve({ samples, sampleRate: 16000 });
      const matched = result.personId && result.personId !== "unknown";
      return {
        bestPerson: result.bestPerson ?? null,
        personId: matched ? result.personId : "unknown",
        name: matched ? (names.get(result.personId) ?? result.personId) : null,
        confidence: result.confidence ?? null,
        margin: result.margin ?? null,
        bestScore: result.bestScore ?? null,
        secondScore: result.secondScore ?? null,
        quality: result.quality ?? null,
        embedding: result.embedding,
      };
    }

    const tracker = createTurnTracker({
      vad: config.vad,
      resolveSpeaker,
      canCommit: (personId) => memory.can(personId, "read_status"),
    });

    const clockRng = createRng(`${scenario.seed}:clock`);
    const baseMs = 1700000000000 + Math.floor(clockRng() * 1000000000);
    const unknownSpeakers = createUnknownSpeakers({ dir, now: () => baseMs });

    const results = [];
    let lastAssistantText = null;
    for (const { turn, index, audio } of prepared) {
      const startedAt = performance.now();
      const events = tracker.push(audio);
      const end = events.filter((event) => event.type === "turn_end").pop();
      const row = {
        index,
        speaker: turn.speaker,
        text: turn.text,
        decision: "ignored",
        reason: "no_turn",
        personId: null,
        bestScore: null,
        secondScore: null,
        margin: null,
        durSec: null,
        rmsDb: null,
        addressee: null,
        ask: null,
        answerChars: 0,
        candidates: [],
      };

      if (end) {
        const speaker = end.speaker ?? null;
        row.decision = end.decision;
        row.reason = end.reason;
        row.personId = speaker?.personId ?? null;
        row.bestScore = speaker?.bestScore ?? null;
        row.secondScore = speaker?.secondScore ?? null;
        row.margin = speaker?.margin ?? null;
        row.durSec = speaker?.quality?.durSec ?? null;
        row.rmsDb = speaker?.quality?.rmsDb ?? null;

        if (end.decision === "clear" && speaker?.personId === "unknown") {
          const quality = speaker.quality ?? {};
          if (
            speaker.embedding &&
            quality.reason !== "too_quiet" &&
            typeof quality.durSec === "number" &&
            quality.durSec >= 0.5
          ) {
            unknownSpeakers.observe({
              embedding: speaker.embedding,
              at: new Date(baseMs + index * 1000).toISOString(),
              speechMs: end.speechMs,
              bestScore: speaker.bestScore ?? speaker.confidence ?? null,
              durSec: quality.durSec,
              rmsDb: quality.rmsDb ?? null,
            });
          }
        }

        if (end.decision === "commit") {
          const { mode, arm } = config.addressee;
          let decision = null;
          if (mode !== "off") {
            const priorTurn = turn.afterAssistant
              ? { role: "assistant", text: turn.afterAssistant }
              : lastAssistantText
                ? { role: "assistant", text: lastAssistantText }
                : null;
            decision = await decideAddressee({
              mode,
              arm,
              text: turn.text,
              priorTurn,
              speaker: { personId: row.personId },
              jev: jevStub,
            });
            row.addressee = decision;
          }
          const suppressed =
            mode === "on" && decision && decision.decision === "suppress";
          if (!suppressed) {
            row.ask = { path: "fallback", chars: turn.text.length };
            const answer = `Ответ на: ${turn.text}`;
            row.answerChars = answer.length;
            lastAssistantText = answer;
          }
        }
      }

      row.candidates = unknownSpeakers.candidates();
      const elapsed = performance.now() - startedAt;
      Object.defineProperty(row, "wallMs", {
        value: elapsed,
        enumerable: false,
      });
      results.push(row);
    }

    const metrics = computeMetrics(results);
    return { scenario, config, turns: results, metrics };
  } finally {
    if (temporary) rmSync(dir, { recursive: true, force: true });
  }
}
