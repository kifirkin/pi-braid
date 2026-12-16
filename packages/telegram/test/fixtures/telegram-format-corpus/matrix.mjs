/**
 * The `{requested} × {body}` resolution matrix (21 cells) and the
 * cap-crossing bodies with their named wire contracts.
 */

/** The review's `{requested} × {body}` resolution matrix (21 cells). */
export const MATRIX_BODIES = {
  plain: "deploy finished, 12 tests green",
  mdv2: "**deploy finished** and __12 tests green__",
  strike: "~deploy finished~ and the ~~literal~~ run",
  spoiler: "||deploy finished|| and ||12 tests green||",
  legacy: "*deploy finished* and _12 tests green_",
  mixed: "**deploy finished** <i>12 tests green</i>",
  unbalanced: "**deploy finished",
};

const COUNTS = (kinds) => ({
  bold: 0,
  underline: 0,
  strike: 0,
  spoiler: 0,
  code: 0,
  ...kinds,
});

/** [requested, body key, expected mode, expected text, expected counts|undefined] */
export const MATRIX_CELLS = [
  [undefined, "plain", undefined, MATRIX_BODIES.plain, undefined],
  [
    undefined,
    "mdv2",
    "HTML",
    "<b>deploy finished</b> and <u>12 tests green</u>",
    COUNTS({ bold: 1, underline: 1 }),
  ],
  [
    undefined,
    "strike",
    "HTML",
    "<s>deploy finished</s> and the ~~literal~~ run",
    COUNTS({ strike: 1 }),
  ],
  [
    undefined,
    "spoiler",
    "HTML",
    "<tg-spoiler>deploy finished</tg-spoiler> and <tg-spoiler>12 tests green</tg-spoiler>",
    COUNTS({ spoiler: 2 }),
  ],
  [undefined, "legacy", undefined, MATRIX_BODIES.legacy, undefined],
  [
    undefined,
    "mixed",
    "HTML",
    "<b>deploy finished</b> <i>12 tests green</i>",
    COUNTS({ bold: 1 }),
  ],
  [undefined, "unbalanced", undefined, MATRIX_BODIES.unbalanced, undefined],
  ["Markdown", "plain", "Markdown", MATRIX_BODIES.plain, undefined],
  [
    "Markdown",
    "mdv2",
    "HTML",
    "<b>deploy finished</b> and <u>12 tests green</u>",
    COUNTS({ bold: 1, underline: 1 }),
  ],
  [
    "Markdown",
    "strike",
    "HTML",
    "<s>deploy finished</s> and the ~~literal~~ run",
    COUNTS({ strike: 1 }),
  ],
  [
    "Markdown",
    "spoiler",
    "HTML",
    "<tg-spoiler>deploy finished</tg-spoiler> and <tg-spoiler>12 tests green</tg-spoiler>",
    COUNTS({ spoiler: 2 }),
  ],
  ["Markdown", "legacy", "Markdown", MATRIX_BODIES.legacy, undefined],
  [
    "Markdown",
    "mixed",
    "HTML",
    "<b>deploy finished</b> <i>12 tests green</i>",
    COUNTS({ bold: 1 }),
  ],
  ["Markdown", "unbalanced", undefined, MATRIX_BODIES.unbalanced, undefined],
  ["HTML", "plain", "HTML", MATRIX_BODIES.plain, undefined],
  [
    "HTML",
    "mdv2",
    "HTML",
    "<b>deploy finished</b> and <u>12 tests green</u>",
    COUNTS({ bold: 1, underline: 1 }),
  ],
  [
    "HTML",
    "strike",
    "HTML",
    "<s>deploy finished</s> and the ~~literal~~ run",
    COUNTS({ strike: 1 }),
  ],
  [
    "HTML",
    "spoiler",
    "HTML",
    "<tg-spoiler>deploy finished</tg-spoiler> and <tg-spoiler>12 tests green</tg-spoiler>",
    COUNTS({ spoiler: 2 }),
  ],
  ["HTML", "legacy", "HTML", "*deploy finished* and 12 tests green", undefined],
  [
    "HTML",
    "mixed",
    "HTML",
    "<b>deploy finished</b> <i>12 tests green</i>",
    COUNTS({ bold: 1 }),
  ],
  ["HTML", "unbalanced", "HTML", MATRIX_BODIES.unbalanced, undefined],
];

/**
 * Cap-crossing bodies (R2: converted bodies split inside tags; F8: a converted
 * body crosses a configured cap; a single tag longer than the cap). Each entry
 * names the wire contract the runner asserts against the capturing client —
 * never against the stub's return value.
 *
 * Two different caps appear here. `maxChars` is Telegram's hard per-message
 * limit: the splitter counts every character of the message, the identity line
 * included, so it stays strict. `identitySlack` marks the OTHER meaning — a
 * configured `sendMaxChars`, which bounds the body the sender authored; the
 * identity line is host metadata on top of it.
 */
