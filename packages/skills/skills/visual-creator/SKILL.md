---
name: visual-creator
description: "Use when a page, screen, game UI or marketing asset looks generic, flat, cheap or dated, or when its palette, type scale, spacing rhythm or hierarchy is still undecided and everything is the same size and weight. Chooses those identity decisions before anything is built. Not for judging a finished render (visual-validator), not for writing the token file (design-system), and not for landing-page mechanics (landing-page)."
validated: 2026-10-27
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

Create visuals that stand up to professional critique. This skill pairs with visual-validator: create first, then validate.

---

## The loop, and this skill's place in it

`visual-validator` owns the design loop: measure with `design_audit`, decide the
identity in writing, build, re-measure, compare. This skill is its **decide**
step - the palette, type scale, spacing rhythm and hierarchy are the decisions
that loop writes down before anything is built. The loop lives in that file;
follow it from there.

Two of the ruler's outputs are yours to set and to defend:

- **`inventory`** - the distinct `fontSizes`, `fontWeights`, `lineHeights`,
  `spacings`, `radii` and `shadows` in use, each with `count`, `onGrid` and
  `inTokens`. An intentional scale is a short list with high counts; a soup is
  twenty values at count 1.
- **`colors[].coverage`** (and `coverageTotal`) - the share of the page each
  painted colour owns. A dominant surface, a secondary band and an accent should
  show up as unequal percentages. Four colours at roughly 22% each is an even
  soup with no hierarchy, whatever the palette looks like in isolation.

Run the audit at its defaults (320, 390, 768, 1440) before you decide:

```
design_audit(target: "<url-or-file>")
```

The scale you choose is then the one the render needs, and the same call runs
again after you build.

### How the artifact gets made

This skill chooses constraints; it does not render. Name the route you have
before you start, because the choice changes the constraints:

- **An image model** in your toolset: prompt it, then read the result back.
- **HTML or SVG plus a headless screenshot**: fastest for UI, exact for type.
- **A plotting library**: for charts and diagrams (see the figure rules in
  `paper-writer`).
- **A file the user supplies**: audit it, do not regenerate it.

Whichever route you use, the last step is the same: get the pixels in front of
you and look. [`_shared/inspect-image.md`](../_shared/inspect-image.md) says how
when the harness ships no image tool.

---

## 1. Universal Design Principles

These apply to every visual domain. Internalize them.

### 1.1 Hierarchy: Make the Important Loud

| Technique        | How                         | Application                              |
| ---------------- | --------------------------- | ---------------------------------------- |
| Size contrast    | Largest = most important    | Headlines > subheads > body > captions   |
| Weight contrast  | Bold > regular > light      | Primary actions > secondary > tertiary   |
| Color saturation | Bright > muted > neutral    | CTAs use accent; backgrounds recede      |
| Spatial position | Top-left / center = primary | Hero section first, footer last          |
| Isolation        | Alone = important           | A single button with generous whitespace |

**Rule**: If two elements compete for attention, one is wrong. Decide which matters more and make it clearly dominant.

### 1.2 Alignment: Create Order

- **One alignment axis per container**: pick left, center, or right - mixing creates chaos
- **Grid alignment**: every element should snap to something
- **Baseline alignment**: text on different rows should share a baseline rhythm
- **Edge alignment**: card edges, image edges, and text boundaries should form clean lines

**Rule**: If an element is off-grid by less than 50% of your spacing unit, snap it. If more, it's intentional.

### 1.3 Contrast: Ensure Legibility

- **Text on background**: minimum 4.5:1 for body text (WCAG AA), 3:1 for large text
- **Adjacent colors**: at least 30% perceptual difference between adjacent regions
- **Interactive vs static**: interactive elements should look different from static ones
- **Hierarchy through contrast**: use weight, size, AND color contrast together, never one alone

### 1.4 Repetition: Build Consistency

- **Spacing rhythm**: use a consistent scale (4, 8, 12, 16, 24, 32, 48, 64px)
- **Corner radius**: 2-3 radii max for the entire system (e.g., sm=4, md=8, lg=12, full=9999)
- **Color reuse**: never use a color once - every color earns its place by appearing in multiple places
- **Component patterns**: similar things look similar; different things look different

