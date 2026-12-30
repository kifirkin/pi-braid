---
name: visual-creator
description: "Use when building or restyling a page, screen, game UI or marketing asset that looks generic, flat, cheap or dated, or when palette, type scale, spacing rhythm or hierarchy is undecided and everything is the same size and weight. Chooses exact tokens, layout recipes, mobile constraints and state contracts before code is written. Not for judging a finished render (visual-validator), not for maintaining the token file (design-system), and not for landing-page mechanics (landing-page)."
validated: 2026-12-30
verdict: IMPROVE
governs:
  - design
triggers:
  - ui layout
  - color palette
  - type scale
  - spacing
  - spacing grid
  - visual hierarchy
  - game ui
  - poster
  - brand asset
  - design composition
  - sprite
  - looks ai-generated
  - ai-generated look
  - make it look less generic
---

# Visual Creator

Choose constraints before pixels exist: register, tokens, layout, states and the subtraction pass. `visual-validator` owns measurement and the before/after loop; `design-system` owns `DESIGN.md` and its token export.

## The loop, and where this skill fits

1. **Measure** the untouched artifact with `design_audit` at 320, 390, 768, 1440.
2. **Decide** register, pattern, tokens, layout and states (this file).
3. **Build** the smallest change that serves those decisions.
4. **Re-measure and compare** with the same instrument and widths.
5. **Check** that three decisions are visible; otherwise decide again.

```
design_audit(target: "<url-or-file>", widths: [320, 390, 768, 1440])
```

Two ruler outputs are yours to set and defend:

- **`inventory`**: distinct `fontSizes`, `fontWeights`, `lineHeights`,
  `spacings`, `radii`, `shadows` with `count`, `onGrid`, `inTokens`. An intentional scale is a short list with high counts.
- **`colors[].coverage`**: dominant surface, secondary band and accent must show
  unequal shares. Four colors near 22% each is even soup.

Route check before starting: image model (prompt then read back), HTML/SVG plus headless screenshot (exact type, fastest for UI), plotting library for charts, or supplied file (audit it, do not regenerate). Always read the pixels back using [`_shared/inspect-image.md`](../_shared/inspect-image.md).

## 1. Register and pattern

Name the register first; it is a permission, not a style.

| Register       | Surfaces                                    | Permits                                                                                        |
| -------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| **Experience** | landing, campaign, portfolio, product story | committed color, type risk, motion, art direction; first 1.5s is the deliverable               |
| **Instrument** | dashboard, admin, settings, tool, app UI    | consistency, density, speed, real data, every state; operator opens it for the 11th time today |

Name the surface's job before touching a property. Seven patterns cover most surfaces:

| Pattern       | Question                       | Composition                                     |
| ------------- | ------------------------------ | ----------------------------------------------- |
| **Monitor**   | is anything wrong right now?   | status, alerts, live metrics, priority first    |
| **Operate**   | what do I change, and how?     | command bars, canvas, inspectors, direct action |
| **Compare**   | which of these is best?        | tables, ranked lists, stable scan lanes         |
| **Configure** | how do I set this up safely?   | grouped settings, forms, safe commit area       |
| **Learn**     | what do I need to understand?  | article flow, walkthrough rhythm, progression   |
| **Decide**    | should I act, with what proof? | focused pitch, one dominant action              |
| **Explore**   | what is out there?             | search, filters, maps, reversible discovery     |

A centered hero over three equal cards is a decision when the pattern is **Decide** and the cards are proof. It is absence of a decision for **Monitor** or **Configure**. Pattern first, pixels second.

## 2. Starter token scale

Use these exact values unless the project already has a `DESIGN.md` override. Do not invent one-off values between steps.

### 2.1 Color roles

Dark is the default for instrument surfaces; light is required if any surface supports it.

| Token          | Dark      | Light     | Role                       |
| -------------- | --------- | --------- | -------------------------- |
| `--bg`         | `#0B0F14` | `#F4F6F9` | page                       |
| `--surface`    | `#111821` | `#FFFFFF` | cards, panels              |
| `--surface-2`  | `#17212C` | `#EEF2F7` | raised / input             |
| `--border`     | `#243243` | `#CFD8E3` | dividers, outlines         |
| `--text`       | `#E6EDF5` | `#0B1620` | primary text               |
| `--text-muted` | `#9AA9BA` | `#43566B` | secondary text             |
| `--text-dim`   | `#8493A6` | `#5B6B7D` | metadata, captions         |
| `--accent`     | `#5CC8FF` | `#0A6E7E` | primary action, focus      |
| `--accent-ink` | `#03131C` | `#FFFFFF` | text on accent             |
| `--ok`         | `#3DDC97` | `#0B6B45` | success                    |
| `--warn`       | `#F6C453` | `#8A5300` | caution                    |
| `--danger`     | `#FF8A80` | `#B42318` | error, destructive         |
| `--focus`      | `#5CC8FF` | `#155BE0` | 2px solid ring, 2px offset |

