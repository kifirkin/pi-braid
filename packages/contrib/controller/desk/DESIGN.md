---
version: alpha
name: Braid Controller Desk
description: Calm neutral instrument surface for supervising a realtime desktop and voice controller
colors:
  canvas: "#F5F5F7"
  surface: "#FFFFFF"
  surface-container: "#F0F1F4"
  on-surface: "#1B1B1B"
  on-surface-muted: "#5B5B60"
  outline: "#E2E4E9"
  primary: "#155BE0"
  primary-hover: "#0F4CC0"
  on-primary: "#FFFFFF"
  primary-container: "#E8F0FF"
  on-primary-container: "#0B2A66"
  warning-container: "#FBF0D9"
  on-warning-container: "#5C3800"
  error: "#B42318"
  on-error: "#FFFFFF"
  error-container: "#FDECEA"
  on-error-container: "#7A1B12"
  success-container: "#E3F5ED"
  on-success-container: "#166043"
  focus: "#155BE0"
  error-text: "#B42318"
  canvas-dark: "#121213"
  surface-dark: "#1B1B1B"
  surface-container-dark: "#282828"
  on-surface-dark: "#F4F4F4"
  on-surface-muted-dark: "#A3A5AD"
  outline-dark: "#33353B"
  primary-container-dark: "#18304D"
  on-primary-container-dark: "#BCD6FF"
  warning-container-dark: "#3A2C0E"
  on-warning-container-dark: "#F6DD9E"
  error-container-dark: "#3F1D1A"
  on-error-container-dark: "#FFC9C2"
  success-container-dark: "#143329"
  on-success-container-dark: "#8EE8BD"
  error-text-dark: "#FF8A7E"
  focus-dark: "#87BEFF"
typography:
  headline-md:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif
    fontSize: 20px
    fontWeight: 600
    lineHeight: 28px
  title-md:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif
    fontSize: 16px
    fontWeight: 600
    lineHeight: 24px
  body-md:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif
    fontSize: 16px
    fontWeight: 400
    lineHeight: 24px
  body-sm:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif
    fontSize: 14px
    fontWeight: 400
    lineHeight: 20px
  label-md:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif
    fontSize: 14px
    fontWeight: 600
    lineHeight: 20px
  label-sm:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif
    fontSize: 12px
    fontWeight: 600
    lineHeight: 16px
  meta-sm:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif
    fontSize: 12px
    fontWeight: 500
    lineHeight: 16px
  caption:
    fontFamily: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif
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
  md: 16px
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
    backgroundColor: "{colors.surface}"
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
    backgroundColor: "{colors.primary-container}"
    textColor: "{colors.on-primary-container}"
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
  shadow-hairline:
    value: 0 1px 2px rgba(24, 35, 51, 0.04)
---

<!-- status: current -->

# Braid Controller Desk design tokens

## Overview

Desk is an **instrument** in the **operate**, **monitor** and **decide** work patterns: one operator opens it on a phone away from the Mac or on the desktop to talk to the controller, give a task, approve a risky action, and stop a run without hunting menus.

The register is neutral and quiet so state reads at a glance: a white or charcoal surface carries the work, one committed blue marks the primary action and keyboard focus, and status containers appear only for attention, danger and confirmation states. The earlier warm-paper jade palette was replaced by this neutral set to match the native-Mac reference language (hairline ring, tiny diffuse shadow, optical weights, tight radius scale) while keeping every token name stable.

## Colors

Color roles and intent:

| Role              | Light token                   | Dark token                         | Allowed use                                                               |
| ----------------- | ----------------------------- | ---------------------------------- | ------------------------------------------------------------------------- |
| Dominant canvas   | `canvas` `#F5F5F7`            | `canvas-dark` `#121213`            | Page background, chat well, sticky dock backdrop. Owns most painted area. |
| Primary surface   | `surface` `#FFFFFF`           | `surface-dark` `#1B1B1B`           | Panels, cards, inputs, secondary buttons.                                 |
| Secondary surface | `surface-container` `#F0F1F4` | `surface-container-dark` `#282828` | Quiet chips, tags, disabled fills, hover wells.                           |
| Primary text      | `on-surface` `#1B1B1B`        | `on-surface-dark` `#F4F4F4`        | All body text and headings.                                               |
| Secondary text    | `on-surface-muted` `#5B5B60`  | `on-surface-muted-dark` `#A3A5AD`  | Captions, metadata, quiet topbar facts.                                   |
| Hairline          | `outline` `#E2E4E9`           | `outline-dark` `#33353B`           | 1px borders and dividers on every surface.                                |
| Action and focus  | `primary` `#155BE0`           | `primary` `#155BE0`                | One primary button per card, pressed mode, focus ring.                    |
| Selection tint    | `primary-container` `#E8F0FF` | `primary-container-dark` `#18304D` | User message bubble, active chip, selected state.                         |
| Attention         | `warning-container` `#FBF0D9` | `warning-container-dark` `#3A2C0E` | Approval card and warn chips only.                                        |
| Danger            | `error` `#B42318`             | `error` `#B42318`                  | Stop action and error chips; `error-text` for inline errors.              |
| Success           | `success-container` `#E3F5ED` | `success-container-dark` `#143329` | Healthy listening and connected chips only.                               |