### 1.5 White Space: Let Content Breathe

- **Macro space**: section padding, margins, gutters - use your spacing scale generously
- **Micro space**: padding inside cards, button internal padding, text line-height
- **Negative space**: empty areas between elements create visual structure - they're not wasted
- **Density calibration**: cut what the layout does not need. Compare the screen against a version with one third fewer elements; keep whichever reads faster. There is no universal percentage.

---

## 2. Color Theory & Palette Creation

### 2.1 Core Palette Structure

Every palette needs these roles:

| Role          | Purpose                      | Saturation      | Coverage |
| ------------- | ---------------------------- | --------------- | -------- |
| **Primary**   | Brand color, main actions    | Medium-high     | ~10-20%  |
| **Secondary** | Secondary actions, accents   | Medium          | ~5-10%   |
| **Tertiary**  | Rare accents, highlights     | High or low     | ~2-5%    |
| **Neutral**   | Backgrounds, text, borders   | Low (near-gray) | ~60-70%  |
| **Surface**   | Containers, cards, modals    | Very low        | varies   |
| **Error**     | Destructive actions, errors  | High red        | <1%      |
| **Success**   | Confirmations, active states | Medium green    | <1%      |
| **Warning**   | Alerts, caution              | Medium amber    | <1%      |
| **Focus**     | Focus rings, keyboard state  | High            | <1%      |

Coverage is not naming. The split above decides how much of the page each role
owns; the names a surface has to answer to are the page itself (`canvas`),
containers (`surface`), text, borders, the action color, `focus`, and the three
states. Each one has to appear on real UI (navigation, page header, body,
controls, cards, forms, states) before the palette counts as applied, and a role
with no name is a value the next session picks differently.

### 2.2 Palette Generation Rules

- **Start from a single source**: pick one hero color, derive everything else
- **Commit before the hue**: whisper, statement, conversation or flood, in that order of how much of the page the hue owns
- **Use OKLCH**: perceptual lightness, so equal steps look equal and a hue moves without dragging its brightness with it
- **Clamp chroma at the lightness extremes**: near L 0 and L 1 the gamut has almost no chroma to give, so saturation there clips
- **Never default to indigo**: `#6366F1` is the industry's median, not this product's decision
- **Palette depth**: each color gets at least 4 stops (50/100/200/.../900 or container/on-container/fixed-dim)
- **Neutral temperature**: match neutrals to your primary hue temperature (warm primary → warm grays), and give them a trace of the brand hue: a pure gray beside a committed color reads as a page that was never finished
- **Contrast guarantees**: ensure on-primary vs primary passes WCAG AA (4.5:1). If not, adjust lightness
- **Accent contrast**: accent colors should contrast with both the primary and neutral palettes

The commitment level decides how much of the page the hue owns. Whisper keeps
it in accents and states; statement gives it one committed block; conversation
lets it and its neutrals carry the page and every state; flood makes the hue the
surface itself. Choosing the hue first leaves that undecided.

Lightness first, then chroma, then hue. OKLCH's lightness is perceptual, so
equal steps look equal; HSL's is arithmetic, and two hues at the same L and S
read at different brightnesses, which is how a consistent palette ends up with
one color that shouts. Indigo is the median answer, and the median is exactly
what a palette has to beat.

### 2.3 Color Harmony Reference

| Scheme              | Structure                       | Best For              | Pitfall                            |
| ------------------- | ------------------------------- | --------------------- | ---------------------------------- |
| Monochromatic       | Single hue, varying L/S         | Minimalist, data viz  | Can feel flat without texture      |
| Analogous           | Adjacent hues (30-60°)          | Calm, cohesive brands | Low energy, needs contrast         |
| Complementary       | Opposite hues (180°)            | High energy, games    | Can be jarring if equal saturation |
| Split-complementary | Base + 2 adjacent to complement | Most UI               | Safe, versatile, rarely wrong      |
| Triadic             | 3 evenly spaced (120° apart)    | Bold, creative        | Hard to balance saturation         |
| Tetradic            | 2 complementary pairs           | Rich, complex         | High risk of chaos                 |

