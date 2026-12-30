---
name: visual-validator
description: "Use when a finished visual has to be judged rather than made: a screenshot of a page at phone width, a sprite or icon that turns into a blob at small size, a slide unreadable from the back, or text that fails against its background. Owns the design loop: measure with design_audit, decide in writing, build, re-measure, compare. Reports P0/P1/P2 with a measurable delta. Not for choosing the palette (visual-creator), not for authoring the token contract (design-system), and not for landing-page mechanics (landing-page)."
triggers:
  - "visual validation"
  - "design critique"
  - "sprite analysis"
  - "UI audit"
  - "image quality check"
  - "review this screenshot"
  - "why it looks bad"
  - "design defects"
  - "why does it look generic"
  - "ai design tells"
  - "design smells"
validated: 2026-12-30
verdict: IMPROVE
governs:
  - document
  - design
---

# Visual Validator

Evidence-based critique for a visual that already exists. `visual-creator` chooses values; `design-system` owns the token file; this skill owns the measure-decide-build-remeasure-compare loop and the report.

## The loop (owned here)

1. **Measure before anything changes.** Run `design_audit` at 320, 390, 768 and 1440. Pass `design_md:` when the project keeps tokens away from the target;
   pass `screenshot_dir:` to relocate full-page PNGs. Keep JSON and PNGs.

   ```
   design_audit(target: "<url-or-file>", widths: [320, 390, 768, 1440])
   ```

2. **Decide in writing.** Name the type step, color role table, spacing rhythm
   and component shape before editing.
3. **Build the smallest change that serves those decisions.**
4. **Re-measure** with the same instrument, target and widths.
5. **Compare** in a pasted before/after table, one row per metric per width.

| Metric (`design_audit` field)                         | Before | After |
| ----------------------------------------------------- | ------ | ----- |
| `findings.total` per width                            |        |       |
| `contrast.failures[]` count and failing `path`s       |        |       |
| `overflow[]` count at 320 and 390                     |        |       |
| `tapTargets[]` count                                  |        |       |
| distinct `inventory.fontSizes` / `spacings` / `radii` |        |       |
| `colors[].coverage` for dominant, secondary, accent   |        |       |
| `inventory.*[].inTokens: false` rows                  |        |       |

**Claims the loop refuses.** No design claim without a pasted table; "looks better" is an impression. Zero findings is not done until three identity decisions are visible in the render and the numbers moved as predicted, or a decision was deliberately reverted with the reason recorded. A check not run is reported unverified, never green. Inspected is not fixed. An audit pass does not edit files.

## The ruler: fields and limits

`design_audit` returns `widths[]`, one entry per width, and an audit-level `findings` equal to the narrowest width's. Read `findings` at every width.

| Field                          | What it answers                                                                                                                                                                    |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contrast.checked` / `skipped` | Text-bearing elements measured / not measurable                                                                                                                                    |
| `contrast.failures[]`          | Failing pairs with `path`, `text`, `foreground`, `background`, `ratio`, `required`, `fontSizePx`, `fontWeight`                                                                     |
| `overflow[]`                   | Elements crossing the viewport (`scroll` or `viewport`) with `path`, `right`, `scrollWidth`, `clientWidth`. This is viewport/scrollbox overflow, **not element-overlap detection** |
| `tapTargets[]`                 | Controls under 44x44 with `path`, `width`, `height`                                                                                                                                |
| `inventory`                    | Distinct font/spacing/radius/shadow values with `count`, `onGrid`, `inTokens`                                                                                                      |
| `findings`                     | `contrast`, `offGrid`, `missingTokens`, `tapTargets`, `overflow`, `total`                                                                                                          |
| `documentHeight`               | Page height at that width                                                                                                                                                          |

Correct reading of `findings.offGrid`: it counts **distinct spacing, radius and similar inventory values off the 4px grid**, not element alignment against a grid or container edge. Do not report it as "misaligned elements".

Two measurement caveats to state in every report:

- **Gradient and image backgrounds are approximated** from computed
  `background-color` only. A page whose contrast sits on a gradient or image without a solid base color can report misleading ratios; verify by sampling the PNG or add a base color before claiming contrast passes.
- **Overflow is not overlap.** `overflow[]` catches viewport or scrollbox
  crossings; overlapping siblings and clipped text need the screenshot or a dedicated box check.

## What the ruler cannot see

| Area                   | Why the ruler misses it                                |
| ---------------------- | ------------------------------------------------------ |
| Focus ring             | Exists only on focus; unfocused render has none        |
| Keyboard path          | A sequence of interactions, not a paint property       |
| Accessible names       | Lives in the markup tree, not pixels                   |
| Form labels and errors | Semantics and announcement, not layout                 |
| Zoom and reflow        | Tool sets a viewport; it does not enlarge text at 200% |
| Landmarks and headings | Document structure has no visual signature             |
| Live regions           | An announcement happens in time, not in a frame        |

Cover the rest with a keyboard-only pass (every task completed in order with a visible focus ring), a listening pass (names, states and errors announced with their field), and a state walk. Native elements first, ARIA last. HIGH on sight: no focus ring, no keyboard path, color as the only signal.

**Font load.** A named family is a request. Verify the computed font of a real element or the letterforms in the PNG; a silent fallback means the chosen typeface was never seen.

**Motion.** Does motion reveal state or decorate every enter; is there a real `prefers-reduced-motion` branch; is there a bounce.

### State walk procedure

Walk all nine states for each interactive control: idle, hover, active, focused, loading, empty, error, disabled, overflow. Use a script or CDP session to focus and hover real controls, then capture screenshots and computed outline/color.

```js
// Run in the page via CDP or browser_eval when available.
const focusables = [
  ...document.querySelectorAll(
    'a[href],button,input,select,textarea,[tabindex]:not([tabindex="-1"])',
  ),
];
const walk = focusables.slice(0, 30).map((el) => {
  el.focus();
  const s = getComputedStyle(el);
  return {
    tag: el.tagName,
    name: el.getAttribute("aria-label") || el.textContent.trim().slice(0, 40),
    outline: s.outline,
    boxShadow: s.boxShadow,
    minTarget: el.getBoundingClientRect().height,
  };
});
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const animated = [...document.querySelectorAll("*")].filter((el) => {
  const s = getComputedStyle(el);
  return s.animationName !== "none" || s.transitionDuration !== "0s";
}).length;
console.table(walk);
console.log({ reduced, animated });
```

Trigger loading/empty/error paths through the real UI or a controlled fixture; if a state cannot be triggered, mark it unverified, not passing.

## Baseline compare and cross-surface consistency

**Baseline compare workflow.** Before edits, save the audit JSON to a named baseline and keep screenshots at the same widths. After edits, run the same command and diff structured JSON:

```text
# Before: run design_audit(target: "<url-or-file>", widths: [320, 390, 768, 1440])
# Save its returned JSON as baseline.json and keep PNGs at each width.
# After: same target, widths and design_md -> after.json.
# Diff structured fields: node <json-diff-script> baseline.json after.json
```

Compare same widths and same target; report new or worsened findings as regressions and resolved findings as removals. Attach before/after screenshot paths at 390 and 1440.

**Cross-surface consistency.** When more than one surface ships in a tree, run the audit on each against the same `DESIGN.md` and compare: palette tokens, component shapes, type scale, spacing, focus ring, motion branch, state copy. Inconsistent focus rings, radii, or control heights across screens are P1 findings even if each screen passes alone.

## Report format

```markdown
## DESIGN AUDIT: <target>

