/**
 * The hostile body table and the live-verified parse wires: names, bodies,
 * wire text, probe mode, and the verdict Telegram returned. The live probe
 * re-queries every row; the corpus runner replays the HTML rows through the
 * local checker.
 */

/** The 69 hostile bodies from the review harness plus its later probe shapes. */
export const HOSTILE_CASES = [
  // ── delimiter runs ──────────────────────────────────────────────────────
  ["run: ~~x~~ (GFM strike run)", "~~x~~"],
  ["run: ~~~~ (4 tildes)", "~~~~"],
  ["run: ~~~x~~~ (3+3)", "~~~x~~~"],
  ["run: ~x~ (control)", "~x~"],
  ["run: |||x||| (3+3 pipes)", "|||x|||"],
  ["run: ||||x|||| (4+4 pipes)", "||||x||||"],
  ["run: |||| (4 pipes alone)", "||||"],
  ["run: ||a||||b|| (adjacent pairs)", "||a||||b||"],
  ["run: ~a~~b~ (adjacent strike pairs)", "~a~~b~"],
  ["run: ~~x~~ |||y|||", "~~x~~ |||y|||"],
  ["run: ~x~~y~", "~x~~y~"],
  ["run: ~~x~y~~", "~~x~y~~"],

  // ── spaced / operator forms ─────────────────────────────────────────────
  ["spaced: ~ x ~", "~ x ~"],
  ["spaced: 5 ~ 10", "5 ~ 10"],
  ["spaced: cd ~ && ls ~", "cd ~ && ls ~"],
  ["spaced: x ~ y ~ z", "x ~ y ~ z"],
  ["spaced: a || b || c", "a || b || c"],
  ["spaced: cmd || fallback", "cmd || fallback"],
  ["spaced: a ~b~ c ~d~ e", "a ~b~ c ~d~ e"],
  ["spaced: || x ||", "|| x ||"],

  // ── nesting and crossing ────────────────────────────────────────────────
  ["nest: __a ~b~ c__", "__a ~b~ c__"],
  ["nest: ~a __b__ c~", "~a __b__ c~"],
  ["nest: **a ~b~ c**", "**a ~b~ c**"],
  ["nest: ~a **b** c~", "~a **b** c~"],
  ["nest: __a ||b|| c__", "__a ||b|| c__"],
  ["nest: ||a __b__ c||", "||a __b__ c||"],
  ["nest: ~a ||b|| c~", "~a ||b|| c~"],
  ["nest: ||a ~b~ c||", "||a ~b~ c||"],
  ["cross: __a ~b__ c~", "__a ~b__ c~"],
  ["cross: ~a __b~ c__", "~a __b~ c__"],
  ["cross: **a ~b** c~", "**a ~b** c~"],
  ["cross: ~a **b~ c**", "~a **b~ c**"],
  ["cross: __a ||b__ c||", "__a ||b__ c||"],
  ["cross: ||a __b|| c__", "||a __b|| c__"],
  ["adjacent: **a**~b~", "**a**~b~"],
  ["adjacent: ~a~__b__", "~a~__b__"],
  ["adjacent: __a__||b||", "__a__||b||"],

  // ── identifier-like ─────────────────────────────────────────────────────
  ["ident: snake__case__name", "snake__case__name"],
  ["ident: x__y__z", "x__y__z"],
  ["ident: __x__y", "__x__y"],
  ["ident: y__x__", "y__x__"],
  ["ident: a__b__ c__d__ e", "a__b__ c__d__ e"],
  ["ident: foo~~bar~~baz", "foo~~bar~~baz"],

  // ── code spans ──────────────────────────────────────────────────────────
  ["code: `~x~`", "`~x~`"],
  ["code: `||x||`", "`||x||`"],
  ["code: `__x__`", "`__x__`"],
  ["code: `~~x~~`", "`~~x~~`"],
  ["code: ~a `b` c~ (pair wraps span)", "~a `b` c~"],
  ["code: ~a `b~ c` (span into)", "~a `b~ c`"],
  ["code: `a~ b` c~ (span out)", "`a~ b` c~"],
  ["code: **b** `~x~`", "**b** `~x~`"],
  ["code: **b** `**x**` (neutralizer must not rewrite code)", "**b** `**x**`"],
  ["code: sentinel content `\uE0009\uE001`", "`\uE0009\uE001`"],

  // ── author HTML, attributes, tags ───────────────────────────────────────
  ["html: ~a<b>c~", "~a<b>c~"],
  ["html: ||a <i>x</i> b||", "||a <i>x</i> b||"],
  ['html: ~x~ <a href="a~b">y</a>', '~x~ <a href="a~b">y</a>'],
  ["html: __a <b>b</b> c__", "__a <b>b</b> c__"],
  ["html: ~x~ <span>y</span>", "~x~ <span>y</span>"],
  ["html: ~x~ <b>unclosed", "~x~ <b>unclosed"],
  ["html: ||x|| </b>", "||x|| </b>"],
  ['html: ~x~ <a href="a>b">y</a>', '~x~ <a href="a>b">y</a>'],

  // ── sentinel-shaped characters (prior review F2) ────────────────────────
  ["sentinels: **b** \uE0009\uE001", "**b** \uE0009\uE001"],
  ["sentinels: ~x~ \uE0009\uE001", "~x~ \uE0009\uE001"],
  ["sentinels: \uE0029\uE003 ~x~", "\uE0029\uE003 ~x~"],
  ["sentinels: ~\uE0009\uE001~", "~\uE0009\uE001~"],
  ["sentinels: ~y~ &amp;\uE0020\uE003;", "~y~ &amp;\uE0020\uE003;"],
  [
    'sentinels: `c` <a href="\uE0000\uE001">x</a> ~y~',
    '`c` <a href="\uE0000\uE001">x</a> ~y~',
  ],

  // ── unbalanced runs ─────────────────────────────────────────────────────
  ["unbalanced: ~x", "~x"],
  ["unbalanced: x~", "x~"],
  ["unbalanced: ||x|", "||x|"],
  ["unbalanced: |x||", "|x||"],
  ["unbalanced: ~x~~", "~x~~"],
  ["unbalanced: ~~x~", "~~x~"],
  ["unbalanced: ||x|||", "||x|||"],
  ["unbalanced: ~~~", "~~~"],
  ["unbalanced: |||", "|||"],
].map(([name, body]) => ({ name, body }));

