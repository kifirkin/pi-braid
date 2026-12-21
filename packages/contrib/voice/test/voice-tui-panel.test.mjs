// Voice TUI panel: the pure renderer's lines at fixed widths and boundaries,
// the widget host's write throttle and toggling, and the index wiring over the
// child's IPC channel. No audio device, no network and no real voice session.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createPanel, renderMeter, renderJevScale } from "../tui-panel.ts";
import { createPanelWidget } from "../tui-panel-host.ts";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const stripAnsi = (text) =>
  text.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");

const STATE_OPEN = {
  mode: "manual",
  connection: "open",
  replyHold: false,
  systemOne: "shadow",
  version: "0.6.0",
};

const ANSI_PALETTE = {
  accent: (text) => `\x1b[36m${text}\x1b[39m`,
  success: (text) => `\x1b[32m${text}\x1b[39m`,
  warning: (text) => `\x1b[33m${text}\x1b[39m`,
  error: (text) => `\x1b[31m${text}\x1b[39m`,
  muted: (text) => `\x1b[90m${text}\x1b[39m`,
  dim: (text) => `\x1b[2m${text}\x1b[22m`,
};

function driveScriptedTurn(panel) {
  const send = (event, payload) => panel.update({ event, payload });
  send("state", STATE_OPEN);
  send("audio", { level: 0.5, speech: true, silenceMs: 0 });
  send("speaker", {
    personId: "owner",
    name: "Алексей",
    confidence: 0.97,
    margin: 0.94,
    gateOk: true,
    reason: "speaker_permitted",
  });
  send("turn", {
    phase: "committed",
    speechMs: 1240,
    reason: "speaker_permitted",
  });
  send("jev", { action: "ask", p: 0.83, kind: "braid_request", latencyMs: 4 });
  send("ask", {
    id: "jev_1",
    text: "Как дела с релизом?",
    speaker: "Алексей",
    source: "jev",
  });
  send("answer", {
    id: "jev_1",
    text: "Собираю, готово к вечеру.",
    latencyMs: 860,
  });
  return panel;
}

test("scripted turn renders the expected six lines at 120 and 60 columns", () => {
  const panel = driveScriptedTurn(createPanel());
  assert.deepEqual(panel.lines(120), [
    "● Алексей · conf 0.97 · gate ok",
    "  mic    █████░░░░░ speech 1.24s committed",
    "  jev    ──────├───────┤──●─── p .83 ask .70 defer .30 ask 4ms",
    "  caller Как дела с релизом?",
    "  braid  Собираю, готово к вечеру.",
    "  sys    manual · open · hold off · S1 shadow · v0.6.0",
  ]);
  assert.deepEqual(panel.lines(60), [
    "● Алексей · conf 0.97 · gate ok",
    "  mic    █████░░░░░ committed",
    "  jev    ─────├─────┤─●─── p .83 ask .70 defer .30 ask 4ms",
    "  caller Как дела с релизом?",
    "  braid  Собираю, готово к вечеру.",
    "  sys    manual · open · hold off · S1 shadow",
  ]);
  assert.equal(panel.lines(40).length, 3);
  assert.deepEqual(panel.lines(40), [
    "● Алексей · conf 0.97 · gate ok",
    "  mic    █████░░░░░ committed",
    "  jev    ────├───┤─●── p .83 ask 4ms",
  ]);
});

test("the meter is correct at 0, 1, partial cells and out-of-range input", () => {
  assert.equal(renderMeter(0), "░░░░░░░░░░");
  assert.equal(renderMeter(1), "██████████");
  assert.equal(renderMeter(0.5), "█████░░░░░");
  assert.equal(renderMeter(0.05), "▌░░░░░░░░░");
  assert.equal(renderMeter(0.9999), "██████████");
  assert.equal(renderMeter(-3), "░░░░░░░░░░");
  assert.equal(renderMeter(4), "██████████");
  assert.equal(renderMeter(0.5, 4), "██░░");

  const low = createPanel();
  low.update({ event: "state", payload: STATE_OPEN });
  low.update({
    event: "audio",
    payload: { level: 0, speech: false, silenceMs: 0 },
  });
  assert.ok(low.lines(60)[1].includes("░░░░░░░░░░"));
  low.update({
    event: "audio",
    payload: { level: 1, speech: true, silenceMs: 0 },
  });
  assert.ok(low.lines(60)[1].includes("██████████"));
});