**For UI, start with split-complementary or analogous + one accent. For games, complementary or triadic.**

### 2.4 WCAG Compliance Checklist

- Text on solid background: ≥4.5:1 (AA normal), ≥3:1 (AA large), ≥7:1 (AAA normal)
- Non-text contrast (UI components, icons): ≥3:1 against adjacent colors
- Focus indicators: ≥3:1 contrast against unfocused state
- Color information: never rely solely on color - add icons, patterns, or labels
- Color vision: check deuteranopia, protanopia and tritanopia, role by role against the surface each one sits on. `design_audit` does not simulate color-vision deficiency, so an unchecked palette is unverified, not color-safe

---

## 3. Typography Systems

### 3.1 Type Scale

Build a modular scale. Good starting points:

| Step    | Size (rem)         | Weight  | Application                     |
| ------- | ------------------ | ------- | ------------------------------- |
| Display | 2.5-3.5 (40-56px)  | 700-800 | Hero headlines, splash screens  |
| H1      | 2.0-2.5 (32-40px)  | 600-700 | Page titles                     |
| H2      | 1.5-2.0 (24-32px)  | 600     | Section headers                 |
| H3      | 1.25-1.5 (20-24px) | 600     | Card titles                     |
| Body    | 1.0 (16px)         | 400     | Primary reading                 |
| Body-sm | 0.875 (14px)       | 400     | Secondary text, metadata        |
| Caption | 0.75 (12px)        | 400-500 | Labels, timestamps, small print |

**Scale ratio**: 1.25 (major third) or 1.333 (perfect fourth). Pick one and use it.

A block of text carries three levels, not two and not four: a **hook** (the
heading that names the block), a **bridge** (the line that qualifies it) and
**detail** (the body, at the base size). Adjacent levels sit one step of the
chosen ratio apart, and the heading-to-body floor in §3.3 still governs the
widest gap. A block with a heading and a body and nothing between them has no
bridge, and the reader supplies their own.

### 3.2 Font Pairing

| Pairing Style        | Headline Font                    | Body Font               | Vibe                         |
| -------------------- | -------------------------------- | ----------------------- | ---------------------------- |
| Classic serif + sans | Serif (Playfair, Merriweather)   | Sans (Inter, Open Sans) | Editorial, trustworthy       |
| Modern sans + sans   | Display sans (Plus Jakarta Sans) | Workhorse sans (Inter)  | Contemporary, clean          |
| Mono accent + sans   | Monospace (JetBrains Mono)       | Sans (Inter)            | Technical, developer-focused |
| Single family        | Same family, different weights   | Same family             | Safe, consistent, scalable   |

**Rules**: two typefaces is the default. A third is allowed only when each of
the three has a role the other two cannot do - display, body, UI - and the role
is written down; three families that differ only in mood are a system nobody
chose. Never pair two serifs or two display fonts. Use weight variation within a
family before reaching for a second family.

### 3.3 Readability Engineering

- **Line length**: 45-75 characters per line (optimal: 66)
- **Line height**: 1.5 for body text, 1.1-1.3 for headings
- **Paragraph spacing**: 1× the line height (so 24px gap for 16px/1.5 body)
- **Measure**: on wide screens, cap max-width of text containers to ~700px
- **Hierarchy enforcement**: heading vs body size ratio should be ≥1.5× (never 1.25× or less)

---

## 4. Layout & Composition

### 4.1 The two registers

Name the register before the composition. The request's own language names it
first, then the surface being worked on.

| Register       | Surfaces                                         | What it permits                                                                                                                                     |
| -------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Experience** | landing page, campaign, portfolio, product story | committed color, typographic risk, ambitious motion, art direction: the first 1.5 seconds are the deliverable                                       |
| **Instrument** | dashboard, admin panel, settings, tool, app UI   | consistency, density, speed, real data and every state: the bar is an operator opening it for the eleventh time today and moving without hesitation |

The register is a permission, not a style. In the experience register a
composition may spend attention on arrival; in the instrument register arrival
happens once and every visit after it is work. A landing page judged by operator
speed is as wrong as a settings screen judged by its first impression.

### 4.2 Name the surface's job before the pixels

