import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mapAxNode } from "../adapters.mjs";
import { runLoop, runPerceive } from "../cli.mjs";

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function jpegHeader(width, height) {
  const buf = Buffer.alloc(23);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xc0;
  buf.writeUInt16BE(17, 4);
  buf[6] = 8;
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[21] = 0xff;
  buf[22] = 0xd9;
  return buf;
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "jev-ax-scope-cli-test-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function fixtureImage() {
  return {
    path: "/tmp/ax-scope-screen.png",
    sha256: "a".repeat(64),
    mime: "image/png",
    width: 1280,
    height: 800,
  };
}

// ── CLI threading ──────────────────────────────────────────────────────────

test("CLI perceive --live threads --app and --pid into the AX dump and rejects invalid pids", async () => {
  await withTempDir(async (dir) => {
    const env = { HOME: dir, BRAID_HOME: dir };
    const dumpCalls = [];
    const image = fixtureImage();
    const nodes = Array.from({ length: 6 }, (_, i) =>
      mapAxNode({
        role: "button",
        label: `C${i}`,
        bbox: [10 + i * 10, 10, 60, 20],
        axPath: `0.${i}`,
        pressable: true,
      }),
    );
    const capture = {
      status: () => ({ available: true, screenRecording: true }),
      capture: () => ({ image }),
    };
    const ax = {
      status: () => ({ available: true, accessibilityTrusted: true }),
      dump: (args) => {
        dumpCalls.push(args);
        return {
          app: "Calculator",
          pid: 111,
          frontmostPid: 111,
          windowBounds: { x: 0, y: 0, w: 400, h: 300 },
          windowTitle: "Calculator",
          width: 1280,
          height: 800,
          nodes,
        };
      },
    };
    const byApp = runPerceive(["--live", "--enable", "--app", "Calculator"], {
      env,
      log: () => {},
      capture,
      ax,
    });
    assert.deepEqual(dumpCalls[0], { app: "Calculator" });
    assert.equal(byApp.state.app, "Calculator");
    const byPid = runPerceive(["--live", "--enable", "--pid", "4242"], {
      env,
      log: () => {},
      capture,
      ax,
    });
    assert.deepEqual(dumpCalls[1], { pid: 4242 });
    assert.equal(byPid.state.target_pid, 111);
    assert.throws(
      () =>
        runPerceive(["--live", "--enable", "--pid", "abc"], {
          env,
          log: () => {},
          capture,
          ax,
        }),
      /--pid must be an integer > 1/,
    );
    assert.throws(
      () =>
        runPerceive(["--live", "--enable", "--pid", "1"], {
          env,
          log: () => {},
          capture,
          ax,
        }),
      /--pid must be an integer > 1/,
    );
  });
});

test("CLI run --live threads --app into the AX dump and keeps axPath out of the gateway request", async () => {
  await withTempDir(async (dir) => {
    mkdirSync(join(dir, "controller"), { recursive: true });
    writeFileSync(
      join(dir, "controller", "config.json"),
      JSON.stringify({ planner: { mode: "jev" } }),
    );
    const bytes = jpegHeader(640, 400);
    const axCalls = [];
    const requests = [];
    const run = ({ tool, args }) => {
      if (args.includes("--status")) {
        if (tool === "capture")
          return {
            status: 0,
            stdout: JSON.stringify({ screenRecording: true }),
            stderr: "",
          };
        if (tool === "ax")
          return {
            status: 0,
            stdout: JSON.stringify({ accessibilityTrusted: true }),
            stderr: "",
          };
        if (tool === "input")
          return {
            status: 0,
            stdout: JSON.stringify({
              accessibilityTrusted: true,
              postEventAccess: true,
            }),
            stderr: "",
          };
      }
      if (tool === "capture") {
        const out = args[args.indexOf("--out") + 1];
        writeFileSync(out, bytes);
        return {
          status: 0,
          stdout: JSON.stringify({
            width: 640,
            height: 400,
            bytes: bytes.length,
            ms: 1,
            sha256: sha256Hex(bytes),
            path: out,
            mode: "live",
          }),
          stderr: "",
        };
      }
      if (tool === "ax") {
        axCalls.push(args);
        return {
          status: 0,
          stdout: JSON.stringify({
            app: "Calculator",
            pid: 111,
            frontmostPid: 111,
            windowBounds: [0, 0, 400, 300],
            windowTitle: "Calculator",
            width: 640,
            height: 400,
            nodes: Array.from({ length: 6 }, (_, i) => ({
              role: "button",
              label: `C${i}`,
              value: "",
              bbox: [10 + i * 10, 10, 60, 20],
              focused: false,
              enabled: true,
              axPath: `0.${i}`,
              pressable: true,
            })),
          }),
          stderr: "",
        };
      }
      throw new Error(`unexpected helper call ${tool} ${args.join(" ")}`);
    };
    const fetchImpl = (url, init) => {
      requests.push(JSON.parse(init.body));
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          answers: {
            action: {
              type: "choice",
              choice: "stop",
              probabilities: { stop: 0.95 },
              confidence: 0.95,
            },
            target: {
              type: "choice",
              choice: "none",
              probabilities: { none: 1 },
              confidence: 1,
            },
            goal_reached: { type: "noul", noul: 0.95 },
            next_action_safe: { type: "noul", noul: 0.95 },
          },
        }),
      });
    };
    const output = await runLoop(
      [
        "--live",
        "--enable",
        "--goal",
        "inspect the window",
        "--app",
        "Calculator",
        "--runs-dir",
        join(dir, "runs"),
        "--json",
      ],
      {
        env: { HOME: dir, BRAID_HOME: dir, AGENT_ZERO_API_KEY_P0: "test-key" },
        log: () => {},
        run,
        fetchImpl,
        baseDir: dir,
      },
    );
    assert.equal(output.live, true);
    assert.equal(output.status, "done");
    assert.ok(axCalls.length >= 1);
    assert.ok(axCalls[0].includes("--app"));
    assert.equal(axCalls[0][axCalls[0].indexOf("--app") + 1], "Calculator");
    assert.equal(axCalls[0].includes("--pid"), false);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].state.screen_state.app, "Calculator");
    assert.equal(JSON.stringify(requests[0]).includes("axPath"), false);
    assert.equal(JSON.stringify(requests[0]).includes("pressable"), false);
    await assert.rejects(
      runLoop(["--live", "--goal", "x", "--pid", "nope"], {
        env: { HOME: dir, BRAID_HOME: dir },
        log: () => {},
      }),
      /--pid must be an integer > 1/,
    );
  });
});