Coverage intent: neutrals (canvas, surface, surface-container, text, hairline) hold roughly 90 percent of painted area, blue and selection tint stay under 10 percent, and warning, success and error containers each stay under 3 percent. Every status also carries a text label, so color is never the only signal.

Measured contrast pairs: `on-surface` on `canvas` 15.82:1 and on `surface` 17.22:1; `on-surface-muted` on `canvas` 6.20:1 and on `surface` 6.75:1; white on `primary` 5.83:1; dark `on-surface-dark` on `surface-dark` 15.66:1 and on `canvas-dark` 17.02:1; `on-surface-muted-dark` on `surface-dark` 7.01:1 and on `canvas-dark` 7.62:1; `on-primary-container` on `primary-container` 11.93:1 and dark 9.05:1; `on-warning-container` on `warning-container` 9.19:1 and dark 10.19:1; `on-error-container` on `error-container` 9.21:1 and dark 10.26:1; `on-success-container` on `success-container` 6.65:1 and dark 9.40:1; `error-text` on `surface` 6.57:1 and `error-text-dark` on `surface-dark` 7.54:1; `focus` 5.83:1 on white and `focus-dark` 8.89:1 on `surface-dark`.

## Typography

One local system sans family (`-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif`), because external font hosts are blocked by Desk's Content Security Policy (`default-src 'self'`) and must stay offline-safe. No monospace body text; technical values use tabular numerals.

Scale uses four sizes and four line-heights: 12px/16px for captions, chips and timestamps; 14px/20px for labels, buttons, helper text and facts; 16px/24px for message body, card headings and every input or textarea (16px on phone prevents iOS Safari focus zoom); 20px/28px for the single page heading. Weights are 400 for body and captions, 500 for quiet metadata, and 600 for headings, labels and buttons. Labels are sentence case, one verb per button, no exclamation marks.

## Layout & Spacing

Spacing uses a strict 4px grid exposed as custom properties: `--space-xs` 4, `--space-sm` 8, `--space-md` 12, `--space-lg` 16, `--space-xl` 24, `--space-xxl` 32, plus `gutter` and `margin` 16. Every padding, margin and gap uses these variables. Do not use 2px, 6px, 10px, 14px or 20px gaps.

Composition:

- Wide viewports (1024px and up): an instrument shell within 100dvh with three regions: a compact header bar on top, a two-column middle workspace (conversation thread on the left up to about 820px, a 340px inspector rail for run details, queue and activity on the right) scrolling internally, and a single bottom dock pinned in flow holding the approval card (when pending), the active run card (when active or paused) and the one composer.
- Phone viewports (under 1024px): one column with the conversation first, the inspector below it, and the bottom dock made `position: sticky; bottom: 0` on an opaque `canvas` background so the composer and approval buttons stay reachable at the thumb without scrolling to the end of the page. The thread has a bounded max-height and scrolls internally.
- Topbar hierarchy: the run status is the lead chip (14px, 600 weight, tinted state container); connection, queue and voice are quiet meta pills (12px, 500 weight, transparent fill, muted text) that only take a tinted container for warn or error states.

Every control has at least 44x44px hit area. Long words, URLs and Cyrillic strings wrap with `overflow-wrap: anywhere`. Inputs and textareas keep 16px type at phone widths.

## Elevation & Depth

Flat instrument surfaces separated by 1px `outline` hairlines and tonal steps (`canvas` to `surface` to `surface-container`). One soft hairline shadow, `--shadow-hairline: 0 1px 2px rgba(24, 35, 51, 0.04)` in light and `0 1px 2px rgba(0, 0, 0, 0.28)` in dark, sits under panels and dock cards for a barely visible elevation edge. No blur, no glass, no gradients and no heavy drop shadows. Z-order matters only for the sticky bottom dock, which has an opaque canvas background above scrolling content.

## Shapes