export const CAP_CASES = [
  {
    name: "R2 strike 4094 (rendered 4101)",
    params: { text: "~" + "x".repeat(4092) + "~", parse_mode: "Markdown" },
    deps: {},
    expect: {
      // Refused conversion: the authored body ships verbatim as one message.
      minSends: 1,
      parseMode: "Markdown",
      maxChars: 4096,
      mode: "conversion-refused",
      htmlValid: false,
    },
  },
  {
    name: "R2 spoiler 4094 (rendered 4109)",
    params: { text: "||" + "x".repeat(4090) + "||", parse_mode: "Markdown" },
    deps: {},
    expect: {
      minSends: 1,
      parseMode: "Markdown",
      maxChars: 4096,
      mode: "conversion-refused",
      htmlValid: false,
    },
  },
  {
    name: "R2 underline 4096 (rendered 4103)",
    params: { text: "__" + "x".repeat(4092) + "__", parse_mode: "Markdown" },
    deps: {},
    expect: {
      minSends: 1,
      parseMode: "Markdown",
      maxChars: 4096,
      mode: "conversion-refused",
      htmlValid: false,
    },
  },
  {
    name: "R2 bold 4094 (rendered 4101)",
    params: { text: "**" + "x".repeat(4090) + "**", parse_mode: "Markdown" },
    deps: {},
    expect: {
      minSends: 1,
      parseMode: "Markdown",
      maxChars: 4096,
      mode: "conversion-refused",
      htmlValid: false,
    },
  },
  {
    name: "F8 plain: a 297-char raw body is refused before the wire",
    params: { text: "x".repeat(297) },
    deps: {},
    expect: { error: true },
  },
  {
    name: "R2 rich pair wrapping a long body (4096-cap tag-aware chunks)",
    params: {
      text: "**" + "y".repeat(9000) + "**",
      rich: true,
      parse_mode: "Markdown",
    },
    deps: {},
    expect: {
      minSends: 3,
      parseMode: "HTML",
      maxChars: 4096,
      mode: "tag-aware-chunks",
      htmlValid: true,
    },
  },
  {
    name: "R2 rich body whose tags nest (tag-aware chunks keep every chunk valid)",
    params: {
      text: "**" + "a".repeat(3000) + " __" + "b".repeat(3000) + "__" + " c**",
      rich: true,
      parse_mode: "Markdown",
    },
    deps: {},
    expect: {
      minSends: 2,
      parseMode: "HTML",
      maxChars: 4096,
      mode: "tag-aware-chunks",
      htmlValid: true,
    },
  },
  {
    name: "R2 raised limit keeps HTML chunks valid across Telegram's 4096",
    params: {
      text: "**" + "z".repeat(6000) + "**",
      limit: 7000,
      parse_mode: "Markdown",
    },
    deps: {},
    expect: {
      minSends: 2,
      parseMode: "HTML",
      maxChars: 4096,
      mode: "tag-aware-chunks",
      htmlValid: true,
    },
  },
  {
    name: "F8 strike 297 authored → 302 rendered under sendMaxChars 300",
    // A 297-char body cannot ship as raw text (the outbound gate refuses
    // anything over the tweet-length cap without a mode); under an explicit
    // mode the mechanism under test — the rendered cap refusing the
    // conversion — still holds.
    params: { text: "~" + "x".repeat(295) + "~", parse_mode: "Markdown" },
    deps: { sendMaxChars: 300 },
    expect: {
      sends: 1,
      parseMode: "Markdown",
      maxChars: 300,
      mode: "conversion-refused",
      htmlValid: false,
      identitySlack: true,
    },
  },
  {
    name: "F8 spoiler 297 authored → 315 rendered under sendMaxChars 300",
    // A 297-char body cannot ship as raw text (the outbound gate refuses
    // anything over the tweet-length cap without a mode); under an explicit
    // mode the mechanism under test — the rendered cap refusing the
    // conversion — still holds.
    params: { text: "||" + "x".repeat(293) + "||", parse_mode: "Markdown" },
    deps: { sendMaxChars: 300 },
    expect: {
      sends: 1,
      parseMode: "Markdown",
      maxChars: 300,
      mode: "conversion-refused",
      htmlValid: false,
      identitySlack: true,
    },
  },
  {
    name: "F8 underline 297 authored → 302 rendered under sendMaxChars 300",
    // A 297-char body cannot ship as raw text (the outbound gate refuses
    // anything over the tweet-length cap without a mode); under an explicit
    // mode the mechanism under test — the rendered cap refusing the
    // conversion — still holds.
    params: { text: "__" + "x".repeat(295) + "__", parse_mode: "Markdown" },
    deps: { sendMaxChars: 300 },
    expect: {
      sends: 1,
      parseMode: "Markdown",
      maxChars: 300,
      mode: "conversion-refused",
      htmlValid: false,
      identitySlack: true,
    },
  },
  {
    name: "cap: a converted body inside the cap still converts (control)",
    params: { text: "~" + "x".repeat(200) + "~" },
    deps: { sendMaxChars: 300 },
    expect: {
      sends: 1,
      parseMode: "HTML",
      maxChars: 300,
      mode: "converted",
      htmlValid: true,
    },
  },
  {
    // A valid body whose single tag alone exceeds 4096: the splitter emits
    // the atom whole, so the send is refused with an over-cap error instead
    // of trimming inside the tag.
    name: "over-cap tag refuses the body (nothing sent)",
    params: {
      text: '<a href="https://e.com/' + "q".repeat(5000) + '">y</a>',
      rich: true,
      parse_mode: "HTML",
    },
    deps: {},
    expect: { error: true, mode: "over-cap-refusal" },
  },
];