test("the Jev scale marks both thresholds and p at their boundaries", () => {
  const thresholds = { askAt: 0.7, deferBelow: 0.3 };
  const cells = 17;
  const last = cells - 1;

  for (const size of [13, 17, 21]) {
    const track = renderJevScale(0.5, thresholds, size);
    assert.equal(visibleWidth(track), size);
    assert.equal(track[Math.round(thresholds.deferBelow * (size - 1))], "├");
    assert.equal(track[Math.round(thresholds.askAt * (size - 1))], "┤");
  }

  const atZero = renderJevScale(0, thresholds, cells);
  assert.equal(atZero[0], "●");
  assert.equal(atZero[last], "─");

  const atOne = renderJevScale(1, thresholds, cells);
  assert.equal(atOne[last], "●");
  assert.equal(atOne[0], "─");

  const atAsk = renderJevScale(thresholds.askAt, thresholds, cells);
  assert.equal(atAsk[Math.round(thresholds.askAt * last)], "◉");
  assert.equal(atAsk[Math.round(thresholds.deferBelow * last)], "├");

  const atDefer = renderJevScale(thresholds.deferBelow, thresholds, cells);
  assert.equal(atDefer[Math.round(thresholds.deferBelow * last)], "◉");
  assert.equal(atDefer[Math.round(thresholds.askAt * last)], "┤");

  const noP = renderJevScale(null, thresholds, cells);
  assert.ok(!noP.includes("●") && !noP.includes("◉"));
  assert.ok(noP.includes("├") && noP.includes("┤"));

  const panel = createPanel({ askAt: 0.7, deferBelow: 0.3 });
  panel.update({ event: "state", payload: STATE_OPEN });
  for (const [p, action] of [
    [0, "skip"],
    [0.3, "skip"],
    [0.7, "ask"],
    [1, "ask"],
  ]) {
    panel.update({ event: "jev", payload: { action, p, latencyMs: 9 } });
    const line = panel.lines(60).find((entry) => entry.startsWith("  jev"));
    assert.ok(line, `jev line present for p=${p}`);
    assert.ok(
      line.includes(
        `p ${p === 0 ? ".00" : p === 1 ? "1.00" : p.toFixed(2).slice(1)}`,
      ),
    );
    assert.equal(visibleWidth(line) <= 60, true);
  }
});

test("a skipped turn shows its reason and a closed connection shows closed", () => {
  const panel = createPanel();
  panel.update({ event: "state", payload: STATE_OPEN });
  panel.update({
    event: "audio",
    payload: { level: 0.2, speech: true, silenceMs: 0 },
  });
  panel.update({
    event: "speaker",
    payload: {
      personId: "unknown",
      name: null,
      confidence: null,
      margin: null,
      gateOk: false,
      reason: "unknown_speaker",
    },
  });
  panel.update({
    event: "turn",
    payload: { phase: "skipped", speechMs: 400, reason: "unknown_speaker" },
  });
  const skipped = panel.lines(120);
  assert.ok(skipped[0].includes("unknown"));
  assert.ok(skipped[0].includes("gate blocked: unknown_speaker"));
  assert.ok(skipped[1].includes("skipped: unknown_speaker"));

  panel.update({
    event: "state",
    payload: { ...STATE_OPEN, connection: "closed" },
  });
  assert.deepEqual(panel.lines(120), ["○ closed"]);
  assert.deepEqual(panel.lines(40), ["○ closed"]);

  panel.update({ event: "state", payload: STATE_OPEN });
  assert.ok(panel.lines(120)[0].includes("gate blocked: unknown_speaker"));
});