Exactly three radii, exposed as custom properties: `--radius-sm` 8px for buttons, inputs and inner wells; `--radius-md` 16px for cards, panels and message bubbles; `--radius-full` 9999px for status chips, tags and dots. No 4px, 10px or 12px radii.

## Components

- Primary buttons are solid `primary` with `on-primary` text, `label-md` type and `sm` radius; hover uses `primary-hover`; disabled uses `surface-container` fill, `outline` border and `on-surface-muted` text at full contrast, with `cursor: not-allowed`. Focus always shows a visible `focus` ring via `:focus-visible` with 2px offset.
- Secondary buttons use `surface` with `on-surface` text and a 1px `outline` border; hover uses `surface-container`. Danger and Stop use solid `error` with `on-error` text. The approval card Deny action stays secondary so Allow leads.
- Inputs and textareas use `surface` background, `on-surface` text, `body-md` 16px size, `sm` radius, 1px `outline` border, and the shared focus ring on `:focus-visible`.
- User bubbles sit right-aligned on `primary-container` with `on-primary-container` text at max-width `min(78%, 560px)`. Assistant messages sit left-aligned in clean open text on the chat well with no bubble box, a small `caption` author label and timestamp. System notices render as compact `body-sm` notes in `surface-container`. Every message renders text through `textContent`, never HTML.
- The chat well is a `canvas` surface inside the conversation panel with a 1px `outline` border and `sm` radius.
- Active run card shows the goal, a labeled status chip (Running, Paused, Needs approval, etc.), live step count and last action in plain words, and direct buttons: Pause (or Resume when paused) and Stop. Mode controls in the composer are real buttons with `aria-pressed` (`Auto`, `Chat`, `Task`, `Steer`) plus a one-line `body-sm` helper naming what the selected mode does. No mode is hidden in a dropdown.
- Confirmation card uses `warning-container` with `on-warning-container` text, a clear `Approval needed` heading, action and target in plain language, live expiry countdown, and side-by-side Allow (`button-primary`) and Deny (`button-secondary`) buttons plus a hint that typing yes or no also answers it.
- Voice card in the inspector rail carries a visible `Voice` heading, a text status chip (`Listening (cloud)`, `Listening locally`, `Mic on, voice asleep`, `Mic stalled`, `Voice credit limit`, `Idle`, `Offline`, `Error`), a `voice-detail` sentence explaining what that state means, two `facts` rows labeled `Heard` and `Said` showing the latest spoken question and reply with their age in `caption` text, optional `Goal` and `Steps` rows while a voice session runs, and one direct `Start voice` or `Stop voice` secondary button that disables while a request is in flight. Start failures render as `error-text` under the button.
- The voice pill in the topbar repeats the truthful label (shortened only for `Offline` to `Voice off`, `Idle` to `Voice on`, and `Error` to `Voice error`) and carries the detail sentence as its title attribute.
- Last run block in the inspector rail sits under the `Run` section and appears when no active run is on screen but a settled run exists: a `Last run` heading and `facts` rows for `Status`, `Reason`, `Steps` and, when the run stopped waiting for the owner, `Question`. It reuses the `facts` grid and existing tokens with no new colors.

Motion: transitions are 140ms ease-out on color and a 0.985 press transform, only inside `prefers-reduced-motion: no-preference`. Under `prefers-reduced-motion: reduce`, all animation and transition durations are removed and state changes are instant. No bounce.

## Do's and Don'ts

Refuse the machine-made tells with named replacements:

- Do not ship indigo (`#6366F1`) or blue-violet gradients; use neutral surfaces with the single blue `primary`.
- Do not ship a four-chip soup with equal weight; the run status leads and connection, queue and voice are quiet meta pills.
- Do not put colored accent rails on cards, icon toppers above every heading, or frosted glass panels; use 1px borders, section headings in `title-md`, and alignment.
- Do not bounce on press or entrance; motion is limited to 140ms ease-out color and opacity/transform feedback on state changes, and `prefers-reduced-motion: reduce` removes transitions while keeping state feedback.
- Do not use visually-hidden 1px negative-margin label hacks that create overflow findings; label controls with real visible labels or `aria-label`, and set live-region announcements on visible status text (`aria-live="polite"`).
- Do not write inline `style` attributes or mutate `element.style` (CSP `style-src 'self'` blocks them); toggle classes, the `hidden` property, or the `rows` attribute on a textarea.
- Do not duplicate composers or hide Pause/Resume/Stop inside a mode dropdown. There is exactly one text composer and one set of direct run control buttons.
- Do not claim a cloud voice connection when `connection` is missing: unknown connections fall back to `Listening locally`.
