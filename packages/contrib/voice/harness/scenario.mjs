// Scenario schema for the voice harness: validation that names the offending
// path, defaults resolution, and seeded random scenario generation.
import { DEFAULT_VAD } from "../turn-gate.mjs";
import { CAPABILITIES } from "../voice-memory.mjs";
import { createRng } from "./synth.mjs";

export const DEFAULT_CONFIG = Object.freeze({
  vad: Object.freeze({}),
  speaker: Object.freeze({ cosineThreshold: 0.6, marginThreshold: 0.08 }),
  addressee: Object.freeze({ mode: "off", arm: "rule" }),
});

const TOP_KEYS = ["name", "seed", "people", "config", "turns"];
const CONFIG_KEYS = ["vad", "speaker", "addressee"];
const SPEAKER_KEYS = ["cosineThreshold", "marginThreshold"];
const ADDRESSEE_KEYS = ["mode", "arm"];
const PERSON_KEYS = ["id", "name", "capabilities"];
const TURN_KEYS = ["speaker", "text", "speechMs", "rmsDb", "afterAssistant"];
const SPECIAL_SPEAKERS = new Set(["unknown", "noise"]);
const ID_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const ADDRESSEE_MODES = new Set(["off", "shadow", "on"]);
const ADDRESSEE_ARMS = new Set(["rule", "jev"]);
const TEXT_TEMPLATES = [
  "Бриджет, проверь почту",
  "Бриджет, что там по сборке?",
  "Ну ладно, давай дальше",
  "Да, я сейчас туда пойду, извини",
  "Слушай, а когда обед",
  "Бриджет, запиши заметку",
];

const isPlainObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function fail(path, message) {
  throw new Error(`${path}: ${message}`);
}

function checkKeys(value, allowed, path) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      const at = path ? `${path}.${key}` : key;
      fail(at, "unknown key");
    }
  }
}

function validateConfig(config) {
  if (!isPlainObject(config)) {
    fail("scenario.config", "must be an object");
  }
  checkKeys(config, CONFIG_KEYS, "scenario.config");
  if (config.vad !== undefined) {
    if (!isPlainObject(config.vad)) {
      fail("scenario.config.vad", "must be an object");
    }
    for (const key of Object.keys(config.vad)) {
      if (!Object.hasOwn(DEFAULT_VAD, key)) {
        fail(`scenario.config.vad.${key}`, "unknown vad key");
      }
      const value = config.vad[key];
      if (typeof value !== "number" || !Number.isFinite(value)) {
        fail(`scenario.config.vad.${key}`, "must be a finite number");
      }
    }
  }
  if (config.speaker !== undefined) {
    if (!isPlainObject(config.speaker)) {
      fail("scenario.config.speaker", "must be an object");
    }
    checkKeys(config.speaker, SPEAKER_KEYS, "scenario.config.speaker");
    if (config.speaker.cosineThreshold !== undefined) {
      const value = config.speaker.cosineThreshold;
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value <= 0 ||
        value > 1
      ) {
        fail(
          "scenario.config.speaker.cosineThreshold",
          "must be a number in (0, 1]",
        );
      }
    }
    if (config.speaker.marginThreshold !== undefined) {
      const value = config.speaker.marginThreshold;
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        fail(
          "scenario.config.speaker.marginThreshold",
          "must be a non-negative number",
        );
      }
    }
  }
  if (config.addressee !== undefined) {
    if (!isPlainObject(config.addressee)) {
      fail("scenario.config.addressee", "must be an object");
    }
    checkKeys(config.addressee, ADDRESSEE_KEYS, "scenario.config.addressee");
    if (config.addressee.mode !== undefined) {
      if (!ADDRESSEE_MODES.has(config.addressee.mode)) {
        fail(
          "scenario.config.addressee.mode",
          'must be "off", "shadow" or "on"',
        );
      }
    }
    if (config.addressee.arm !== undefined) {
      if (!ADDRESSEE_ARMS.has(config.addressee.arm)) {
        fail("scenario.config.addressee.arm", 'must be "rule" or "jev"');
      }
    }
  }
  return config;
}

function validatePeople(people) {
  if (!Array.isArray(people)) {
    fail("scenario.people", "must be an array");
  }
  const ids = new Set();
  people.forEach((person, index) => {
    const path = `scenario.people[${index}]`;
    if (!isPlainObject(person)) fail(path, "must be an object");
    checkKeys(person, PERSON_KEYS, path);
    if (typeof person.id !== "string" || !ID_RE.test(person.id)) {
      fail(`${path}.id`, "must be a non-empty identifier");
    }
    if (SPECIAL_SPEAKERS.has(person.id) || person.id === "noise") {
      fail(`${path}.id`, "reserved speaker id");
    }
    if (ids.has(person.id)) fail(`${path}.id`, "duplicate person id");
    ids.add(person.id);
    if (typeof person.name !== "string" || !person.name.trim()) {
      fail(`${path}.name`, "must be a non-empty string");
    }
    if (person.capabilities !== undefined) {
      if (!Array.isArray(person.capabilities)) {
        fail(`${path}.capabilities`, "must be an array");
      }
      person.capabilities.forEach((capability, capIndex) => {
        if (!CAPABILITIES.includes(capability)) {
          fail(
            `${path}.capabilities[${capIndex}]`,
            `unknown capability ${JSON.stringify(capability)}`,
          );
        }
      });
    }
  });
  return ids;
}

