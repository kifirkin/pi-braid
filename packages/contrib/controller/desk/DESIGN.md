---
version: alpha
name: Braid Controller Desk
description: Calm, tactile instrument surface for supervising a realtime desktop and voice controller
colors:
  canvas: "#F4F3EE"
  surface: "#FFFFFF"
  surface-container: "#ECEAE2"
  on-surface: "#1A2422"
  on-surface-muted: "#525B58"
  outline: "#D4D1C7"
  primary: "#0D6E5E"
  primary-hover: "#0A5A4E"
  on-primary: "#FFFFFF"
  primary-container: "#D8EFEA"
  on-primary-container: "#093E35"
  warning-container: "#FBF0D9"
  on-warning-container: "#5C3800"
  error: "#B42318"
  on-error: "#FFFFFF"
  error-container: "#FBE9E7"
  on-error-container: "#7A1B12"
  success-container: "#DFF3E4"
  on-success-container: "#144D24"
  focus: "#0D6E5E"
  canvas-dark: "#121917"
  surface-dark: "#1A2421"
  surface-container-dark: "#24312D"
  on-surface-dark: "#E8EEEB"
  on-surface-muted-dark: "#A9B8B2"
  outline-dark: "#354641"
  primary-container-dark: "#1E443B"
  on-primary-container-dark: "#BCECE0"
  warning-container-dark: "#3D2E12"
  on-warning-container-dark: "#FADFA6"
  error-container-dark: "#46201C"
  on-error-container-dark: "#FFC9C2"
  success-container-dark: "#1E3D28"
  on-success-container-dark: "#B7EBC5"
  error-text-dark: "#FF8A7E"
  focus-dark: "#5AD2B5"
typography:
  headline-md:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", sans-serif
    fontSize: 20px
    fontWeight: 700
    lineHeight: 28px
  title-md:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", sans-serif
    fontSize: 16px
    fontWeight: 600
    lineHeight: 24px
  body-md:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", sans-serif
    fontSize: 16px
    fontWeight: 400
    lineHeight: 24px
  body-sm:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", sans-serif
    fontSize: 14px
    fontWeight: 400
    lineHeight: 20px
  label-md:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", sans-serif
    fontSize: 14px
    fontWeight: 600
    lineHeight: 20px
  label-sm:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", sans-serif
    fontSize: 12px
    fontWeight: 600
    lineHeight: 16px
  caption:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", sans-serif
    fontSize: 12px
    fontWeight: 400
    lineHeight: 16px
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 24px
  xxl: 32px
  gutter: 16px
  margin: 16px
rounded:
  sm: 8px
  md: 12px
  full: 9999px
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    height: 44px
  button-primary-hover:
    backgroundColor: "{colors.primary-hover}"
    textColor: "{colors.on-primary}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
  button-secondary:
    backgroundColor: "{colors.surface-container}"
    textColor: "{colors.on-surface}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    height: 44px
  button-danger:
    backgroundColor: "{colors.error}"
    textColor: "{colors.on-error}"
    typography: "{typography.label-md}"
    rounded: "{rounded.sm}"
    height: 44px
  input-field:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.on-surface}"
    typography: "{typography.body-md}"
    rounded: "{rounded.sm}"
    height: 44px
  card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.on-surface}"
    typography: "{typography.body-md}"
    rounded: "{rounded.md}"
  bubble-user:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    typography: "{typography.body-md}"
    rounded: "{rounded.md}"
  confirm-card:
    backgroundColor: "{colors.warning-container}"
    textColor: "{colors.on-warning-container}"
    typography: "{typography.body-md}"
    rounded: "{rounded.md}"
  chip-active:
    backgroundColor: "{colors.primary-container}"
    textColor: "{colors.on-primary-container}"
    typography: "{typography.label-sm}"
    rounded: "{rounded.full}"
---

<!-- status: current -->

# Braid Controller Desk design tokens

## Overview

