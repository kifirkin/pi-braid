/**
 * Browser tool parameter schemas - the TypeBox shapes the browser tools
 * register with pi.
 */

import { Type } from "typebox";

// Tool param types

const baseTimeoutParam = Type.Optional(
  Type.Number({ description: "Timeout in milliseconds (default: 30000)" }),
);

export const navigateParams = Type.Object({
  timeout: baseTimeoutParam,
  url: Type.String({ description: "URL to navigate to" }),
  tab_id: Type.Optional(
    Type.String({
      description: "Tab ID to navigate in (defaults to active tab)",
    }),
  ),
});

export const tabsListParams = Type.Object({});

export const tabsSwitchParams = Type.Object({
  tab_id: Type.String({ description: "Tab ID to switch to" }),
});

export const tabsCloseParams = Type.Object({
  tab_id: Type.String({ description: "Tab ID to close" }),
});

export const tabsCreateParams = Type.Object({
  url: Type.String({ description: "URL to open in a new tab" }),
  switch_to: Type.Optional(
    Type.Boolean({ description: "Make the new tab active (default: true)" }),
  ),
});

export const tabsWaitParams = Type.Object({
  tab_id: Type.String({ description: "Tab ID to wait on" }),
  url_pattern: Type.Optional(
    Type.String({ description: "URL pattern to match (substring match)" }),
  ),
  timeout: Type.Optional(
    Type.Number({ description: "Max wait time in ms (default: 30000)" }),
  ),
});

export const snapshotParams = Type.Object({
  timeout: baseTimeoutParam,
  interactive: Type.Optional(
    Type.Boolean({
      description: "Show only interactive elements (buttons, inputs, links)",
    }),
  ),
  depth: Type.Optional(
    Type.Number({
      description: "Max DOM depth (default: unlimited; 0 is read as unlimited)",
    }),
  ),
});

export const evalParams = Type.Object({
  timeout: baseTimeoutParam,
  code: Type.String({ description: "JavaScript code to execute" }),
});

export const screenshotParams = Type.Object({
  timeout: baseTimeoutParam,
  // A closed union, so an unknown format is refused at validation instead of
  // silently becoming jpeg. An absent key still falls back to jpeg below.
  format: Type.Optional(
    Type.Union([Type.Literal("jpeg"), Type.Literal("png")], {
      description: "Image format: jpeg (default) or png",
    }),
  ),
  quality: Type.Optional(
    Type.Number({ description: "JPEG quality 1-100 (default: 75)" }),
  ),
});

export const cookiesParams = Type.Object({});

export const contentParams = Type.Object({
  timeout: baseTimeoutParam,
  url: Type.Optional(
    Type.String({
      description:
        "URL to fetch content from (optional - uses current tab if omitted)",
    }),
  ),
});
