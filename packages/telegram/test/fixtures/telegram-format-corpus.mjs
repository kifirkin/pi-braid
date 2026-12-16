/**
 * The adversarial Telegram-format corpus, committed from the fidelity review:
 * the 69 hostile bodies
 * from the review's harness plus the shapes its later probes added (the four
 * remaining crossing pairs, the F2 sentinel shapes, the code-span neutralizer
 * case), the 21-cell `{requested} × {body}` resolution matrix, the live parse
 * verdicts the review recorded for the dialect, nesting and attribute probes,
 * and the cap-crossing bodies.
 *
 * `test/corpus-runner.mjs` replays these through the package and asserts every
 * wire chunk the sender would emit is one Telegram accepts; `test/live-html-probe.mjs`
 * re-verifies the checker's verdicts against the live API (opt-in).
 *
 * The data lives in `./telegram-format-corpus/`; this path remains the entry
 * that re-exports it.
 */

export {
  HOSTILE_CASES,
  VERDICT_WIRES,
} from "./telegram-format-corpus/hostile-cases.mjs";
export {
  CAP_CASES,
  MATRIX_BODIES,
  MATRIX_CELLS,
} from "./telegram-format-corpus/matrix.mjs";
export { HTML_PARSE_CASES } from "./telegram-format-corpus/html-parse-cases.mjs";
export { EXPECTED_FIDELITY_CHANGES } from "./telegram-format-corpus/fidelity-changes.mjs";
export { EXPECTED_WIRES } from "./telegram-format-corpus/expected-wires.mjs";
