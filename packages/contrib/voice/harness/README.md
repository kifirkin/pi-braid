# Voice gate harness

Replay scripted voice turns through the voice package's own modules at full
speed and report what the turn gate, speaker match, unknown-voice clustering and
addressee gate decided. No microphone, no network, no Fish or System One key.

## Modules

| file                                                 | role                                                                                                                                |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `scenario.mjs`                                       | scenario schema, `validateScenario` (names the offending path), `resolveConfig`, `randomScenario`                                   |
| `synth.mjs`                                          | seeded speaker vectors, per-turn embeddings with orthogonal noise, 24 kHz s16le PCM, fake sherpa addon                              |
| `run.mjs`                                            | `runScenario(scenario, { voiceDir, jev })`: real turn tracker, speaker-id, voice memory, unknown-voice store and addressee decision |
| `metrics.mjs`                                        | pure metric formulas over a run's turns, `computeMetrics`, `compareRuns`                                                            |
| `cli.mjs`                                            | `run`, `compare`, `list` commands (exit 0 on success, 2 on usage or scenario error)                                                 |
| `scenarios/office.json`, `scenarios/owner-only.json` | built-in scenarios                                                                                                                  |

The harness imports the voice modules in the parent directory; it never edits
them.

## Scenario format

```json
{
  "name": "office",
  "seed": 42,
  "people": [{ "id": "owner", "name": "Owner", "capabilities": [] }],
  "config": {
    "vad": {},
    "speaker": { "cosineThreshold": 0.6, "marginThreshold": 0.08 },
    "addressee": { "mode": "off", "arm": "rule" }
  },
  "turns": [
    {
      "speaker": "owner",
      "text": "Бриджет, проверь почту",
      "speechMs": 1500,
      "rmsDb": -20
    }
  ]
}
```

- `name`: non-empty string. `seed`: number or string; it fixes every speaker
  vector, embedding noise and PCM waveform.
- `people`: people enrolled into voice memory before the run. `id` is an
  identifier not named `unknown` or `noise`; `name` is non-empty; each
  `capabilities` entry must be one of the voice memory capabilities
  (`read_status`, `act`, `voice_control`, `enroll`, `grant`). `owner` always
  passes the permission check.
- `config.vad`: overrides for `DEFAULT_VAD` in `turn-gate.mjs`.
- `config.speaker`: `cosineThreshold` (default `0.6`) and `marginThreshold`
  (default `0.08`), passed straight to `createSpeakerId`. The harness also sets
  `minDurationSec: 0.8`, matching the controller bridge's
  `VOICE_SPEAKER_MIN_DURATION_DEFAULT_SEC`.
- `config.addressee`: `mode` in `off` / `shadow` / `on` (default `off`) and
  `arm` in `rule` / `jev` (default `rule`). `shadow` records the decision and
  changes nothing; `on` suppresses a turn whose decision is `suppress`.
- `turns`: non-empty list. Each turn has `speaker` (a declared person id,
  `unknown`, or `noise`), non-empty `text`, optional `speechMs` (default 1500,
  or 200 for `noise`), optional `rmsDb` (default -20, or -35 for `noise`), and
  optional `afterAssistant` (the assistant's preceding line, used as the prior
  turn for the addressee gate).
- Any unknown key, bad speaker id or turn without text is refused with an error
  naming the path, for example `scenario.turns[1].text: must be a non-empty
string`.

`unknown` and `noise` speakers are not enrolled people: their embeddings sit
far from every enrolled centroid and are cleared as `unknown_speaker` when
their audio opens a turn. A `noise` turn with the default 200 ms speech clears
`too_short`. Three `unknown` turns cluster into one candidate `cand_1`.

### Synthesis

Each speaker id maps to a fixed unit vector from the seed (three signed
coordinates in a 64-dimensional basis). A turn's embedding is that vector plus
seeded noise orthogonal to it. For enrolled people the noise size is drawn in
`[PERSON_NOISE_MIN, PERSON_NOISE_MAX]` (0.55 to 1.28), giving a cosine to the
enrolled centroid between about 0.615 and 0.876; unknown and noise speakers get
`UNKNOWN_NOISE` (0.05). PCM is a seeded sine at the declared `speechMs` and
`rmsDb` followed by 900 ms of silence; speech is quantized to 20 ms frames so
the real VAD in `turn-gate.mjs` opens and closes each turn on its own. The fake
sherpa addon looks up each turn's embedding by the tone frequency of the
non-silent span, so the trimmed `speakerPcm` slice and the silence-padded
buffer resolve to the same turn regardless of speaking level.

## Commands

```bash
node packages/contrib/voice/harness/cli.mjs list
node packages/contrib/voice/harness/cli.mjs run builtin:office
node packages/contrib/voice/harness/cli.mjs run builtin:office --json --out run.json
node packages/contrib/voice/harness/cli.mjs run path/to/scenario.json --json
node packages/contrib/voice/harness/cli.mjs compare before.json after.json
```

- `run` accepts a scenario file path or a built-in (`builtin:office`,
  `builtin:owner-only`). `--json` prints the run JSON; `--out <file>` writes it
  to that file.
- `compare` reads two run JSON files and prints the metric deltas and the turns
  whose decision, addressee decision or ask path changed.
- `list` prints the built-in scenario specs.
- A run without `voiceDir` makes its own temporary directory and removes it on
  return or error.

## Run output

`runScenario` returns `{ scenario, config, turns, metrics }`. Each turn has
`index`, `speaker` (the scripted id), `text`, `decision` (`commit`, `clear` or
`ignored`), `reason`, `personId`, `bestScore`, `secondScore`, `margin`,
`durSec`, `rmsDb`, `addressee` (`{ mode, arm, decision, addressed, reason }` or
`null`), `ask` (`{ path: "fallback", chars }` or `null`), `answerChars` and
`candidates` (the candidate summaries visible after the turn). The fake session
answers `"Ответ на: <text>"` for a turn that asks; `answerChars` is that
answer's length, or 0 when the turn was cleared or suppressed.

## Metrics

All metrics are pure functions in `metrics.mjs` over the run's turns:

- `commitsBySpeaker`: commit count per scripted speaker id.
- `clearsByReason`: clear count per reason.
- `unknownCandidates`: count of distinct candidate ids seen in any turn's
  candidate list.
- `falseSuppressRate`: among turns with an addressee decision whose text
  carries an address cue (`hasAddressCue`), the share suppressed; `null` when
  there is no such turn.
- `unaddressedCatchRate`: among turns with an addressee decision whose text
  carries no address cue, the share suppressed; `null` when there is no such
  turn.
- `ownerMarginMean`, `ownerMarginMin`: mean and minimum `margin` over committed
  owner turns; `null` with no such turn.
- `meanBestScoreBySpeaker`: mean `bestScore` per scripted speaker id.
- `wallMsPerTurn`: mean measured wall time per turn. It is the one metric that
  changes between identical runs; deterministic comparisons ignore it.

`compareRuns(a, b)` returns `{ deltas, changedTurns }`: each metric's `a`, `b`
and `delta` (map metrics keyed per speaker or reason), and each turn whose
decision snapshot (speaker decision, reason, personId, addressee decision, ask
path and chars) differs.

## Determinism

The same scenario run twice yields identical turns and candidate summaries
(including `firstSeen`/`lastSeen`, derived from a seeded clock), except
`metrics.wallMsPerTurn`. A different seed changes the speaker vectors, noise
and PCM.
