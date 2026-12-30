import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createGameApi } from "../game-api.mjs";

function makeFakeHelper() {
  const calls = [];
  const helper = {
    calls,
    async setWatchdog(ms) {
      calls.push(["setWatchdog", ms]);
      return { ok: true };
    },
    async target(fields) {
      calls.push(["target", fields]);
      return {
        ok: true,
        windowId: 42,
        pid: 100,
        appName: "Game",
        title: "Game",
        scale: 1,
        bounds: { x: 10, y: 20, width: 320, height: 200 },
      };
    },
    async frame(opts) {
      calls.push(["frame", opts]);
      if (opts.format === "luma") {
        return {
          ok: true,
          format: "luma",
          width: 4,
          height: 4,
          lumaBase64: Buffer.alloc(16, 80).toString("base64"),
          bounds: { x: 10, y: 20, width: 320, height: 200 },
          ageMs: 5,
        };
      }
      return {
        ok: true,
        format: "jpeg",
        width: 4,
        height: 4,
        jpegBase64: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64"),
        bytes: 4,
        bounds: { x: 10, y: 20, width: 320, height: 200 },
        ageMs: 7,
      };
    },
    async keyDown() {
      calls.push(["keyDown"]);
      return { ok: true };
    },
    async keyUp() {
      calls.push(["keyUp"]);
      return { ok: true };
    },
    async keyTap(key) {
      calls.push(["keyTap", key]);
      return { ok: true };
    },
    async panicRelease() {
      calls.push(["panicRelease"]);
      return { ok: true, released: 1 };
    },
    async close() {
      calls.push(["close"]);
    },
  };
  return helper;
}

function makeReq(method, body = null) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = body ? { "content-type": "application/json" } : {};
  req.url = "/";
  return req;
}

function makeRes() {
  const res = new EventEmitter();
  res.status = 0;
  res.headers = {};
  res.body = null;
  res.writableEnded = false;
  res.destroyed = false;
  res.writeHead = (status, headers = {}) => {
    res.status = status;
    res.headers = headers;
  };
  res.write = (chunk) => {
    res.body = res.body
      ? Buffer.concat([res.body, Buffer.from(chunk)])
      : Buffer.from(chunk);
    return true;
  };
  res.end = (chunk) => {
    if (chunk !== undefined) {
      res.body = res.body
        ? Buffer.concat([res.body, Buffer.from(chunk)])
        : Buffer.from(chunk);
    }
    res.writableEnded = true;
  };
  res.setHeader = (name, value) => {
    res.headers[name] = value;
  };
  return res;
}

function makeCtx(method, pathname, body = null, query = "") {
  const req = makeReq(method, body);
  const res = makeRes();
  const url = new URL(`http://127.0.0.1${pathname}${query}`);
  return {
    req,
    res,
    pathname,
    url,
    isJsonContentType: (value) =>
      String(value ?? "")
        .split(";")[0]
        .trim()
        .toLowerCase() === "application/json",
    readJsonBody: async () => ({ body: body ?? {} }),
    bodyLimitBytes: 65536,
    sendTooLarge: () => {
      res.status = 413;
      res.end();
    },
    sendJson: (target, status, payload) => {
      target.writeHead(status, { "Content-Type": "application/json" });
      target.end(JSON.stringify(payload));
    },
  };
}

test("game-api: target, frame, frame.jpg, skill and release routes", async () => {
  const helper = makeFakeHelper();
  const api = createGameApi({
    config: { streamFps: 8, keyWatchdogMs: 2500 },
    helper,
  });

  const targetCtx = makeCtx("POST", "/v1/game/target", { appName: "Game" });
  assert.equal(await api.handleGame(targetCtx), true);
  assert.equal(targetCtx.res.status, 200);
  const targetBody = JSON.parse(targetCtx.res.body.toString("utf8"));
  assert.equal(targetBody.ok, true);
  assert.equal(targetBody.windowId, 42);
  assert.deepEqual(helper.calls[0], ["setWatchdog", 2500]);

  const frameCtx = makeCtx(
    "GET",
    "/v1/game/frame",
    null,
    "?format=luma&maxEdge=320",
  );
  assert.equal(await api.handleGame(frameCtx), true);
  const frameBody = JSON.parse(frameCtx.res.body.toString("utf8"));
  assert.equal(frameBody.ok, true);
  assert.equal(frameBody.format, "luma");
  assert.equal(Buffer.from(frameBody.lumaBase64, "base64").length, 16);

  const jpgCtx = makeCtx("GET", "/v1/game/frame.jpg", null, "?maxEdge=640");
  assert.equal(await api.handleGame(jpgCtx), true);
  assert.equal(jpgCtx.res.status, 200);
  assert.equal(jpgCtx.res.headers["Content-Type"], "image/jpeg");
  assert.equal(jpgCtx.res.headers["X-Width"], "4");
  assert.equal(jpgCtx.res.headers["X-Height"], "4");
  assert.deepEqual([...jpgCtx.res.body], [0xff, 0xd8, 0xff, 0xd9]);

  const startCtx = makeCtx("POST", "/v1/game/skill", {
    kind: "tile_sequence",
    params: { moves: ["up"], stepMs: 20 },
  });
  assert.equal(await api.handleGame(startCtx), true);
  assert.equal(startCtx.res.status, 200);
  const started = JSON.parse(startCtx.res.body.toString("utf8"));
  assert.equal(started.ok, true);
  assert.match(started.handle, /^skill-\d+$/);
  await api.getSkills().waitForIdle(1000);

  const getCtx = makeCtx(
    "GET",
    "/v1/game/skill",
    null,
    `?id=${started.handle}`,
  );
  assert.equal(await api.handleGame(getCtx), true);
  const fetched = JSON.parse(getCtx.res.body.toString("utf8"));
  assert.equal(fetched.skill.status, "done");
  assert.equal(fetched.skill.telemetry.executedMoves, 1);

  const listCtx = makeCtx("GET", "/v1/game/skills");
  assert.equal(await api.handleGame(listCtx), true);
  const listBody = JSON.parse(listCtx.res.body.toString("utf8"));
  assert.equal(listBody.skills.length, 1);

  const stopCtx = makeCtx("POST", "/v1/game/skill/stop", {});
  assert.equal(await api.handleGame(stopCtx), true);
  assert.equal(stopCtx.res.status, 200);

  const releaseCtx = makeCtx("POST", "/v1/game/release", {});
  assert.equal(await api.handleGame(releaseCtx), true);
  const releaseBody = JSON.parse(releaseCtx.res.body.toString("utf8"));
  assert.equal(releaseBody.ok, true);
  assert.equal(releaseBody.released, 1);
  assert.ok(helper.calls.some((call) => call[0] === "panicRelease"));

  await api.close();
  assert.ok(helper.calls.some((call) => call[0] === "close"));
});

test("game-api: disabled config returns 503 and unknown path is not handled", async () => {
  const helper = makeFakeHelper();
  const api = createGameApi({ config: { enabled: false }, helper });
  const ctx = makeCtx("GET", "/v1/game/skills");
  assert.equal(await api.handleGame(ctx), true);
  assert.equal(ctx.res.status, 503);
  const unknown = makeCtx("GET", "/v1/other");
  assert.equal(await api.handleGame(unknown), false);
  await api.close();
});

test("game-api: createGameApi does not touch process.platform until a route needs the helper", () => {
  const api = createGameApi();
  assert.equal(typeof api.handleGame, "function");
  assert.equal(api.mjpegClientCount(), 0);
});