function validateTurns(turns, peopleIds) {
  if (!Array.isArray(turns) || turns.length === 0) {
    fail("scenario.turns", "must be a non-empty array");
  }
  turns.forEach((turn, index) => {
    const path = `scenario.turns[${index}]`;
    if (!isPlainObject(turn)) fail(path, "must be an object");
    checkKeys(turn, TURN_KEYS, path);
    if (typeof turn.speaker !== "string" || !turn.speaker) {
      fail(`${path}.speaker`, "must be a non-empty string");
    }
    if (!SPECIAL_SPEAKERS.has(turn.speaker) && !peopleIds.has(turn.speaker)) {
      fail(
        `${path}.speaker`,
        `unknown speaker ${JSON.stringify(turn.speaker)}`,
      );
    }
    if (typeof turn.text !== "string" || !turn.text.trim()) {
      fail(`${path}.text`, "must be a non-empty string");
    }
    if (turn.speechMs !== undefined) {
      if (
        typeof turn.speechMs !== "number" ||
        !Number.isFinite(turn.speechMs) ||
        turn.speechMs <= 0
      ) {
        fail(`${path}.speechMs`, "must be a positive number");
      }
    }
    if (turn.rmsDb !== undefined) {
      if (
        typeof turn.rmsDb !== "number" ||
        !Number.isFinite(turn.rmsDb) ||
        turn.rmsDb > 0
      ) {
        fail(`${path}.rmsDb`, "must be a finite number at or below 0");
      }
    }
    if (turn.afterAssistant !== undefined) {
      if (
        typeof turn.afterAssistant !== "string" ||
        !turn.afterAssistant.trim()
      ) {
        fail(`${path}.afterAssistant`, "must be a non-empty string");
      }
    }
  });
}

/** Validate a scenario, throwing an Error whose message names the path. */
export function validateScenario(scenario) {
  if (!isPlainObject(scenario)) {
    fail("scenario", "must be an object");
  }
  checkKeys(scenario, TOP_KEYS, "scenario");
  if (typeof scenario.name !== "string" || !scenario.name.trim()) {
    fail("scenario.name", "must be a non-empty string");
  }
  if (
    !(
      (typeof scenario.seed === "number" && Number.isFinite(scenario.seed)) ||
      (typeof scenario.seed === "string" && scenario.seed.trim())
    )
  ) {
    fail("scenario.seed", "must be a finite number or a non-empty string");
  }
  if (scenario.config !== undefined) validateConfig(scenario.config);
  const peopleIds = validatePeople(scenario.people);
  validateTurns(scenario.turns, peopleIds);
  return scenario;
}

/** Effective configuration for a validated scenario. */
export function resolveConfig(scenario) {
  const config = scenario.config ?? {};
  return {
    vad: { ...(config.vad ?? {}) },
    speaker: {
      ...DEFAULT_CONFIG.speaker,
      ...(config.speaker ?? {}),
    },
    addressee: {
      ...DEFAULT_CONFIG.addressee,
      ...(config.addressee ?? {}),
    },
  };
}

/** A seeded random scenario for tests and quick exploration. */
export function randomScenario({
  seed = 1,
  turns = 4,
  speakers = ["owner", "unknown"],
} = {}) {
  const count = Number.isFinite(Number(turns)) ? Math.max(1, Number(turns)) : 4;
  const speakerList =
    Array.isArray(speakers) && speakers.length > 0
      ? speakers.slice()
      : ["owner", "unknown"];
  const people = [];
  const seen = new Set();
  for (const speaker of speakerList) {
    if (seen.has(speaker) || SPECIAL_SPEAKERS.has(speaker)) continue;
    if (typeof speaker !== "string" || !ID_RE.test(speaker)) continue;
    seen.add(speaker);
    people.push({
      id: speaker,
      name: speaker.charAt(0).toUpperCase() + speaker.slice(1),
      capabilities: speaker === "owner" ? [] : ["read_status"],
    });
  }
  const rng = createRng(`scenario:${seed}`);
  const generatedTurns = [];
  for (let index = 0; index < count; index += 1) {
    const speaker = speakerList[Math.floor(rng() * speakerList.length)];
    const text = TEXT_TEMPLATES[Math.floor(rng() * TEXT_TEMPLATES.length)];
    const turn = {
      speaker,
      text,
      speechMs: 1400 + Math.floor(rng() * 600),
      rmsDb: -18 - Math.floor(rng() * 12),
    };
    generatedTurns.push(turn);
  }
  return {
    name: `random-${seed}`,
    seed,
    people,
    config: {
      vad: {},
      speaker: { ...DEFAULT_CONFIG.speaker },
      addressee: { ...DEFAULT_CONFIG.addressee },
    },
    turns: generatedTurns,
  };
}