test("text longer than the width is truncated with an ellipsis and no line overflows", () => {
  const longName = "Александр Александрович Максимилиановский";
  const longAsk = `Проверь пожалуйста ${"очень длинный текст ".repeat(20)}`;
  const longAnswer = `Готово: ${"подробный рассказ ".repeat(30)}`;

  for (const width of [40, 60, 80, 120]) {
    const panel = createPanel();
    panel.update({ event: "state", payload: STATE_OPEN });
    panel.update({
      event: "audio",
      payload: { level: 0.75, speech: true, silenceMs: 0 },
    });
    panel.update({
      event: "speaker",
      payload: {
        personId: "owner",
        name: longName,
        confidence: 0.91,
        margin: 0.88,
        gateOk: true,
        reason: "speaker_permitted",
      },
    });
    panel.update({
      event: "turn",
      payload: {
        phase: "committed",
        speechMs: 2000,
        reason: "speaker_permitted",
      },
    });
    panel.update({
      event: "jev",
      payload: { action: "defer", p: 0.45, latencyMs: 512 },
    });
    panel.update({
      event: "ask",
      payload: { id: "a1", text: longAsk, speaker: "owner", source: "model" },
    });
    panel.update({
      event: "answer",
      payload: { id: "a1", text: longAnswer, latencyMs: 1000 },
    });

    const lines = panel.lines(width);
    assert.equal(lines.length <= 6, true, `at most six lines at ${width}`);
    for (const line of lines) {
      assert.ok(
        visibleWidth(line) <= width,
        `line overflows ${width}: ${JSON.stringify(line)}`,
      );
    }
    assert.ok(
      lines.some((line) => line.includes("…")),
      `ellipsis present at ${width}`,
    );
    if (width >= 60) {
      const caller = lines.find((line) => line.startsWith("  caller "));
      const braid = lines.find((line) => line.startsWith("  braid  "));
      assert.ok(
        caller && stripAnsi(caller).endsWith("…"),
        `caller truncated at ${width}`,
      );
      assert.ok(
        braid && stripAnsi(braid).endsWith("…"),
        `braid truncated at ${width}`,
      );
    } else {
      assert.ok(!lines.some((line) => line.startsWith("  caller ")));
      assert.ok(!lines.some((line) => line.startsWith("  sys ")));
    }
    const focal = lines[0];
    assert.ok(focal.includes("gate ok"), `gate stays visible at ${width}`);
    if (width <= 60) assert.ok(focal.includes("…"));
  }
});

test("an event that changes nothing leaves the rendered lines identical", () => {
  const panel = driveScriptedTurn(createPanel());
  const before = panel.lines(120);
  panel.update({
    event: "log",
    payload: { level: "info", event: "heartbeat", data: { ws: 1 } },
  });
  assert.deepEqual(panel.lines(120), before);
  panel.update({ event: "state", payload: { ...STATE_OPEN } });
  assert.deepEqual(panel.lines(120), before);
  panel.update({ event: "playback", payload: { state: "start", id: "a1" } });
  assert.deepEqual(panel.lines(120), before);
  panel.update({
    event: "followup",
    payload: { id: "f1", text: "ещё", state: "queued" },
  });
  assert.deepEqual(panel.lines(120), before);
});

test("clear() returns the panel to its idle state", () => {
  const fresh = createPanel();
  assert.deepEqual(fresh.lines(120), []);
  const panel = driveScriptedTurn(createPanel());
  assert.ok(panel.lines(120).length > 0);
  panel.clear();
  assert.deepEqual(panel.lines(120), []);
  assert.deepEqual(panel.lines(40), []);
  assert.deepEqual(panel.lines(120), fresh.lines(120));
  panel.update({ event: "state", payload: STATE_OPEN });
  assert.ok(panel.lines(120)[0].includes("idle"));
});

test("colour comes from the palette and changes no text or width", () => {
  const plain = driveScriptedTurn(createPanel()).lines(120);
  const themed = driveScriptedTurn(
    createPanel({ palette: ANSI_PALETTE }),
  ).lines(120);
  assert.deepEqual(themed.map(stripAnsi), plain);
  for (const line of themed) assert.ok(visibleWidth(line) <= 120);
  assert.ok(
    themed[0].startsWith("\x1b[32m●\x1b[39m"),
    "gate-ok glyph is success",
  );
  assert.ok(themed[1].includes("\x1b[32mcommitted\x1b[39m"));
  assert.ok(
    themed[2].includes("\x1b[36mask\x1b[39m"),
    "jev action carries accent",
  );
  assert.ok(
    themed[5].includes("\x1b[32mopen\x1b[39m"),
    "open connection is success",
  );
  assert.equal(themed[3], plain[3], "exchange text carries no colour");
  assert.equal(themed[4], plain[4], "answer carries no colour");
});

test("a new open turn clears the previous speaker until its own event lands", () => {
  const panel = createPanel();
  panel.update({ event: "state", payload: STATE_OPEN });
  panel.update({
    event: "speaker",
    payload: {
      personId: "owner",
      name: "Алексей",
      confidence: 0.97,
      margin: 0.94,
      gateOk: true,
      reason: "speaker_permitted",
    },
  });
  assert.ok(panel.lines(120)[0].includes("Алексей"));
  panel.update({ event: "turn", payload: { phase: "open", speechMs: 0 } });
  assert.ok(panel.lines(120)[0].includes("listening"));
  assert.ok(!panel.lines(120)[0].includes("Алексей"));
});