### 1. VERDICT

One sentence, with score and what would move it.

### 2. TRIAGE

P0 - critical: issue, measured evidence, exact fix value.
P1 - major: issue, measured evidence, exact fix value.
P2 - minor: issue, fix.

### 3. ACTIONABLE FIX LIST

1. `[P0]` specific change with token/value

### 4. BEFORE / AFTER

<comparison table from The loop>
### 5. IDENTITY
Three visible decisions; "none visible" is a finding.
### 6. NOT MEASURED
Every unrun check by name and reason.
### 7. CONSISTENCY
Cross-surface token/component deltas, or "single surface".
```

Default report snippet from tool JSON (fill only measured numbers):

```text
widths: 320/390/768/1440
findings.total per width: <from findings>
contrast: <checked> checked, <skipped> skipped, <failures> failures
overflow: <count> by width; paths: <overflow[].path>
tapTargets: <count>; worst: <path> <width>x<height>
inventory: <n> font sizes, <n> spacings, <n> radii; inTokens:false: <n>
caveats: gradients/images approximated from computed background-color;
offGrid counts off-grid inventory values, not element alignment.
```

## Method: how each number is obtained

| Metric           | Instrument                                                 | If missing                                     |
| ---------------- | ---------------------------------------------------------- | ---------------------------------------------- |
| The image        | Read the file; image path reaches the model as attachment  | Ask for file/crop                              |
| PDF page         | `document_screenshot` renders to PNG; read that            | Ask for screenshot                             |
| Rendered page    | `design_audit` at 320, 390, 768, 1440 with JSON and PNGs   | Name width not rendered; no eyeball substitute |
| Dimensions       | File pixel size or attachment report                       | Say unknown                                    |
| Colors and share | `colors[].coverage` from `design_audit`, else count pixels | State percentages unmeasured                   |
| Contrast         | WCAG luminance `(L1+0.05)/(L2+0.05)`                       | Compute arithmetic; do not eyeball             |
| Spacing variance | Distinct gaps measured and count off scale                 | Name unmeasured gaps                           |
| Alignment offset | Element x/y edges against container axis                   | Report only visible off-axis                   |

Two rules outrank the table: **never state a hex, ratio, or percentage you did not measure**; and **name the metric that drove severity** (P0 blocks use, P1 costs comprehension, P2 polish). A score is a summary, not an argument: state what moves it; a surface with no focus ring does not score well on accessibility because everything else is tidy.

## Anti-patterns

"Looks better" without measurement; vague advice without values; invented hex, ratio or percentage; before/after claimed without the table; clean audit called a finished design; P0=0 as stopping rule; ignored critical evidence; unrun check marked healthy; fix claimed from the diff instead of the re-measured render; reading `offGrid` as element alignment; claiming contrast over a gradient from the solid fallback alone.

Choosing values is `visual-creator`; writing the token contract is `design-system`; landing-page mechanics are `landing-page`.