Before any visual property is touched, name what the surface exists to do, and
let the composition follow from it. Seven patterns cover most surfaces:

| Pattern       | Question it answers                       | Composition it implies                             |
| ------------- | ----------------------------------------- | -------------------------------------------------- |
| **Monitor**   | is anything wrong right now?              | status, alerts, live metrics, priority at a glance |
| **Operate**   | what do I change, and how?                | command bars, canvas, inspectors, direct action    |
| **Compare**   | which of these is best?                   | tables, matrices, ranked lists, stable scan lanes  |
| **Configure** | how do I set this up without breaking it? | grouped settings, forms, a safe commit area        |
| **Learn**     | what do I need to understand?             | article flow, walkthrough rhythm, progression      |
| **Decide**    | should I act, and with what proof?        | focused pitch, one dominant action                 |
| **Explore**   | what is out there?                        | search, filters, maps, reversible discovery        |

A centered hero over three equal cards is a decision when the pattern is
**Decide** and the cards are the proof. It is the absence of a decision when the
pattern is **Monitor** or **Configure**, and the pattern is what says so. The
same rule covers a card grid where a rail belongs and a rail where a table
belongs: pattern first, pixels second.

### 4.3 Grid Systems

| Grid Type     | Structure                     | Best For                             |
| ------------- | ----------------------------- | ------------------------------------ |
| Single column | 1 column, max-width container | Articles, reading-focused            |
| 2-column      | Sidebar + main                | Dashboards, docs                     |
| 4-column      | 4 equal cols (mobile)         | Mobile-first apps                    |
| 12-column     | 12 flexible cols              | Desktop-first, complex layouts       |
| Card grid     | Rectangular cells with gap    | Galleries, product lists, dashboards |
| Full bleed    | Edge-to-edge                  | Marketing, hero sections, games      |

### 4.4 Spacing Scales

Pick one scale and use it everywhere:

| Name         | Base | Scale                                    |
| ------------ | ---- | ---------------------------------------- |
| **4px grid** | 4px  | 4, 8, 12, 16, 20, 24, 32, 40, 48, 64, 80 |
| **8px grid** | 8px  | 8, 16, 24, 32, 40, 48, 64, 80, 96, 128   |
| **Modular**  | 8px  | 8, 12, 16, 24, 36, 48, 72, 96, 144       |

**Recommendation**: use 8px grid for web UI (it divides cleanly into 4 for fine-tuning). Use 4px for game UI where pixel-precision matters.

### 4.5 Composition Laws

- **Rule of thirds**: key elements on intersection lines or lines themselves
- **Golden ratio (1.618:1)**: use for aspect ratios (16:10 ≈ 1.6 is close), image crops, section proportions
- **F-pattern**: for text-heavy layouts, align important content to top-left and left edge
- **Z-pattern**: for promotional layouts, place key elements on the Z path (top-left → top-right → bottom-left → bottom-right)
- **Visual weight balance**: a large light element balances a small dark one at equal distance from center

### 4.6 Responsive Breakpoints (Web)

| Breakpoint | Width       | Layout                     |
| ---------- | ----------- | -------------------------- |
| Mobile     | < 640px     | 4 columns, single-panel    |
| Tablet     | 640-1024px  | 8 columns, two-panel       |
| Desktop    | 1024-1440px | 12 columns, multi-panel    |
| Wide       | > 1440px    | 12 columns + max-width cap |

**Adapt the interface, never amputate the feature.** The breakpoints are
separate compositions of one surface, not one composition that shrinks. At phone
width the primary task still completes, the thumb reaches what matters, and the
safe areas are respected. A desktop layout that merely narrows has not been
designed at the small width; it has been squeezed into it.

**Never gate functionality behind hover.** A hover-only control is unreachable
on a phone, unreachable by keyboard, and invisible to anyone who does not sweep
the pointer across the page looking for what might be there.

**Form controls at 1rem on small screens.** A form control under 16px triggers
the iOS Safari zoom on focus: the page jumps sideways and the reader pinches
back before typing. The fix is the font size, never `maximum-scale=1`, which
suppresses the zoom and takes the magnifier away with it.

---

## 5. Motion, States and Copy

### 5.1 Motion: six moments, one system