/**
 * Lives-verified wires from the review's probe scripts: name, wire text, the
 * parse mode it was probed with, and the verdict Telegram returned
 * (`PARSES` = the message parsed and only the chat was rejected). The corpus
 * test replays the HTML rows through the local checker; the live probe
 * re-queries every row.
 */
export const VERDICT_WIRES = [
  // parse-verdict probe: the new mappings + the failures the review found
  ["control <u>", "<u>x</u>", "HTML", "PARSES"],
  ["control <s>", "<s>x</s>", "HTML", "PARSES"],
  ["control <tg-spoiler>", "<tg-spoiler>x</tg-spoiler>", "HTML", "PARSES"],
  ["control nested <u><s>", "<u>a <s>b</s> c</u>", "HTML", "PARSES"],
  ["control nested <s><code>", "<s>a <code>b</code> c</s>", "HTML", "PARSES"],
  [
    "control u+spoiler",
    "<u>a <tg-spoiler>b</tg-spoiler> c</u>",
    "HTML",
    "PARSES",
  ],
  ["control empty <s></s>", "<s></s>", "HTML", "PARSES"],
  ["cross __a ~b__ c~", "<u>a <s>b</u> c</s>", "HTML", "REJECTED"],
  ["cross ~a __b~ c__", "<s>a <u>b</s> c</u>", "HTML", "REJECTED"],
  ["cross **a ~b** c~", "<b>a <s>b</b> c</s>", "HTML", "REJECTED"],
  ["cross ~a **b~ c**", "<s>a <b>b</s> c</b>", "HTML", "REJECTED"],
  [
    "cross __a ||b__ c||",
    "<u>a <tg-spoiler>b</u> c</tg-spoiler>",
    "HTML",
    "REJECTED",
  ],
  [
    "cross ||a __b|| c__",
    "<tg-spoiler>a <u>b</tg-spoiler> c</u>",
    "HTML",
    "REJECTED",
  ],
  ["f1 ~x~ <b>unclosed", "<s>x</s> <b>unclosed", "HTML", "REJECTED"],
  ["f1 ||x|| </b>", "<tg-spoiler>x</tg-spoiler> </b>", "HTML", "REJECTED"],
  [
    'f1 ~x~ <a href="a>b">y</a>',
    '<s>x</s> <a href="a>b"&gt;y</a>',
    "HTML",
    "REJECTED",
  ],
  ["f1 ~x~ <span>y</span>", "<s>x</s> <span>y</span>", "HTML", "REJECTED"],
  ["f1 ~a<b>c~", "<s>a<b>c</s>", "HTML", "REJECTED"],
  ["f2 ~x~ \\uE0009\\uE001", "<s>x</s> ", "HTML", "PARSES"],
  ["code wrap ~a `b` c~", "<s>a <code>b</code> c</s>", "HTML", "PARSES"],
  // before-probe: the pre-merge texts (what the review says must stay deliverable)
  ["before __a ~b__ c~", "<i>a ~b</i> c~", "HTML", "PARSES"],
  ["before ~a __b~ c__", "~a <i>b~ c</i>", "HTML", "PARSES"],
  ["before **a ~b** c~", "<b>a ~b</b> c~", "HTML", "PARSES"],
  ["before ~x~ <b>unclosed", "~x~ unclosed", "Markdown", "PARSES"],
  ["before ||x|| </b>", "||x|| ", "Markdown", "PARSES"],
  ["before ~x~ \\uE0009\\uE001", "~x~ \uE0009\uE001", "Markdown", "PARSES"],
  ["before **a __b** c__", "<b>a <i>b</b> c</i>", "HTML", "REJECTED"],
  ["before2 ~a **b~ c**", "~a <b>b~ c</b>", "HTML", "PARSES"],
  ["before2 __a ||b__ c||", "<i>a ||b</i> c||", "HTML", "PARSES"],
  ["before2 ||a __b|| c__", "||a <i>b|| c</i>", "HTML", "PARSES"],
  ["before2 ~a ||b~ c||", "~a ||b~ c||", "Markdown", "PARSES"],
  ["before2 ||a ~b|| c~", "||a ~b|| c~", "Markdown", "PARSES"],
  // nest-probe: the nine legitimate mixed nestings the passes produce
  ["nest ~a __b__ c~", "<s>a <u>b</u> c</s>", "HTML", "PARSES"],
  [
    "nest ~a ||b|| c~",
    "<s>a <tg-spoiler>b</tg-spoiler> c</s>",
    "HTML",
    "PARSES",
  ],
  [
    "nest ||a ~b~ c||",
    "<tg-spoiler>a <s>b</s> c</tg-spoiler>",
    "HTML",
    "PARSES",
  ],
  [
    "nest ||a **b** c||",
    "<tg-spoiler>a <b>b</b> c</tg-spoiler>",
    "HTML",
    "PARSES",
  ],
  ["nest ~a **b** c~", "<s>a <b>b</b> c</s>", "HTML", "PARSES"],
  ["nest **a ~b~ c**", "<b>a <s>b</s> c</b>", "HTML", "PARSES"],
  [
    "nest **a ||b|| c**",
    "<b>a <tg-spoiler>b</tg-spoiler> c</b>",
    "HTML",
    "PARSES",
  ],
  ["nest **a __b__ c**", "<b>a <u>b</u> c</b>", "HTML", "PARSES"],
  [
    "nest __a ||b|| c__",
    "<u>a <tg-spoiler>b</tg-spoiler> c</u>",
    "HTML",
    "PARSES",
  ],
  // dialect probe: MarkdownV2 verdicts (no local checker; probe-only)
  ["dialect **bold* (control)", "**bold*", "MarkdownV2", "REJECTED"],
  ["dialect __underline__", "__underline__", "MarkdownV2", "PARSES"],
  ["dialect ~strike~", "~strike~", "MarkdownV2", "PARSES"],
  ["dialect ~~double~~", "~~double~~", "MarkdownV2", "PARSES"],
  ["dialect ~ spaced ~", "~ spaced ~", "MarkdownV2", "PARSES"],
  ["dialect x ~ y ~ z", "x ~ y ~ z", "MarkdownV2", "PARSES"],
  ["dialect a ~ b", "a ~ b", "MarkdownV2", "REJECTED"],
  ["dialect 5 ~ 10", "5 ~ 10", "MarkdownV2", "REJECTED"],
  ["dialect ||spoiler||", "||spoiler||", "MarkdownV2", "PARSES"],
  ["dialect || spaced ||", "|| spaced ||", "MarkdownV2", "PARSES"],
  ["dialect x || y || z", "x || y || z", "MarkdownV2", "PARSES"],
  ["dialect literal tilde tail x~", "x~", "MarkdownV2", "REJECTED"],
  ["dialect single pipe |", "a | b", "MarkdownV2", "REJECTED"],
].map(([name, wire, parseMode, verdict]) => ({
  name,
  wire,
  parseMode,
  verdict,
}));