test("malformed events do not throw and leave the state alone", () => {
  const panel = driveScriptedTurn(createPanel());
  const before = panel.lines(120);
  assert.doesNotThrow(() => panel.update({ event: "audio", payload: "bad" }));
  assert.doesNotThrow(() => panel.update({ event: "turn", payload: {} }));
  assert.doesNotThrow(() => panel.update({ event: "jev", payload: {} }));
  assert.doesNotThrow(() => panel.update({ event: "mystery", payload: {} }));
  assert.doesNotThrow(() => panel.update(null));
  assert.deepEqual(panel.lines(120), before);
});

function createFakeClock(start = 1000) {
  let time = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => time,
    setTimer(callback, delayMs) {
      const id = nextId++;
      timers.set(id, { at: time + delayMs, callback });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = time + ms;
      for (;;) {
        let dueId = 0;
        let dueAt = Number.POSITIVE_INFINITY;
        for (const [id, entry] of timers) {
          if (entry.at <= target && entry.at < dueAt) {
            dueAt = entry.at;
            dueId = id;
          }
        }
        if (dueId === 0) break;
        const entry = timers.get(dueId);
        timers.delete(dueId);
        time = entry.at;
        entry.callback();
      }
      time = target;
    },
  };
}

test("widget host throttles writes to one per 100 ms and skips unchanged lines", () => {
  const clock = createFakeClock();
  const writes = [];
  const ui = {
    setWidget(key, content) {
      writes.push({ key, content, at: clock.now() });
    },
  };
  const host = createPanelWidget({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    width: () => 80,
  });
  host.attach(ui);
  host.begin();
  const send = (event, payload) =>
    host.handleMessage({ type: "voice-event", event, payload });

  send("state", STATE_OPEN);
  send("audio", { level: 0.1, speech: false, silenceMs: 0 });
  assert.equal(writes.length, 1, "first event paints immediately");
  assert.equal(writes[0].key, "voice");
  assert.ok(Array.isArray(writes[0].content));

  for (let i = 0; i < 200; i++) {
    clock.advance(5);
    send("audio", { level: (i % 100) / 100, speech: true, silenceMs: 0 });
  }
  const atEnd = clock.now();
  clock.advance(300);

  const inFirstSecond = writes.filter(
    (entry) => entry.at >= 1000 && entry.at < 2000,
  );
  assert.equal(inFirstSecond.length, 10, "ten writes in the first second");
  for (let i = 1; i < writes.length; i++) {
    assert.ok(
      writes[i].at - writes[i - 1].at >= 100,
      `writes ${writes[i - 1].at} -> ${writes[i].at} are closer than 100 ms`,
    );
  }
  assert.ok(atEnd >= 2000);

  const settledAt = clock.now();
  const beforeUnchanged = writes.length;
  send("state", STATE_OPEN);
  send("log", { level: "info", event: "heartbeat", data: {} });
  clock.advance(500);
  assert.equal(writes.length, beforeUnchanged, "unchanged lines write nothing");

  const beforeChanged = writes.length;
  send("audio", { level: 1, speech: true, silenceMs: 0 });
  assert.equal(writes.length, beforeChanged + 1, "changed lines write once");
  assert.ok(writes.at(-1).content.join("\n").includes("██████████"));
  assert.ok(writes.at(-1).at >= settledAt);

  assert.equal(host.toggle(), false);
  assert.equal(writes.at(-1).content, undefined, "toggle off removes widget");
  const afterOff = writes.length;
  send("audio", { level: 0.25, speech: true, silenceMs: 0 });
  clock.advance(300);
  assert.equal(writes.length, afterOff, "disabled panel writes nothing");
  assert.equal(host.toggle(), true);
  assert.ok(Array.isArray(writes.at(-1).content), "toggle on restores lines");
  assert.ok(writes.at(-1).content.join("\n").includes("██▌░░░░░░░"));

  host.end();
  assert.equal(writes.at(-1).content, undefined, "end removes widget");
  const afterEnd = writes.length;
  send("state", STATE_OPEN);
  clock.advance(300);
  assert.equal(writes.length, afterEnd, "inactive host ignores events");
  host.begin();
  send("state", STATE_OPEN);
  assert.equal(writes.length, afterEnd + 1, "begin starts a fresh session");
});