A motion system covers six moments. A pass that animates only the first has
decorated the page instead of telling the reader anything.

| Moment       | Where it appears                |
| ------------ | ------------------------------- |
| **Arrival**  | a section or its content enters |
| **Feedback** | press, hover, focus             |
| **Overlay**  | menu, drawer, dialog            |
| **Waiting**  | load, progress                  |
| **Outcome**  | success, error                  |
| **Reduced**  | `prefers-reduced-motion`        |

Animate `transform` and `opacity`: the compositor runs them without a layout
pass, while width, height, top and margin make every frame a layout. Ease out,
so the interface reads as responding rather than as arriving late. Never bounce:
overshoot says the element is elastic, and no interface is. Exits run at about
70% of the entrance duration, because leaving takes less attention than
arriving. `prefers-reduced-motion` is not optional and is not a global off
switch: it replaces movement with a fade or an instant state change and keeps
the feedback the movement was carrying.

Tuning easing values only counts as a motion pass when a complete system is
already there. If nothing meaningful moves after the pass, the pass failed.

### 5.2 Every control: nine states

A control is designed in nine states, and one state is a sketch.

| State        | What it has to show                                         |
| ------------ | ----------------------------------------------------------- |
| **Idle**     | the control at rest, at its real size                       |
| **Hover**    | the pointer arrived, on hardware that has one               |
| **Active**   | the press is being received                                 |
| **Focused**  | the keyboard is here, with a visible ring                   |
| **Loading**  | the action is in flight, and cannot be pressed twice        |
| **Empty**    | there is nothing to show, and the surface says how to start |
| **Error**    | what failed, and what to do next                            |
| **Disabled** | not available, and why                                      |
| **Overflow** | more content than the box was drawn for                     |

Touch targets are at least 44×44px in every state. A state the code implements
but no user can reach is named as implemented and unreachable, never counted as
done.

### 5.3 Copy: the words the control carries

- **One verb per button.** "Save and continue" is two actions, and the reader has to work out which one the press performs
- **Sentence case.** Title Case in an interface reads as a legal notice, and capitalizing every word makes every label equally important
- **No exclamation points.** An interface that is excited about a save has nothing else to say
- **Errors are recovery paths, not blame.** Say what failed, why if it is known, and what to do next. "Something went wrong" leaves no next action; "invalid input" tells the reader they are wrong without telling them what the field wanted

---

## 6. Domain-Specific Guidance

### 6.1 Web / UI Design

**Patterns that work:**

- **Cards**: consistent internal padding (use spacing scale), rounded corners, subtle shadow, 1:1 or 4:3 aspect ratio for images
- **Navigation**: max 5-7 items in top nav; more → use dropdown, hamburger, or sidebar
- **Forms**: label above input, left-aligned labels, button right-aligned at bottom
- **Data tables**: zebra striping, sticky header, right-align numbers, left-align text
- **Buttons**: min 44px height, 16px horizontal padding, one verb naming the action the press performs (§5.3)
- **Empty states**: illustration + message + CTA - never show a blank area

**What to avoid:**

- **Infinite scroll for content that benefits from search**: use pagination
- **Modal overlays for complex forms**: use dedicated page instead
- **Carousels for critical content**: users don't scroll through them
- **Hamburger menu + tab bar simultaneously**: choose one navigation paradigm
- **Ghost buttons as primary CTA**: primary actions need solid backgrounds

### 6.2 Game Design (UI & Assets)

**UI for games:**

- **Diegetic UI**: elements exist in the game world (character health bar on the character)
- **Non-diegetic**: classic HUD overlay (health bar at screen edge)
- **Menu hierarchy**: splash → main menu → settings/play → game → pause → results
- **Color in games**: use color for factions, rarity (common=gray, rare=blue, epic=purple, legendary=gold), damage types
- **Touch controls (mobile)**: minimum 48×48px, 8px+ gap between buttons, provide visual feedback on press

**Character sprites:**

- **Readable silhouette**: test at 16×16px scale - can you identify the character?
- **Proportions**: maintain consistent head-to-body ratio across all sprites
- **Animation**: minimum viable frames - idle: 2, walk: 4, run: 6, attack: 4
- **Palette constraints**: limit to 8-16 colors per character for retro, 16-32 for modern indie
- **Style consistency**: same line weight, same shading technique, same level of detail

