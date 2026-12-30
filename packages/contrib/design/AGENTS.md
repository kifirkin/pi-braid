<!-- status: current -->

# design

Measurement tools for rendered pages: `design_audit` (the ruler),
`design_board` (variant comparison) and `visual_judge` (advisory vision model).
The pure half lives in `tokens.ts`, `colors.ts` and `audit/*.ts`; the browser
half lives in `adapter/*.ts`; tool registration and I/O live in `index.ts`.

## Boundary

- Pure token parsing and snapshot measurement stay in this module. No browser
  dependency is added to the audit path, and no external dependency is added at
  all.
- `adapter/capture.ts` records computed styles and document metadata only. It
  never decides a verdict.
- `audit/measure.ts` never launches a browser; recorded snapshots can be
  measured on a machine with no Chrome.

## Token parsing (`tokens.ts`)

`parseDesignTokens` reads YAML front matter and fenced YAML blocks and returns
comparable values for:

- `typography.*.fontSize`, `fontWeight`, `lineHeight`, `fontFamily`
  (font stacks are normalised; comparisons are case-insensitive by full stack
  or primary family);
- `spacing.*` and `rounded.*` in px;
- `colors.*` plus literal colours under `components.*`, normalised to
  canonical `#rrggbb` or `#rrggbbaa`;
- `components` top-level names.

When a section is absent, the corresponding `inTokens` field is `null` rather
than `false`, so a project without colour tokens is not accused of drift.

## Snapshot style and metadata (`adapter/capture.ts`)

Recorded style fields include `fontFamily`, `borderColor` (only when a border
is painted) and `outlineColor` (only when an outline is painted). Nodes also
carry optional `textContent` for headings, `accessibleName` for interactive
controls, and `media` metadata for `img` and `video`. The snapshot root carries
optional `reducedMotion`, `focus` and `fontChecks` probes. Older snapshots
without these fields remain valid: dependent checks report `null` or skip.

## Audit output (`audit/types.ts`, `audit/measure.ts`)

Existing fields keep their names. Added fields:

- `inventory.fontFamilies`: distinct normalised font stacks with `inTokens`.
- `inventory.colorValues`: distinct text/background/border/outline colours
  with `inTokens` (when `colors` is declared).
- `tinyText[]`: visible text nodes below `minimumFontPx` (default 12px), with
  path, snippet and size.
- `clippedText[]`: text-bearing boxes whose `scrollWidth > clientWidth + 1`.
- `headings[]`, `missingH1`, `controls`, `unlabeledControls[]`: heading
  outline and accessible-name checks. Legacy snapshots without
  `accessibleName` are not flagged as unlabeled.
- `media`: image/video counts and findings (`missing-alt`, `broken`,
  `missing-poster`, `missing-controls`).
- `reducedMotion`: `supported`, `prefersReducedMotion`, `activeAnimationCount`,
  `definesReducedMotion` and `finding` (true when animations are present and no
  `prefers-reduced-motion` rule was found). These are best-effort probes.
- `focus.focusVisibleRules`: static count of stylesheet rules mentioning
  `:focus` or `:focus-visible`; it does not prove a visible focus indicator.
- `fontLoads[]`: primary family to `document.fonts.check` verdict, best effort.
- `findings` adds `tinyText`, `clippedText`, `unlabeledControls`, `missingH1`,
  `media`, `motion`, `fonts` on top of the prior counts.

`offGrid` counts distinct values whose font size is off the type scale or whose
spacing is off the grid step. It is not an element-alignment measurement.
Text overlap detection and visual focus-state verification are not implemented
because they need layout/state probing that would add flakiness.

## Verification

- `node --test packages/contrib/test/design/*.test.mjs`
- `npx tsc -p packages/contrib/tsconfig.json --noEmit`
- Fixtures under `packages/contrib/test/design/fixtures` are recorded snapshots;
  the gate runs without a browser. Use `record-fixtures.mjs` only when a fixture
  page changes.
