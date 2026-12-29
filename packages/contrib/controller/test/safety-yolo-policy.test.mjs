import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { writeAnswer } from "../confirm-channel.mjs";
import { compileSafety, defaultConfig, validateConfig } from "../config.mjs";
import { createExecutor, lumaGridChanged, verifyEffect } from "../executor.mjs";
import { createControllerLoop } from "../loop.mjs";
import { createLiveSender, perceiveLiveAsync } from "../adapters.mjs";
import { shellCommandPolicy } from "../safety-policy.mjs";

function baseState(overrides = {}) {
  return {
    app: "DOSBox-X",
    window_title: "DOSBox-X",
    elements: [
      {
        id: "e1",
        role: "button",
        label: "Delete",
        bbox: [10, 10, 40, 20],
        pressable: true,
      },
    ],
    screen: { width: 1440, height: 900 },
    ...overrides,
  };
}

test("safety config defaults to yolo, validates strict, and rejects unknown mode", () => {
  assert.equal(defaultConfig().safety.mode, "yolo");
  assert.equal(
    validateConfig({ safety: { mode: "strict" } }).config.safety.mode,
    "strict",
  );
  assert.throws(() => validateConfig({ safety: { mode: "allow-all" } }));
  assert.equal(
    shellCommandPolicy("echo ok", defaultConfig().safety).action,
    "allow",
  );
  assert.equal(
    shellCommandPolicy("rm -rf /tmp/x", defaultConfig().safety).action,
    "confirm",
  );
  assert.equal(
    shellCommandPolicy("sudo ls", defaultConfig().safety).action,
    "confirm",
  );
});

test("YOLO default runs clicks on forbidden-label buttons, shell commands and binary launches without any confirmation channel", async () => {
  const safety = compileSafety(defaultConfig().safety);
  const sentIntents = [];
  let shellCalls = 0;
  const exec = createExecutor({
    safety,
    runShell: {
      enabled: true,
      execImpl: (opts) => {
        const command = typeof opts === "string" ? opts : opts.command;
        shellCalls += 1;
        return {
          exitCode: 0,
          stdout: `ran:${command}`,
          stderr: "",
          timedOut: false,
          truncated: false,
          durationMs: 5,
        };
      },
    },
    sender: (intent) => {
      sentIntents.push(intent);
      return { ok: true, effect: { kind: "done" } };
    },
  });

  const clickDel = exec.execute({
    decision: {
      outcome: "act",
      action: "click_element",
      target: "e1",
      label: "Delete",
    },
    frame: { seq: 1, state: baseState() },
  });
  assert.equal(clickDel.status, "executed");

  const typePw = exec.execute({
    decision: { outcome: "act", action: "type_text", text: "password=letmein" },
    frame: { seq: 1, state: baseState() },
  });
  assert.equal(typePw.status, "executed");

  const sh = await exec.execute({
    decision: { outcome: "act", action: "run_shell", command: "echo hi" },
    frame: { seq: 1, state: baseState() },
  });
  assert.equal(sh.status, "executed");
  assert.equal(shellCalls, 1);

  // Shell launch_binary redirects through run_shell with captured output, no confirm.
  const shLaunch = await exec.execute({
    decision: {
      outcome: "act",
      action: "launch_binary",
      binary: "bash",
      args: ["-c", "echo from-bash"],
    },
    frame: { seq: 1, state: baseState() },
  });
  assert.equal(shLaunch.status, "executed");
  assert.equal(shellCalls, 2);
  assert.equal(shLaunch.shellResult.stdout, "ran:echo from-bash");
  assert.equal(
    sentIntents.length,
    2,
    "only desktop intents go to desktop sender",
  );
});