**Environments:**

- **Depth layers**: background → middleground → foreground (parallax-ready)
- **Tileable textures**: edges meet without visible seams (test by tiling 3×3)
- **Color script**: guide player mood through color (warm = safe, cool = dangerous, dark = mystery)

### 6.3 Brand / Marketing Materials

- **Consistency > novelty**: a predictable brand beats a surprising one
- **Logo applications**: provide dark bg, light bg, monochrome, icon-only, and horizontal/stacked versions
- **Clear space**: minimum 1× the logo height/width around the logo - nothing intrudes
- **Typography lockup**: define which fonts go with the logo and how they align
- **Color restrictions**: define when to use full color vs single color vs grayscale
- **Photography style**: consistent lighting, color grade, and subject treatment

### 6.4 Diagrams & Information Design

- **Visual hierarchy in diagrams**: most important concept = center or top, largest and boldest
- **Flow direction**: left-to-right or top-to-bottom, consistent arrows, no crossing lines
- **Legend placement**: top-right or bottom-left, same visual style as the diagram
- **Color meaning**: consistent throughout - red = error/stop, green = success/go, blue = information
- **White space**: don't cram - leave 1-2× the element size between diagram nodes

---

## 7. Working inside the loop

The loop itself is `visual-validator`'s (see The loop, above): measure, decide,
build, re-measure, compare. This skill's work happens in its decide and build
steps; these are the moves that belong to them.

### Step 1: Decide, before anything is built

1. Name the register and the work pattern for this surface (§4.1, §4.2).
2. Define the design constraints: palette size, grid, spacing scale, type step.
3. Write them down (§2), and hand them to `design-system` when the project keeps
   a DESIGN.md other sessions follow.

### Step 2: Create

1. Build a single component or screen against those constraints.
2. Document the decisions inline where the value is not obvious.

### Step 3: Analyze

Read the render as an image attachment and compare it against the constraints
you wrote down in Step 1. Extract colors, layout, and typography; every
discrepancy between intent and output is a finding. The route to the pixels is
in [`_shared/inspect-image.md`](../_shared/inspect-image.md).

### Step 4: Compare, then improve

Run the same `design_audit` and paste the before/after table. Every row that
moved the wrong way is the next change; every row that did not move is a
decision you did not make. Fix P0 and P1 findings in the same session; keep a
P2 list or drop it, never carry it as debt.

### The fix order, when the render already exists

Repair in ripple order, because a lower layer cannot fix a higher one:

1. **Composition**: the center stack, the tile grid, what leads.
2. **Color**: the gradient, the category hue.
3. **Type**: the unchosen family, the flat scale.
4. **Depth**: the blur with no elevation system, the stat monument.
5. **Motion**: the bounce, the entrance on everything.
6. **Decoration**: the icon topper above every heading.

A new palette on a broken layout is still broken: the layout decides where the
eye lands, and color only decides what it finds there. A smell counts as fixed
only when the old pattern is gone from the surface, the replacement is specific
rather than a different default, and no new smell appeared in its place.

### Iterations

Expect more than one pass and fewer than five. The first pass finds the P0s
(wrong scale, unreadable contrast); the second finds the P1s. If a third pass
turns up a P0, the constraints were wrong, not the execution: go back to Step 1
and rewrite them. And more passes do not make an identity: when the numbers are
clean and the three-decision check in `visual-validator` fails, the palette and
scale were never decided - Step 1 again.

### Refine moves: the diagnosis picks the move

| Diagnosis           | Move                                                                        |
| ------------------- | --------------------------------------------------------------------------- |
| flat and safe       | **push**: one committed decision the surface has been avoiding              |
| loud and tiring     | **settle**: fewer accents, quieter surfaces, one loud thing                 |
| cluttered           | **strip**: remove until what remains carries the job                        |
| breaks on real data | **proof**: design it against the longest, emptiest and ugliest real content |
| no path to value    | **activate**: a visible next step from every state                          |
| works, but no joy   | **texture**: one craft surface, kept small                                  |