test("widget host ignores non-voice-event and malformed messages", () => {
  const clock = createFakeClock();
  const writes = [];
  const host = createPanelWidget({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    width: () => 80,
  });
  host.attach({ setWidget: (key, content) => writes.push({ key, content }) });
  host.begin();
  host.handleMessage({ type: "answer", text: "nope" });
  host.handleMessage("junk");
  host.handleMessage({ type: "voice-event", event: "audio", payload: "bad" });
  host.handleMessage({ type: "voice-event", event: "audio", payload: null });
  clock.advance(300);
  assert.equal(writes.length, 0);
});

test("voice extension receives voice-event over IPC, toggles /voice panel and removes on stop", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "voice-panel-wiring-"));
  const fakeChildPath = join(tmp, "fake-child.mjs");
  const agentDir = join(tmp, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), "{}");
  writeFileSync(
    fakeChildPath,
    `
const send = (event, payload) => { try { process.send({ type: "voice-event", event, payload }); } catch {} };
setTimeout(() => send("state", { mode: "manual", connection: "open", replyHold: false, systemOne: "shadow", version: "0.6.0" }), 30);
setTimeout(() => send("audio", { level: 0.5, speech: true, silenceMs: 0 }), 60);
setTimeout(() => { try { process.send({ type: "not-a-voice-event" }); } catch {} }, 80);
process.stdin.on("data", (data) => { if (String(data).includes('"type":"stop"')) setTimeout(() => process.exit(0), 20); });
process.on("SIGTERM", () => process.exit(0));
`,
  );
  process.env.FISH_VOICE_DIR = tmp;
  process.env.FISH_VOICE_CLIENT = fakeChildPath;
  process.env.FISH_VOICE_BRIDGE_LOG = join(tmp, "bridge.log");
  process.env.FISH_API_KEY = "test-key";
  process.env.HOME = tmp;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const { default: voiceExtension } = await import("../index.ts");
  const commands = new Map();
  const fakePi = {
    registerCommand(name, options) {
      commands.set(name, options);
    },
    on() {},
    sendUserMessage() {},
  };
  const writes = [];
  const notices = [];
  const FG = {
    accent: 36,
    success: 32,
    warning: 33,
    error: 31,
    muted: 90,
    dim: 2,
  };
  const ctx = {
    ui: {
      notify(text, level) {
        notices.push({ text, level });
      },
      setWidget(key, content) {
        writes.push({ key, content, at: Date.now() });
      },
      theme: {
        fg(token, text) {
          return `\x1b[${FG[token] ?? 39}m${text}\x1b[39m`;
        },
      },
    },
  };

  try {
    voiceExtension(fakePi);
    await commands.get("voice").handler("", ctx);

    const deadline = Date.now() + 3000;
    while (
      Date.now() < deadline &&
      !writes.some(
        (w) => Array.isArray(w.content) && w.content.join("\n").includes("█"),
      )
    ) {
      await sleep(20);
    }
    assert.ok(writes.length >= 1, "child voice-event reached setWidget");
    const shown = writes.find((w) => Array.isArray(w.content));
    assert.ok(shown, "widget was set with lines");
    assert.equal(shown.key, "voice");
    assert.ok(shown.content.length <= 6);
    const joined = shown.content.join("\n");
    assert.ok(joined.includes("manual"), "system state mode reached the panel");
    assert.ok(
      joined.includes("\x1b[32mopen\x1b[39m"),
      "connection state is themed",
    );
    const columns = process.stdout.columns;
    const limit =
      typeof columns === "number" && columns > 2
        ? Math.max(20, columns - 2)
        : 98;
    for (const line of shown.content) {
      assert.ok(visibleWidth(line) <= limit, `line fits widget width ${limit}`);
    }

    await sleep(150);
    await commands.get("voice").handler("panel", ctx);
    assert.equal(writes.at(-1).content, undefined, "panel off removes widget");
    assert.ok(notices.some((n) => n.text === "Voice panel off."));

    await commands.get("voice").handler("panel", ctx);
    assert.ok(Array.isArray(writes.at(-1).content), "panel on restores widget");
    assert.ok(notices.some((n) => n.text === "Voice panel on."));

    await commands.get("voice").handler("", ctx);
    assert.equal(
      writes.at(-1).content,
      undefined,
      "stopping the session removes widget",
    );
    assert.ok(notices.some((n) => n.text === "Fish voice stopped."));
    await sleep(200);
  } finally {
    try {
      await commands.get("voice").handler("stop", ctx);
    } catch {
      /* the child may already be stopped */
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});