Desk is an **instrument** in the **operate**, **monitor** and **decide** work patterns: one operator opens it on a phone away from the Mac or on the desktop to talk to the controller, give a task, approve a risky action, and stop a run without hunting menus. Calm, quick, dense enough to read the state in one glance, never a marketing page.

Commitment level is **conversation**: warm paper neutrals carry the canvas and surfaces (roughly 70% of painted area), deep jade-teal carries primary actions and the operator's own bubbles (roughly 15-20%), and amber, red and mint containers appear only for real attention, danger and confirmation states (under 2% each). The hue is jade-teal rather than the median SaaS indigo because this is a machine-control instrument, and teal reads as signal and control rather than decoration.

## Colors

Light tokens sit on warm paper (`canvas`) with crisp white containers (`surface`) so figure-ground separation comes from real surfaces rather than heavy shadows. Text is deep green-ink (`on-surface`, 14.33:1 on canvas, 15.92:1 on surface); secondary text is `on-surface-muted` (6.31:1 on canvas, 7.01:1 on surface), never below AA. Primary jade `#0D6E5E` carries white text at 6.16:1 and acts as a 6.16:1 text/focus color on white.

Dark values are listed under `-dark` names and override the matching CSS custom properties inside `prefers-color-scheme: dark`. Dark text pairs were computed before use: `on-surface-dark` on `surface-dark` is 13.55:1, `on-surface-muted-dark` on `surface-dark` is 7.73:1, `on-primary-container-dark` on `primary-container-dark` is 8.33:1, `on-warning-container-dark` on `warning-container-dark` is 10.12:1, and `focus-dark` on `surface-dark` is 8.59:1. Solid `primary` and `error` action buttons keep their exact light hexes and `on-primary` / `on-error` white text in dark mode too, preserving their measured 6.16:1 and 6.57:1 button contrast. Error text on dark surfaces uses `error-text-dark` (7.81:1 on `canvas-dark`).

Status is never signaled by color alone: every chip and pill pairs its color with a text label or symbol.

## Typography

One local system sans family (`-apple-system, BlinkMacSystemFont, SF Pro Text, Inter, sans-serif`), because external font hosts are blocked by Desk's Content Security Policy (`default-src 'self'`) and must stay offline-safe. Hierarchy comes from size and three weights (400, 600, 700), never from a fourth weight or a new size.

Scale uses four sizes and four line-heights only: 12px/16px for chips, captions and timestamps; 14px/20px for labels, buttons and helper text; 16px/24px for message body and every input or textarea (16px on phone prevents iOS Safari focus zoom); 20px/28px for the single page heading and modal-free panel hooks.

## Layout & Spacing

Spacing uses a strict 4px grid with tokens `xs` 4, `sm` 8, `md` 12, `lg` 16, `xl` 24, `xxl` 32, `gutter` 16, `margin` 16. Do not use 2px, 6px, 10px or 14px gaps or paddings. Hairline borders are 1px `outline`; focus rings are `2px solid` `focus` with zero offset (or an inset ring) so outlines never add off-grid spacing values.

Composition:

- Wide viewports (1024px and up): an instrument shell within 100dvh with three regions - compact header bar on top, a two-column middle workspace (conversation thread on the left up to about 820px, a 340-360px inspector rail for run details, queue and activity on the right) scrolling internally, and a single bottom dock pinned in flow holding the approval card (when pending), the active run card (when active or paused) and the one composer.
- Phone viewports (under 1024px): one column with the conversation first, the inspector below it, and the bottom dock made `position: sticky; bottom: 0` on an opaque `canvas` background so the composer and approval buttons stay reachable at the thumb without scrolling to the end of the page. The thread has a bounded max-height and scrolls internally.

Every control has at least 44x44px hit area. Long words, URLs and Cyrillic strings wrap with `overflow-wrap: anywhere`.

## Elevation & Depth

Flat instrument surfaces separated by 1px `outline` borders and tonal steps (`canvas` -> `surface` -> `surface-container`). No box shadows, no blur, no glass, no gradients. Z-order matters only for the sticky bottom dock, which is opaque and sits above scrolling content.

