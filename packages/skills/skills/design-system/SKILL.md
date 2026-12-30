---
name: design-system
description: "Use when the look has to be written down before the first UI edit so the next session does not invent it, or when the written style guide and the code no longer match: sessions paint the project a different shade, or tokens have drifted from what pages actually use. Authors DESIGN.md, exports tokens.css and keeps the contract single-source. Not for judging one rendered screen (visual-validator), not for choosing the palette in the first place (visual-creator), and not for landing-page mechanics (landing-page)."
validated: 2026-12-30
verdict: IMPROVE
governs:
  - design
triggers:
  - DESIGN.md
  - design tokens
  - brand identity
  - style guide
  - design system
  - token drift
  - palette drift
  - design brief
  - brand refuses
  - work patterns
---

# Design System

Own one token contract per tree: `DESIGN.md` (YAML tokens plus rationale) exported to `tokens.css` (CSS custom properties). `visual-creator` chooses values; `visual-validator` measures the render. This file writes, exports and enforces the contract.

## Rule 0: DESIGN.md before the first UI edit

Create or refresh `DESIGN.md` **before** changing any UI file, and read it at the start of every UI session. Placement: one source per project/tree, at `<project>/DESIGN.md` or a shared design package path such as `<design-package>/DESIGN.md`. Every page in that tree consumes its exported `tokens.css`; two `DESIGN.md` files in one tree is the drift this file prevents.

**Single-source rule.** Raw hex, rgb or px literals for color, typography, spacing, radii or shadows are forbidden outside the token file and its generated `tokens.css`. Plain CSS/HTML may only use `var(--token)`. A value that must exist is added to `DESIGN.md` first, then exported.

## Starter DESIGN.md template

Adjust values only in `DESIGN.md`, never in page CSS. Prose sections keep this order: Overview, Colors, Typography, Layout & Spacing, Elevation & Depth, Shapes, Components, Do's and Don'ts.

<!-- prettier-ignore -->
```yaml
---
version: alpha
name: <Project Name>
colors:
  bg: "#0B0F14"
  bg-light: "#F4F6F9"
  surface: "#111821"
  surface-light: "#FFFFFF"
  surface-2: "#17212C"
  surface-2-light: "#EEF2F7"
  border: "#243243"
  border-light: "#CFD8E3"
  text: "#E6EDF5"
  text-light: "#0B1620"
  text-muted: "#9AA9BA"
  text-muted-light: "#43566B"
  text-dim: "#8493A6"
  text-dim-light: "#5B6B7D"
  accent: "#5CC8FF"
  accent-light: "#0A6E7E"
  accent-ink: "#03131C"
  accent-ink-light: "#FFFFFF"
  ok: "#3DDC97"
  ok-light: "#0B6B45"
  warn: "#F6C453"
  warn-light: "#8A5300"
  danger: "#FF8A80"
  danger-light: "#B42318"
  focus: "#5CC8FF"
  focus-light: "#155BE0"
typography:
  display: { fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', Inter, system-ui, sans-serif", fontSize: 32px, fontWeight: 700, lineHeight: 40px }
  h1: { fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', Inter, system-ui, sans-serif", fontSize: 24px, fontWeight: 700, lineHeight: 32px }
  h2: { fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', Inter, system-ui, sans-serif", fontSize: 20px, fontWeight: 600, lineHeight: 28px }
  h3: { fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', Inter, system-ui, sans-serif", fontSize: 16px, fontWeight: 600, lineHeight: 24px }
  body: { fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', Inter, system-ui, sans-serif", fontSize: 14px, fontWeight: 400, lineHeight: 22px }
  body-lg: { fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', Inter, system-ui, sans-serif", fontSize: 16px, fontWeight: 400, lineHeight: 24px }
  body-sm: { fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', Inter, system-ui, sans-serif", fontSize: 13px, fontWeight: 400, lineHeight: 20px }
  label: { fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', Inter, system-ui, sans-serif", fontSize: 12px, fontWeight: 600, lineHeight: 16px }
  meta: { fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', Inter, system-ui, sans-serif", fontSize: 12px, fontWeight: 400, lineHeight: 16px }
  code: { fontFamily: "ui-monospace, 'SF Mono', Menlo, monospace", fontSize: 12.5px, fontWeight: 400, lineHeight: 18px }
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 24px
  xxl: 32px
  xxxl: 48px
  huge: 64px
rounded:
  sm: 4px
  md: 8px
  lg: 12px
  full: 9999px
components:
  button-primary: { backgroundColor: "{colors.accent}", textColor: "{colors.accent-ink}", typography: "{typography.label}", rounded: "{rounded.md}", padding: "{spacing.md}", height: 44px }
  button-secondary: { backgroundColor: "{colors.surface-2}", textColor: "{colors.text}", typography: "{typography.label}", rounded: "{rounded.md}", padding: "{spacing.md}", height: 44px }
  button-danger: { backgroundColor: "{colors.danger}", textColor: "{colors.bg}", typography: "{typography.label}", rounded: "{rounded.md}", padding: "{spacing.md}", height: 44px }
  input: { backgroundColor: "{colors.surface-2}", textColor: "{colors.text}", typography: "{typography.body-lg}", rounded: "{rounded.md}", padding: "{spacing.md}", height: 44px }
  card: { backgroundColor: "{colors.surface}", textColor: "{colors.text}", rounded: "{rounded.lg}", padding: "{spacing.lg}" }
  badge: { backgroundColor: "{colors.surface-2}", textColor: "{colors.text-muted}", typography: "{typography.label}", rounded: "{rounded.full}" }
---
```