Opposing moves are not combined unless the surface has separate zones that need
separate treatment. One hover effect or one copy edit is not a character change:
if the diagnosis still reads the same afterwards, the move was not made.

### Variants: when the identity is undecided

When the decisions cannot be made in the abstract, build three or four variants
of one screen; the range is two to six. Every variant keeps the same content,
flows and states, and differs in composition, palette, type, edges and depth,
and the controls themselves. A color swap is not a variant; it is one decision
with four values.

design_board is the instrument: it renders the variants at the declared widths,
puts them side by side with the ruler's numbers under each, and writes the
comparison table. Then one variant is picked and built for real, keeping the
names, IDs, data and logic other code depends on. A board whose winner was
chosen from memory has measured nothing.

### Boundaries

- **`design-system`** writes and enforces the token contract, the DESIGN.md file.
- **`visual-validator`** owns the loop: it measures a finished image, reports findings, and owns the before/after comparison.
- **This skill** chooses the palette, scale, and composition before anything exists. If you find yourself auditing a screenshot here, you are in the wrong file.

---

## 8. Anti-Patterns

### The machine-made look

Ten patterns make an interface read as machine-made before anyone can name why.
Each one is a default that was available, and each is defensible on its own.

| Tell                  | What it looks like                                             | Instead                                                       |
| --------------------- | -------------------------------------------------------------- | ------------------------------------------------------------- |
| **Tech gradient**     | a hero panel filled with a blue-violet to magenta gradient     | a surface the brand earned, or one committed image            |
| **Generic tech hue**  | an indigo block, `#6366F1`, because the category is "software" | a hue with a reason from the domain                           |
| **Feature tile grid** | three identical tiles side by side, equal weight               | one lead panel and blocks that say which leads                |
| **Accent rail**       | a colored stripe down every card's left edge                   | grouping that carries structure, or nothing                   |
| **Unearned blur**     | frosted glass over two colored blobs, with no elevation system | depth that maps to z-order and to interaction                 |
| **Stat monument**     | two oversized statistics where the product story belongs       | the artifact of the domain, or the number inside its sentence |
| **Icon topper**       | a square icon above every heading, same size, same style       | icons where they aid recognition, and nowhere else            |
| **Bounce everywhere** | elastic easing on every entrance and every press               | ease-out on state change, and nothing on decoration           |
| **Default type**      | whatever the distribution ships, at one weight                 | a family and a scale chosen for the register                  |
| **Center stack**      | every element centered on one axis                             | an axis chosen for the content, and something that leads      |

Any one of these is defensible on its own: a gradient is not a crime, and a
centered stack is right when the surface has one thing to say. What gives the
game away is co-occurrence, the same ten choices together on every surface,
because each one was the safest available answer. The count is not the measure:
a single tell is cleanup, a first viewport built from several at once is an
identity failure, and the fix for that is a different composition rather than a
patch on the old one.

### Craft anti-patterns

These survive a good composition, and they are what makes a page with an
identity still feel unfinished:

| Anti-pattern                   | What happens                       | Instead                             |
| ------------------------------ | ---------------------------------- | ----------------------------------- |
| Starting with code             | No design reasoning, inconsistent  | Define palette + spacing first      |
| Single font at different sizes | No hierarchy, flat                 | Use weight + size + family contrast |
| Random spacing                 | Layout feels "off" by a few pixels | Use a strict spacing scale          |
| Too many colors                | Muddy, unprofessional              | Limit to 3-5 hues with stops        |
| Ignoring mobile                | Desktop-only that breaks           | Design mobile-first, scale up       |
| Making it up as you go         | Inconsistent, unrepeatable         | Define system first, then apply     |
| "I'll fix it later"            | Never gets fixed, accumulates debt | Fix P0/P1 in current cycle          |

---

## Integration

1. **MEASURE** - `design_audit` on the unchanged artifact
2. **DECIDE** - register, work pattern, then palette, type scale, spacing rhythm, hierarchy (this file)
3. **BUILD** - the smallest set of changes that serves those decisions
4. **RE-MEASURE / COMPARE** - same instrument, same widths, pasted table
5. **CHECK** - three decisions visible in the render; if not, the constraints
   were never decided