State containers use the state hue at 12% alpha: `--ok-bg: rgba(61,220,151,.12)`, `--warn-bg: rgba(246,196,83,.12)`, `--danger-bg: rgba(255,138,128,.12)`. Verify state text stays >= 4.5:1 on the composite; text on background >= 4.5:1, large text and UI icons >= 3:1.

Palette roles and coverage: neutral/surface 60-70%, primary/accent 10-20%, secondary 5-10%, state colors each under 1%. Pick one hue, use OKLCH when deriving stops, clamp chroma at lightness extremes, never default to indigo `#6366F1`. Give every color a role that appears on real UI.

### 2.2 Typography

Stack: `-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif`; mono: `ui-monospace, "SF Mono", Menlo, monospace`.

| Token     | Size / line-height       | Weight | Use                                     |
| --------- | ------------------------ | ------ | --------------------------------------- |
| `display` | 32 / 40 (mobile 28 / 36) | 700    | hero                                    |
| `h1`      | 24 / 32                  | 700    | page title                              |
| `h2`      | 20 / 28                  | 600    | section / panel title                   |
| `h3`      | 16 / 24                  | 600    | card / modal title                      |
| `body`    | 14 / 22                  | 400    | default UI text                         |
| `body-lg` | 16 / 24                  | 400    | composer, forms, reading copy           |
| `body-sm` | 13 / 20                  | 400    | secondary text, only downward exception |
| `label`   | 12 / 16                  | 600    | buttons, labels, badges                 |
| `meta`    | 12 / 16                  | 400    | timestamps, captions                    |
| `code`    | 12.5 / 18                | 400    | logs, code                              |

Hard rules: **no text below 12px anywhere**; mobile inputs use 16px font size. Every text block carries three levels, not two or four: a **hook** (heading), a **bridge** (qualifying line) and **detail** (body). Adjacent levels sit one step apart; heading-to-body ratio >= 1.5x. Two typefaces maximum unless a third has a written role no other family can do. Body measure 45-75 characters (optimal 66); line-height 1.5 body, 1.1-1.3 headings; cap reading containers at 680-760px.

### 2.3 Spacing, radii, shadows, targets, motion

- Spacing scale: `4, 8, 12, 16, 24, 32, 48, 64` px only. Page padding 16 mobile /
  24 desktop; card padding 12 dense / 16; panel gap 12; section gap 24-32.
- Radii: `sm 4px`, `md 8px`, `lg 12px`, `full 9999px`. No 6/7/9/10/14/16px one-offs.
- Shadows: `--shadow-hairline: 0 1px 2px rgba(0,0,0,.28)`;
  `--shadow-overlay: 0 12px 32px rgba(0,0,0,.45)`. No neon glow on logos/buttons.
- Tap targets: minimum 44x44px in **every** state and width, desktop included;
  8px minimum gap between touch controls.
- Motion: 120ms feedback (press/hover tint), 180ms state change, 240ms
  drawer/overlay, 300ms arrival max; ease-out; exits about 70% of entrance; no bounce. Animate `transform` and `opacity` only. Add a real `prefers-reduced-motion` branch replacing movement with instant/fade while keeping feedback.
- Widths: app shell max 1440 with left rail 240-280 and right rail 320-360;
  showcase wrap max 1100; mobile 390 single column.

## 3. Layout recipes and mobile contract

**Three-pane instrument (desktop >= 1024).** Left rail 240-280 for navigation or feed, center flexible primary task, right rail 320-360 for inspector or telemetry. Panel gaps 12, shell padding 24, independent vertical scroll per pane where useful, sticky pane headers.

**Single column (390 mobile).** Order primary task first: composer or live content before status/metrics rail. The control rail moves below primary content or into a drawer, not above it. No horizontal page scroll; wide tables and code scroll inside their own `overflow-x: auto` container. Page padding 16. No element clips its text (`scrollWidth > clientWidth`); wrap, truncate with title/expand, or reflow.

**Drawer behavior.** Trigger button at least 44x44 with an accessible name; scrim behind; drawer contains a 44x44 close button with `aria-label`; focus moves into drawer, returns to trigger on close, Escape closes; 240ms ease-out with a reduced-motion instant branch. Never hide the only path to a task behind hover.

**Dense tables and lists.** 14px rows, 32-36px dense desktop row height, but any row action button still gets a 44x44 hit area via padding or pseudo-element. Sticky header, right-align numbers, left-align text, truncate long cells with `title` or expand. Collapse 40-card feeds into a summarized scroll region or pagination.

**Mobile hard constraints.**

- No text below 12px; no 9-11px labels or badges.
- Inputs, selects and textareas use 16px font on mobile (prevents iOS zoom);
  never use `maximum-scale=1`.
- Tap targets >= 44x44 in every interactive state; 8px gap.
- No hover-only controls; everything reachable by tab and touch.
- No horizontal page scroll at 320 or 390; no clipped content.
- `prefers-reduced-motion` branch required whenever motion exists.