Rationale template: Overview names personality, audience, register and the seven patterns each surface serves; Colors explains role coverage and light/dark; Typography explains the three-level rule and 12px floor; Layout & Spacing states the 4px grid, 44px targets and 390 single-column order; Elevation & Depth states the two shadows and z-order; Shapes states the four radii; Components lists states; Do's and Don'ts lists refused machine-made tells and replacements.

Constraints encoded: no text below 12px; mobile inputs 16px; spacing only `4, 8, 12, 16, 24, 32, 48, 64`; radii only `4, 8, 12, 9999`; tap targets >= 44px in every state; motion 120/180/240/300ms with a real `prefers-reduced-motion` branch. Light values use the `-light` suffix; keep semantic names stable.

## CSS custom properties bridge

`DESIGN.md` is not read by the browser. Export it to `tokens.css` and commit the generated file; never hand-edit generated CSS. Use the repo's pinned export script (or a small local script that reads YAML front matter without adding a dependency):

```bash
node <export-script> DESIGN.md tokens.css
```

Expected bridge shape:

```css
:root {
  --bg: #0b0f14;
  --surface: #111821;
  --surface-2: #17212c;
  --border: #243243;
  --text: #e6edf5;
  --text-muted: #9aa9ba;
  --accent: #5cc8ff;
  --accent-ink: #03131c;
  --focus: #5cc8ff;
  --space-md: 12px;
  --radius-md: 8px;
  --shadow-hairline: 0 1px 2px rgba(0, 0, 0, 0.28);
  --shadow-overlay: 0 12px 32px rgba(0, 0, 0, 0.45);
}
@media (prefers-color-scheme: light) {
  :root {
    --bg: #f4f6f9;
    --surface: #ffffff;
    --surface-2: #eef2f7;
    --border: #cfd8e3;
    --text: #0b1620;
    --text-muted: #43566b;
    --accent: #0a6e7e;
    --accent-ink: #ffffff;
    --focus: #155be0;
  }
}
```

CSS/HTML then uses `color: var(--text)` and `padding: var(--space-md)` only. A raw hex or px value in a page stylesheet fails review unless `DESIGN.md` prose declares the exception.

## Enforcement workflow

1. Create or refresh `DESIGN.md` before the first UI edit; diff it on token changes.
2. Export `tokens.css`; confirm every consumed variable exists.
3. Run the token lint and diff with the pinned CLI if the repo pins it:
   `npx @google/design.md@<pinned-version> lint DESIGN.md` and `diff OLD.md NEW.md`. If the CLI is not pinned, do not add an unpinned `npx` call; parse the file with the repo's own check instead.
4. Run the rendered audit with the token file:

   ```
   design_audit(target: "<url-or-file>", design_md: "<DESIGN.md>", widths: [320, 390, 768, 1440])
   ```

   `design_audit` reads colors, typography (including fontFamily), spacing, rounded and components; token-family parsing is being extended alongside this skill, so report a family your installed version does not inspect as unverified rather than green. `inventory.*[].inTokens: false` is drift; `null` means no comparable section. Read `inventory.fontSizes` and `findings.offGrid` (off-grid inventory values, not element alignment) at every width, and check every `inTokens` flag. Compare token values against rendered inventory to find tokens nothing paints.

5. Compare the rendered screen with the baseline from `visual-validator` at all
   widths; green token lint over an unmeasured page proves nothing.
6. Add the token check to CI so a raw hex/px or missing token fails the build.

## Drift table

| Drift                         | Action                                                                     |
| ----------------------------- | -------------------------------------------------------------------------- |
| Unauthorized color in UI      | Replace with nearest token; if essential, add token first, then export     |
| Non-scale spacing             | Snap to nearest spacing token; add to scale only if frequent and essential |
| Off-grid radius/shadow        | Replace with `sm/md/lg/full` or one of the two shadow tokens               |
| Wrong component token         | Use named variant; add hover/active/disabled tokens as needed              |
| Missing component type        | Add component tokens; never leave a component tokenless                    |
| Raw hex/px outside tokens.css | Move value to DESIGN.md, regenerate tokens.css, use var()                  |
| Prose / token mismatch        | Update tokens and prose together; tokens are normative                     |
| Light/dark mismatch           | Same semantic names, different values; audit both modes                    |

## Anti-patterns and boundaries

Tokens without prose leave future sessions guessing; prose without tokens lets agents invent values; more than 12-15 colors is unmaintainable; no component tokens means invented buttons and cards; light-only leaves dark to chance; every color needs an on-color; renaming tokens breaks references (values change, names stay); zero drift logging lets inconsistency compound.

`visual-creator` chooses palette/scale/composition; `visual-validator` owns the measure-decide-build-remeasure loop and report; `landing-page` owns no-JS page mechanics. This skill owns the file, its export and token enforcement.
