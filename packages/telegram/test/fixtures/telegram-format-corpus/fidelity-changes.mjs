/**
 * Cases whose delivered wire legitimately changes against the recorded
 * baseline, with the reason and the requested modes that changed.
 */

/**
 * Cases whose delivered wire legitimately changes against the recorded
 * baseline, with the reason. The runner asserts the observed diff set equals
 * exactly this list — a fidelity change outside it is a regression, and a
 * changed case that stops changing means the fix regressed to the old
 * behaviour. `modes` lists the requested modes whose wire changed.
 */
export const EXPECTED_FIDELITY_CHANGES = [
  {
    name: "cross: __a ~b__ c~",
    modes: ["none", "Markdown", "HTML"],
    reason: "R1: crossing pair no longer converges to invalid HTML",
  },
  {
    name: "cross: ~a __b~ c__",
    modes: ["none", "Markdown", "HTML"],
    reason: "R1",
  },
  {
    name: "cross: **a ~b** c~",
    modes: ["none", "Markdown", "HTML"],
    reason: "R1",
  },
  {
    name: "cross: ~a **b~ c**",
    modes: ["none", "Markdown", "HTML"],
    reason: "R1",
  },
  {
    name: "cross: __a ||b__ c||",
    modes: ["none", "Markdown", "HTML"],
    reason: "R1",
  },
  {
    name: "cross: ||a __b|| c__",
    modes: ["none", "Markdown", "HTML"],
    reason: "R1",
  },
  {
    name: "html: ~a<b>c~",
    modes: ["none", "Markdown", "HTML"],
    reason: "F1: interleaved author tag refuses the conversion",
  },
  {
    name: "html: ~x~ <span>y</span>",
    modes: ["none", "Markdown", "HTML"],
    reason: "F1: span without tg-spoiler refuses the conversion",
  },
  {
    name: "html: ~x~ <b>unclosed",
    modes: ["none", "Markdown", "HTML"],
    reason: "F1: unbalanced author tag refuses the conversion",
  },
  {
    name: "html: ||x|| </b>",
    modes: ["none", "Markdown", "HTML"],
    reason: "F1: stray end tag refuses the conversion",
  },
  {
    name: 'html: ~x~ <a href="a>b">y</a>',
    modes: ["none", "Markdown", "HTML"],
    reason: "F1: quote-aware tag keeps the valid attribute intact",
  },
  {
    name: "code: **b** `**x**` (neutralizer must not rewrite code)",
    modes: ["none", "Markdown", "HTML"],
    reason: "F3: code-span content is exempt from neutralization",
  },
  {
    name: "sentinels: **b** \uE0009\uE001",
    modes: ["none", "Markdown", "HTML"],
    reason: "F2: author characters survive",
  },
  {
    name: "sentinels: ~x~ \uE0009\uE001",
    modes: ["none", "Markdown", "HTML"],
    reason: "F2",
  },
  {
    name: "sentinels: \uE0029\uE003 ~x~",
    modes: ["none", "Markdown", "HTML"],
    reason: "F2",
  },
  {
    name: "sentinels: ~\uE0009\uE001~",
    modes: ["none", "Markdown", "HTML"],
    reason: "F2",
  },
  {
    name: "sentinels: ~y~ &amp;\uE0020\uE003;",
    modes: ["none", "Markdown", "HTML"],
    reason: "F2: no substitution of a forged slot reference",
  },
  {
    name: 'sentinels: `c` <a href="\uE0000\uE001">x</a> ~y~',
    modes: ["none", "Markdown", "HTML"],
    reason: "F2: no cross-scan of a restored attribute",
  },
].map((entry) => ({
  ...entry,
  modes: entry.modes.map((m) => (m === "none" ? undefined : m)),
}));