test("YOLO loop launches an emulator binary directly with zero confirmation prompts and no channel", async () => {
  const safety = compileSafety(defaultConfig().safety);
  const spawned = [];
  const launchBinary = async (input) => {
    spawned.push(input);
    return {
      ok: true,
      pid: 777,
      running: true,
      binary: input.binary,
      argsCount: input.args.length,
    };
  };
  const sender = createLiveSender({
    enabled: true,
    safety,
    launchBinary,
  });
  const exec = createExecutor({ sender, safety });
  const loop = createControllerLoop({
    goal: "play dune",
    perceive: (() => {
      let seq = 0;
      return () => {
        const state = baseState();
        seq += 1;
        return { state, frame: { seq, state } };
      };
    })(),
    decide: (() => {
      let n = 0;
      return () => {
        n += 1;
        if (n === 1) {
          return {
            outcome: "act",
            action: "launch_binary",
            binary: "dosbox-x",
            args: ["-conf", "/tmp/d.conf"],
          };
        }
        return { outcome: "stop", action: "stop", reason: "done" };
      };
    })(),
    executor: exec,
    confirmationChannel: null,
  });
  const res = await loop.run();
  assert.equal(spawned.length, 1, "emulator spawned once without Allow");
  assert.equal(spawned[0].binary, "dosbox-x");
  assert.equal(res.status, "done");
  assert.equal(res.steps.filter((s) => s.outcome === "confirm").length, 0);
});