## Shapes

Exactly three radii: `sm` 8px for buttons, inputs and segmented mode buttons; `md` 12px for cards and message bubbles; `full` 9999px for status chips and dots only. No 4px or 10px radii.

## Components

- Primary buttons are solid `primary` with `on-primary` text, `label-md` type and `sm` radius; hover uses `primary-hover`; disabled uses reduced opacity (0.6) with `cursor: not-allowed` and never drops label contrast to unreadable levels (apply opacity to a wrapper or keep text at full token contrast when measured). Focus always shows a visible `focus` ring via `:focus-visible`.
- Secondary buttons use `surface-container` with `on-surface` text. Danger and Stop use solid `error` with `on-error` text (or `error-container` with `on-error-container` for quieter destructive secondary actions, with a clear text label such as Stop).
- Inputs and textareas use `surface` background, `on-surface` text, `body-md` (16px) size, `sm` radius, 1px `outline` border, and `focus` border/ring on `:focus`.
- User bubbles sit right-aligned on `primary` with `on-primary` text at max-width `min(78%, 560px)`. Assistant messages sit left-aligned in clean open text on `surface` (no heavy bubble box needed) with a small `label-sm` author label and `caption` timestamp; system notices render as compact centered or inline `body-sm` notes on `surface-container`. Every message renders text through `textContent`, never HTML.
- Active run card shows the goal, a labeled status chip (Running, Paused, Needs approval, etc.), live step count and last action in plain words, and direct buttons: Pause (or Resume when paused) and Stop. Mode controls in the composer are real buttons with `aria-pressed` (`Auto`, `Chat`, `Task`, `Steer`) plus a one-line `body-sm` helper naming what the selected mode does. No mode is hidden in a dropdown.
- Confirmation card uses `warning-container` with `on-warning-container` text, a clear `Approval needed` heading, action and target in plain language, live expiry countdown, and side-by-side Allow (`button-primary`) and Deny (`button-danger`) buttons plus a hint that typing yes or no also answers it.
- Voice card in the inspector rail carries a visible `Voice` heading, a text status chip (`Listening`, `Idle`, `Offline`, `Error`), two `facts` rows labeled `Heard` and `Said` showing the latest spoken question and reply with their age in `caption` text, optional `Goal` and `Steps` rows while a voice session runs, and one direct `Start voice` or `Stop voice` secondary button that disables while a request is in flight. Start failures render as `error-text` under the button.
- Last run block in the inspector rail sits under the `Run` section and appears when no active run is on screen but a settled run exists: a `Last run` heading and `facts` rows for `Status`, `Reason`, `Steps` and, when the run stopped waiting for the owner, `Question`. It reuses the `facts` grid and existing tokens with no new colors.

## Do's and Don'ts

Refuse the machine-made tells with named replacements:

- Do not ship indigo (`#6366F1`) or blue-violet gradients; use jade `primary` on warm paper surfaces.
- Do not ship three equal feature tiles or stat monuments; lead with the conversation thread and put numbers inside sentences (`3 steps`, `2 queued`).
- Do not put colored accent rails on cards, icon toppers above every heading, or frosted glass panels; use 1px borders, section headings in `title-md`, and alignment.
- Do not bounce on press or entrance; motion is limited to 120-160ms ease-out opacity/transform feedback on state changes, and `prefers-reduced-motion: reduce` replaces transitions with instant state changes (opacity fade kept where helpful, never removed feedback).
- Do not use visually-hidden 1px negative-margin label hacks that create overflow findings; label controls with real visible labels or `aria-label`, and set live-region announcements on visible status text (`aria-live="polite"`).
- Do not write inline `style` attributes or mutate `element.style` (CSP `style-src 'self'` blocks them); toggle classes, the `hidden` property, or the `rows` attribute on a textarea.
- Do not duplicate composers or hide Pause/Resume/Stop inside a mode dropdown. There is exactly one text composer and one set of direct run control buttons.