## 4. Nine states and exact state recipes

A control is designed in nine states; one state is a sketch.

| State        | Has to show                                                 |
| ------------ | ----------------------------------------------------------- |
| **Idle**     | control at rest at real size                                |
| **Hover**    | pointer arrived, on hardware that has one                   |
| **Active**   | press is being received                                     |
| **Focused**  | keyboard is here, visible 2px focus ring                    |
| **Loading**  | action in flight, cannot press twice                        |
| **Empty**    | nothing to show, surface says how to start                  |
| **Error**    | what failed, why if known, next action                      |
| **Disabled** | not available, and why visible                              |
| **Overflow** | more content than the box was drawn for; truncate or scroll |

Copy rules: one verb per button, sentence case, no exclamation points, errors are recovery paths not blame.

Empty state (never blank after connect or idle):

```html
<section class="empty-state" aria-live="polite">
  <h3>No sessions yet</h3>
  <p>Start a session to see activity here.</p>
  <button class="btn-primary">New session</button>
</section>
```

Loading state (fixed height, no layout jump):

```html
<div class="skeleton" aria-busy="true" aria-label="Loading sessions">
  <div class="skeleton-line"></div>
  <div class="skeleton-line"></div>
  <div class="skeleton-line"></div>
</div>
```

Error state (cause + retry, `role="alert"`):

```html
<div class="error-banner" role="alert">
  <strong>Could not load sessions.</strong>
  <span>The service did not respond.</span>
  <button class="btn-secondary">Retry</button>
</div>
```

## 5. Subtraction, anti-patterns, fix order

**Subtraction checklist.** Before adding anything, remove one third of the surface and compare; keep whichever reads faster. Drop unused tabs, panels, metrics, badges and duplicate status pills before adding a new one. Every element added must replace or remove something, or justify its cost in the primary task. Finish by removing the second button, third badge and paragraph restating the heading.

**Machine-made tells.** Ten defaults that read as machine-made: tech gradient; generic tech hue (`#6366F1`); three equal feature tiles; accent rail on every card; unearned blur/frosted glass; stat monument; icon topper above every heading; bounce everywhere; default single-weight type; center stack on every section. One tell is cleanup; several co-occurring in the first viewport is an identity failure requiring a different composition.

**Craft anti-patterns.** Starting with code before decisions; one font at random sizes; spacing off the scale; too many hues; desktop-only layout; changing system values mid-build; deferring P0/P1 fixes.

**Fix order when a render already exists** (lower layers cannot fix higher):

1. Composition: center stack, tile grid, what leads.
2. Color: gradient, category hue, coverage.
3. Type: unchosen family, flat scale, microtype under 12px.
4. Depth: blur without elevation, stat monument.
5. Motion: bounce, entrance on everything, missing reduced-motion.
6. Decoration: icon topper, accent rail.

**Refine move by diagnosis.** flat/safe -> push one committed decision; loud/tiring -> settle (fewer accents, quieter surfaces); cluttered -> strip; breaks on real data -> proof against longest/emptiest/ugliest content; no path to value -> activate a next step from every state; works but no joy -> one small craft surface. Variants: when undecided build 3-4 variants (range 2-6) with same content/flows/states differing in composition, palette, type, edges and depth; a color swap is not a variant.

## 6. Asset generation and verification

Use this template for image-model assets. Replace placeholders; keep negatives and the read-back step.

```
Create <asset type> for <surface/register>.
Subject: <one concrete artifact or scene, no abstract stand-in>.
Composition: <placement, focal point, negative space>.
Palette: use only <hex tokens from DESIGN.md>.
Type: <family, weight; no text if text will be typeset in HTML>.
Lighting/material: <specific, no generic neon glow>.
Constraints: flat solid background, legible at <size>, safe margins.
Avoid: blue-violet gradient, floating glass cards, icon toppers,
generic tech hue, watermark, extra text, illegible microtype.
Read-back required: inspect the generated image, list visible defects,
regenerate once if any negative constraint appears, then attach the final path.
```

**Before/after verification is mandatory.** Run `design_audit` before and after at the same widths and paste the before/after table per `visual-validator`. Zero findings is not done until the three decisions are visible and no mobile hard constraint is violated. Record what was inspected but not changed.

## Boundaries and compact appendix

- `design-system`: authors and exports `DESIGN.md`; raw hex/px outside the token
  file is drift.
- `visual-validator`: measures finished renders, owns the report and table.
- `landing-page`: no-JS mechanics, claim discipline, first-viewport rules.
- Sprites/brand/decorative assets: readable silhouette at 16x16, one head-to-body
  ratio, 8-16 colors retro or 16-32 modern, consistent line weight and shading; brand systems need dark/light/mono/icon lockups and 1x clear space; diagrams need one flow direction, consistent color meaning, 1-2x node spacing. Use only when the task is that asset class; otherwise skip.