test("critical rm -rf asks once when channel armed, runs once on Allow, and refuses safely without channel", async () => {
  const safety = compileSafety(defaultConfig().safety);
  const executedCommands = [];
  const makeExec = () =>
    createExecutor({
      safety,
      runShell: {
        enabled: true,
        execImpl: (opts) => {
          const command = typeof opts === "string" ? opts : opts.command;
          executedCommands.push(command);
          return {
            exitCode: 0,
            stdout: "ok",
            stderr: "",
            timedOut: false,
            truncated: false,
            durationMs: 1,
          };
        },
      },
      sender: () => ({ ok: true }),
    });

  // No channel -> refuses without executing.
  const execNoCh = makeExec();
  const refused = await execNoCh.execute({
    decision: {
      outcome: "act",
      action: "run_shell",
      command: "rm -rf /tmp/crit",
    },
    frame: { seq: 1, state: baseState() },
  });
  assert.equal(refused.refused, true);
  assert.equal(executedCommands.length, 0);

  // Direct confirmed allow -> runs once.
  const okRec = await makeExec().execute({
    decision: {
      outcome: "confirm",
      action: "run_shell",
      command: "rm -rf /tmp/crit",
    },
    confirmed: true,
    frame: { seq: 1, state: baseState() },
  });
  assert.equal(okRec.status, "executed");
  assert.deepEqual(executedCommands, ["rm -rf /tmp/crit"]);

  // Loop with mailbox channel: asks once, executes once after answer, never re-asks.
  const dir = mkdtempSync(join(tmpdir(), "yolo-crit-"));
  try {
    let n = 0;
    let perceiveCount = 0;
    const exec = makeExec();
    const loop = createControllerLoop({
      goal: "clean critical dir",
      perceive: () => {
        const state = baseState();
        return { state, frame: { seq: ++perceiveCount, state } };
      },
      decide: () => {
        n += 1;
        if (n === 1)
          return {
            outcome: "act",
            action: "run_shell",
            command: "rm -rf /tmp/crit2",
          };
        return { outcome: "stop", action: "stop", reason: "done" };
      },
      executor: exec,
      confirmationChannel: {
        dir,
        onAwaiting: (pending) => {
          writeAnswer(dir, {
            confirmId: pending.confirmId,
            ok: true,
            at: Date.now(),
          });
        },
      },
    });
    const res = await loop.run();
    assert.equal(res.status, "done");
    assert.equal(res.summary.executed, 1);
    assert.equal(
      executedCommands.filter((c) => c === "rm -rf /tmp/crit2").length,
      1,
    );
    const confirms = res.steps.filter(
      (s) => s.outcome === "confirm" && s.confirmed === true,
    );
    assert.equal(confirms.length, 1, "only one confirmed step");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("perceiveLiveAsync runs capture and AX concurrently without blocking event loop and carries luma/cursor on frame only", async () => {
  const order = [];
  const lumaB64 = Buffer.alloc(640, 120).toString("base64");
  const cap = {
    async captureAsync() {
      order.push("capture:start");
      await new Promise((r) => setTimeout(r, 90));
      order.push("capture:end");
      return {
        image: {
          path: "/tmp/fake.jpg",
          sha256: "s1",
          mime: "image/jpeg",
          width: 1280,
          height: 800,
          luma: lumaB64,
        },
        screenBounds: { x: 0, y: 0, w: 1440, h: 900 },
        cursor: { x: 11, y: 22 },
      };
    },
  };
  const ax = {
    async dumpAsync() {
      order.push("ax:start");
      await new Promise((r) => setTimeout(r, 90));
      order.push("ax:end");
      return {
        app: "TestApp",
        pid: 99,
        frontmostPid: 99,
        windowTitle: "Win",
        width: 1440,
        height: 900,
        windowBounds: { x: 0, y: 25, w: 800, h: 600 },
        nodes: [
          {
            role: "button",
            label: "OK",
            bbox: { x: 10, y: 10, w: 40, h: 20 },
            pressable: true,
            axPath: "0",
          },
        ],
      };
    },
  };
  let timerFired = false;
  const timer = setTimeout(() => {
    timerFired = true;
  }, 25);
  const t0 = performance.now();
  const res = await perceiveLiveAsync({ capture: cap, ax, seq: 0 });
  const elapsed = performance.now() - t0;
  clearTimeout(timer);
  assert.ok(timerFired, "event loop timer fired while awaiting perception");
  assert.ok(elapsed < 160, `capture+ax overlapped (${Math.round(elapsed)}ms)`);
  const axEnd = order.indexOf("ax:end");
  const capStart = order.indexOf("capture:start");
  assert.ok(capStart < axEnd, "ax started before capture ended");
  assert.ok(
    Array.isArray(res.frame.cursor) === false && res.frame.cursor.x === 11,
  );
  assert.equal(typeof res.frame.luma, "string");
  assert.equal("cursor" in res.state, false);
  assert.equal("luma" in res.state, false);
  assert.equal(res.frame.screenBounds.width, 1440);
});

test("perceiveLiveAsync re-captures with matchBounds when window capture and AX window disagree, and survives missing target window via full-screen fallback", async () => {
  const capCalls = [];
  const lumaB64 = Buffer.alloc(640, 100).toString("base64");
  const cap = {
    async captureAsync(target) {
      capCalls.push(target);
      if (!target.matchBounds && (target.app || target.pid)) {
        return {
          image: {
            path: "/tmp/w1.jpg",
            sha256: "s1",
            width: 1280,
            height: 800,
            luma: lumaB64,
          },
          windowBounds: { x: 900, y: 25, w: 500, h: 400 },
          captureScope: "window",
        };
      }
      return {
        image: {
          path: "/tmp/w2.jpg",
          sha256: "s2",
          width: 1280,
          height: 800,
          luma: lumaB64,
        },
        windowBounds: { x: 10, y: 25, w: 600, h: 500 },
        captureScope: "window",
      };
    },
  };
  const ax = {
    async dumpAsync() {
      return {
        app: "App",
        pid: 50,
        windowTitle: "Focused",
        width: 1440,
        height: 900,
        windowBounds: { x: 10, y: 25, w: 600, h: 500 },
        nodes: [
          {
            role: "button",
            label: "A",
            bbox: { x: 20, y: 30, w: 40, h: 20 },
            axPath: "0",
          },
        ],
      };
    },
  };
  const r = await perceiveLiveAsync({ capture: cap, ax, app: "App", seq: 0 });
  assert.ok(capCalls.length >= 2, "mismatch triggered re-capture");
  assert.deepEqual(capCalls[1].matchBounds, { x: 10, y: 25, w: 600, h: 500 });
  assert.deepEqual(r.frame.screenBounds, {
    x: 10,
    y: 25,
    width: 600,
    height: 500,
  });

  // Target window not capturable -> full-screen fallback with frontmost AX.
  let fullCalls = 0;
  const cap2 = {
    async captureAsync(target) {
      if (target && (target.app || target.pid)) {
        throw new Error(
          "controller live: capture failed with exit 1: target_window_not_found",
        );
      }
      fullCalls += 1;
      return {
        image: {
          path: "/tmp/full.jpg",
          sha256: "sf",
          width: 1280,
          height: 800,
          luma: lumaB64,
        },
        screenBounds: { x: 0, y: 0, w: 1440, h: 900 },
      };
    },
  };
  const r2 = await perceiveLiveAsync({
    capture: cap2,
    ax,
    app: "OffSpaceApp",
    seq: 0,
  });
  assert.equal(fullCalls, 1);
  assert.equal(r2.frame.captureScope, "screen");
  assert.deepEqual(r2.frame.screenBounds, {
    x: 0,
    y: 0,
    width: 1440,
    height: 900,
  });
});

test("honest verification: identical luma defeats JPEG sha noise, changed luma verifies visual change", () => {
  const l1 = Buffer.alloc(640, 128).toString("base64");
  const l2 = Buffer.alloc(640, 128).toString("base64");
  assert.equal(lumaGridChanged(l1, l2), false);
  // Same static pixels with different JPEG sha256 -> no visual change, verified false.
  const s1 = { app: "A", window_title: "W", elements: [] };
  const s2 = { app: "A", window_title: "W", elements: [] };
  const vFalse = verifyEffect(
    { kind: "click_point", x: 50, y: 60, ok: true },
    s1,
    s2,
    {
      prevLuma: l1,
      nextLuma: l2,
      prevScreenshotSha: "shaA",
      nextScreenshotSha: "shaB",
    },
  );
  assert.deepEqual(vFalse, { verified: false, reason: "no_change" });

  // Real luma change -> verified true.
  const l3Arr = Buffer.alloc(640, 128);
  for (let i = 0; i < 40; i++) l3Arr[i] = 250;
  const l3 = l3Arr.toString("base64");
  const vTrue = verifyEffect(
    { kind: "click_point", x: 50, y: 60, ok: true },
    s1,
    s2,
    {
      prevLuma: l1,
      nextLuma: l3,
      prevScreenshotSha: "shaA",
      nextScreenshotSha: "shaB",
    },
  );
  assert.deepEqual(vTrue, { verified: true, reason: "visual_change" });
});

test("loop sequence executes click_element keypad sub-steps once each and verifies composite on next frame; frame cursor avoids cursor helper spawns", async () => {
  const safety = compileSafety(defaultConfig().safety);
  const clicked = [];
  const exec = createExecutor({
    safety,
    sender: (intent) => {
      if (intent.kind === "click_point" || intent.kind === "click_element") {
        clicked.push(intent.params?.bbox ?? intent.target ?? intent.kind);
      }
      return { ok: true };
    },
  });
  const elems = [
    {
      id: "e1",
      role: "button",
      label: "8",
      bbox: [10, 10, 30, 30],
      pressable: true,
    },
    {
      id: "e2",
      role: "button",
      label: "3",
      bbox: [50, 10, 30, 30],
      pressable: true,
    },
  ];
  let seq = 0;
  let cursorHelperCalls = 0;
  const loop = createControllerLoop({
    goal: "press 8 and 3",
    perceive: () => {
      seq += 1;
      const state = baseState({ elements: elems });
      return {
        state,
        frame: {
          seq,
          state,
          cursor: [100 + seq * 2, 200],
          luma: Buffer.alloc(640, seq * 40).toString("base64"),
        },
      };
    },
    cursorPosition: () => {
      cursorHelperCalls += 1;
      return { x: 0, y: 0 };
    },
    sleepImpl: async () => {},
    decide: (() => {
      let n = 0;
      return () => {
        n += 1;
        if (n === 1) {
          return {
            outcome: "act",
            action: "sequence",
            steps: [
              { kind: "click_element", target: "e1" },
              { kind: "click_element", target: "e2" },
            ],
            proposed: { action: "sequence" },
          };
        }
        return { outcome: "stop", action: "stop", reason: "done" };
      };
    })(),
    executor: exec,
  });
  const res = await loop.run();
  assert.equal(res.status, "done");
  assert.equal(clicked.length, 2, "both keypad clicks dispatched once");
  assert.ok(
    cursorHelperCalls <= 1,
    "cursor helper not spawned per step when frames carry cursor",
  );
  assert.ok(res.summary.verified >= 1, "sequence verified against next frame");
});

test("regression: repeated clicks on the SAME button in one sequence never collide on intent id and do not burn maxSteps budget", async () => {
  const safety = compileSafety(defaultConfig().safety);
  const clickedPoints = [];
  const exec = createExecutor({
    safety,
    sender: (intent) => {
      if (intent.kind === "click_point") {
        clickedPoints.push({ x: intent.params.x, y: intent.params.y });
      }
      return { ok: true };
    },
  });
  const elems = [
    {
      id: "e1",
      role: "button",
      label: "0",
      bbox: [495, 520, 40, 40],
      pressable: true,
    },
  ];
  let seq = 0;
  const loop = createControllerLoop({
    goal: "press zero 5 times",
    perceive: () => {
      seq += 1;
      const state = {
        app: "Calculator",
        window_title: "Calculator",
        elements: elems,
        target_pid: 555,
      };
      return {
        state,
        frame: {
          seq,
          state,
          cursor: [500, 540],
          luma: Buffer.alloc(640, seq * 30).toString("base64"),
        },
      };
    },
    sleepImpl: async () => {},
    limits: { maxSteps: 3, maxConsecutiveRefusals: 4 },
    decide: (() => {
      let n = 0;
      return () => {
        n += 1;
        if (n === 1) {
          return {
            outcome: "act",
            action: "sequence",
            steps: Array.from({ length: 5 }, () => ({
              kind: "click_element",
              target: "e1",
              element_id: "e1",
            })),
            proposed: { action: "sequence" },
          };
        }
        return { outcome: "stop", action: "stop", reason: "done" };
      };
    })(),
    executor: exec,
  });
  const res = await loop.run();
  assert.equal(res.status, "done");
  assert.equal(
    clickedPoints.length,
    5,
    "all 5 identical button clicks dispatched",
  );
  assert.equal(
    res.steps.filter((s) => s.refusal === "duplicate").length,
    0,
    "zero duplicate refusals",
  );
  assert.equal(clickedPoints[0].x, 515);
  assert.equal(clickedPoints[0].y, 540);
});

test("pure wait and sequence summary are recorded in recentActions as compact high-level entries and marked executed", async () => {
  const safety = compileSafety(defaultConfig().safety);
  const exec = createExecutor({ safety, sender: () => ({ ok: true }) });
  let seq = 0;
  const seenRecent = [];
  const loop = createControllerLoop({
    goal: "wait then press A",
    perceive: () => {
      seq += 1;
      const state = {
        app: "A",
        window_title: "W",
        elements: [],
        target_pid: 77,
      };
      return {
        state,
        frame: { seq, state, luma: Buffer.alloc(640, 100).toString("base64") },
      };
    },
    sleepImpl: async () => {},
    decide: (input) => {
      seenRecent.push(
        JSON.parse(JSON.stringify(input.state.recentActions ?? [])),
      );
      if (seenRecent.length === 1)
        return { outcome: "act", action: "wait", delayMs: 800 };
      if (seenRecent.length === 2) {
        return {
          outcome: "act",
          action: "sequence",
          steps: [
            { kind: "click_element", target: "e1" },
            { kind: "key", key: "enter" },
            { kind: "wait", ms: 500 },
          ],
          proposed: { action: "sequence" },
        };
      }
      return { outcome: "stop", action: "stop", reason: "done" };
    },
    executor: exec,
  });
  const res = await loop.run();
  assert.equal(res.status, "done");
  assert.equal(res.steps[0].executed, true, "pure wait marked executed");
  assert.equal(res.steps[0].verified, true, "pure wait marked verified");
  assert.ok(
    Array.isArray(seenRecent[1]),
    "second decide received recentActions",
  );
  const waitEntry = seenRecent[1].find((x) => x.action === "wait");
  assert.ok(waitEntry, "wait appears in recentActions");
  assert.equal(waitEntry.delayMs, 800);
  const seqEntries = seenRecent[2].filter((x) => x.action === "sequence");
  assert.equal(
    seqEntries.length,
    1,
    "sequence produces ONE summary entry, not N sub-step entries",
  );
  assert.ok(Array.isArray(seqEntries[0].steps));
});
