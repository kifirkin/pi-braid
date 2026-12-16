/**
 * TUI-safe logging gate, session label binding on the factory and the
 * no-console scanner over the telegram sources.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import telegramExtension, {
  env,
  log,
  setLogSink,
  ENV_VERBOSE,
} from "../dist/index.js";
import { BOT_TOKEN } from "./fixtures.mjs";
import { sleep } from "./helpers/poll.mjs";
import {
  currentIdentityLine,
  resetIdentityCache,
  setIdentitySessionSource,
} from "../dist/lib/identity.js";
import {
  withEnv,
  makeFakePi,
  emptyUpdatesFetch,
  tmpStateFile,
  withConsole,
  withSink,
} from "./index-helpers.mjs";

export function registerLogsLifecycleTests() {
  // ── TUI-safe logging gate ───────────────────────────────────────────────────
  // The extension's log() helper must emit ZERO console output for every level —
  // any extension stdout write lands in the interactive TUI input field and
  // corrupts it. warn/error route through the setLogSink(ctx.ui.notify) sink
  // (16f); with no sink bound they are SILENT (never console). debug/info stay
  // silent by default; BRAID_TG_VERBOSE=1 (alias TELEGRAM_VERBOSE) routes them
  // to the sink as info toasts, still never console.

  test("log: NO console.* from any level — with no sink even warn+error are silent (16f)", async () => {
    withEnv(
      { BRAID_TG_VERBOSE: undefined, TELEGRAM_VERBOSE: undefined },
      () => {
        setLogSink(undefined);
        const calls = withConsole(() => {
          log("warn", "inbound poll error: boom");
          log("error", "telegram poll crash: bad");
          log("debug", "telegram: retried update 42");
          log("info", "telegram inbound poller started");
        });
        assert.equal(
          calls.length,
          0,
          "no sink => zero console output at every level",
        );
      },
    );
  });

  test("log: warn + error route to the notify sink with warning/error level (never console)", async () => {
    withEnv(
      { BRAID_TG_VERBOSE: undefined, TELEGRAM_VERBOSE: undefined },
      () => {
        const consoleCalls = withConsole(() => {
          const sinkCalls = withSink(() => {
            log("warn", "inbound poll error: boom");
            log("error", "telegram poll crash: bad");
          });
          assert.equal(sinkCalls.length, 2);
          assert.equal(sinkCalls[0].type, "warning");
          assert.equal(
            sinkCalls[0].message,
            "[telegram] inbound poll error: boom",
          );
          assert.equal(sinkCalls[1].type, "error");
          assert.equal(
            sinkCalls[1].message,
            "[telegram] telegram poll crash: bad",
          );
        });
        assert.equal(
          consoleCalls.length,
          0,
          "never console.* — the TUI is not polluted",
        );
      },
    );
  });

  test("log: debug + info emit NOTHING by default — no sink call, no console call", async () => {
    withEnv(
      { BRAID_TG_VERBOSE: undefined, TELEGRAM_VERBOSE: undefined },
      () => {
        const consoleCalls = withConsole(() => {
          const sinkCalls = withSink(() => {
            log("debug", "telegram: retried update 42");
            log("info", "telegram inbound poller started");
            log("info", "telegram getUpdates recovered after 3 errors");
          });
          assert.equal(
            sinkCalls.length,
            0,
            "per-cycle chatter never reaches the sink by default",
          );
        });
        assert.equal(consoleCalls.length, 0);
      },
    );
  });

  test("log: BRAID_TG_VERBOSE=1 routes debug + info to the sink as info (still never console)", async () => {
    withEnv({ BRAID_TG_VERBOSE: "1", TELEGRAM_VERBOSE: undefined }, () => {
      const consoleCalls = withConsole(() => {
        const sinkCalls = withSink(() => {
          log("debug", "telegram: retried update 42");
          log("info", "telegram inbound poller started");
          log("info", "telegram getUpdates recovered after 1 error");
          log("warn", "inbound poll error: boom");
        });
        assert.deepEqual(
          sinkCalls.map((c) => c.type),
          ["info", "info", "info", "warning"],
        );
        assert.equal(
          sinkCalls[0].message,
          "[telegram] telegram: retried update 42",
        );
        assert.equal(
          sinkCalls[1].message,
          "[telegram] telegram inbound poller started",
        );
        assert.equal(
          sinkCalls[2].message,
          "[telegram] telegram getUpdates recovered after 1 error",
        );
        assert.equal(
          sinkCalls[3].message,
          "[telegram] inbound poll error: boom",
        );
      });
      assert.equal(
        consoleCalls.length,
        0,
        "verbose still goes through the sink, never console",
      );
    });
  });

  test("log: TELEGRAM_VERBOSE alias alone re-enables debug/info to the sink (canonical still wins)", () => {
    withEnv({ BRAID_TG_VERBOSE: undefined, TELEGRAM_VERBOSE: "1" }, () => {
      const sinkCalls = withSink(() =>
        log("info", "telegram inbound poller started"),
      );
      assert.equal(sinkCalls.length, 1);
      assert.equal(sinkCalls[0].type, "info");
    });
    withEnv({ BRAID_TG_VERBOSE: "", TELEGRAM_VERBOSE: "1" }, () => {
      const sinkCalls = withSink(() =>
        log("info", "telegram inbound poller stopped"),
      );
      assert.equal(
        sinkCalls.length,
        1,
        "empty canonical falls through to the alias like every other key",
      );
    });
  });

  test("env alias: TELEGRAM_VERBOSE resolves; BRAID_TG_VERBOSE wins when both set", () => {
    withEnv({ BRAID_TG_VERBOSE: "1", TELEGRAM_VERBOSE: "0" }, () => {
      assert.equal(env(ENV_VERBOSE), "1"); // canonical trumps alias
    });
    withEnv({ BRAID_TG_VERBOSE: undefined, TELEGRAM_VERBOSE: "1" }, () => {
      assert.equal(env(ENV_VERBOSE), "1"); // alias fallback
    });
    withEnv(
      { BRAID_TG_VERBOSE: undefined, TELEGRAM_VERBOSE: undefined },
      () => {
        assert.equal(env(ENV_VERBOSE), undefined); // neither set
      },
    );
  });

  test("log: extra args fold into the notify message (Error becomes its message)", () => {
    withEnv({ BRAID_TG_VERBOSE: "1", TELEGRAM_VERBOSE: undefined }, () => {
      const sinkCalls = withSink(() => {
        log("warn", "inbound poll error", new Error("ECONNRESET"));
      });
      assert.equal(sinkCalls[0].type, "warning");
      assert.equal(
        sinkCalls[0].message,
        "[telegram] inbound poll error ECONNRESET",
      );
    });
  });

  test("factory: the label names the session the live context holds, with no PI_SESSION_ID in the environment", async () => {
    const pi = makeFakePi();
    const SESSION = "5c0ffee0-1111-2222-3333-444455556666";
    try {
      // The assertions live INSIDE the env window: restoring the environment
      // puts PI_SESSION_ID back, and a label rendered after that names the
      // ambient session instead of the one this fixture controls.
      await withEnv(
        {
          BRAID_TG_BOT_TOKEN: BOT_TOKEN,
          TELEGRAM_BOT_TOKEN: undefined,
          BRAID_TG_POLL_DISABLED: "1",
          TELEGRAM_POLL_DISABLED: undefined,
          // The environment pi actually hands an extension (pi-core
          // tools/bash.ts deletes both and re-injects them into bash children
          // only), so nothing but the context can name the session here.
          PI_SESSION_ID: undefined,
          PI_SESSION_FILE: undefined,
          BRAID_SESSION_ROLE: undefined,
        },
        async () => {
          await telegramExtension(pi, { fetch: emptyUpdatesFetch() });

          // The factory is loaded but no context exists yet: the field is honest.
          resetIdentityCache();
          assert.equal(
            currentIdentityLine().includes("· session unknown ·"),
            true,
            "no context, no session to name",
          );

          // session_start binds the live context; the label reads the id from it.
          const start = (pi.handlers.get("session_start") ?? [])[0];
          assert.equal(typeof start, "function", "session_start is registered");
          start(undefined, {
            ui: { notify: () => {} },
            isIdle: () => true,
            cwd: process.cwd(),
            sessionManager: { getSessionId: () => SESSION },
          });
          assert.equal(
            currentIdentityLine().includes("· session 5c0ffee0 ·"),
            true,
            `the factory registers the getter: ${currentIdentityLine()}`,
          );
        },
      );
    } finally {
      setIdentitySessionSource(undefined);
      resetIdentityCache();
    }
  });

  test("factory: session_start binds the sink to ctx.ui.notify; session_shutdown clears it", async () => {
    const notifyCalls = [];
    const fakeCtx = {
      ui: { notify: (message, type) => notifyCalls.push({ message, type }) },
    };
    const pi = makeFakePi();
    const fetchFn = emptyUpdatesFetch();
    // HERMETIC: fake token + fake fetch + poll disabled — the factory must never
    // read the ambient real TELEGRAM_BOT_TOKEN or start a real long-poll (the
    // live bot is single-consumer; a stray poller steals owner messages).
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_POLL_DISABLED: "1",
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_TG_VERBOSE: undefined,
        TELEGRAM_VERBOSE: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    const start = (pi.handlers.get("session_start") ?? [])[0];
    const shutdown = (pi.handlers.get("session_shutdown") ?? [])[0];
    assert.equal(
      typeof start,
      "function",
      "sink binder registered on session_start",
    );
    assert.equal(
      typeof shutdown,
      "function",
      "sink clearer registered on session_shutdown",
    );

    // A live session context (as pi-core's runner provides) binds the notify sink.
    start(undefined, fakeCtx);
    log("error", "telegram poll crash: boom");
    assert.equal(notifyCalls.length, 1);
    assert.equal(notifyCalls[0].type, "error");
    assert.equal(
      notifyCalls[0].message,
      "[telegram] telegram poll crash: boom",
    );

    // Even with a sink bound, nothing ever goes to console.
    const consoleCalls = await withConsole(() =>
      log("warn", "inbound poll error: boom"),
    );
    assert.equal(consoleCalls.length, 0, "sink route never touches console.*");

    // Shutdown clears the sink — warn/error go silent again.
    shutdown(undefined, fakeCtx);
    const notifyBeforeShutdown = notifyCalls.length;
    log("warn", "inbound poll error: boom");
    assert.equal(
      notifyCalls.length,
      notifyBeforeShutdown,
      "sink cleared on session_shutdown — silent again",
    );
    setLogSink(undefined);
  });

  test("src: no console.* call sites anywhere in packages/telegram/src (TUI can never be polluted)", () => {
    function walk(dir) {
      const out = [];
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) out.push(...walk(p));
        else if (p.endsWith(".ts")) out.push(p);
      }
      return out;
    }
    const srcDir = join(process.cwd(), "src");
    const offenders = [];
    for (const rel of walk(srcDir)) {
      // Strip comments so doc prose/prose mentioning console is ignored.
      const stripped = readFileSync(rel, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      stripped.split("\n").forEach((line, i) => {
        if (/console\.(log|warn|error|info|debug)\s*\(/.test(line)) {
          offenders.push(`${rel}:${i + 1}`);
        }
      });
    }
    assert.deepEqual(offenders, [], "no active console.* call in telegram src");
  });

  test("factory: token present + default env => ZERO console output at startup (all lifecycle info gated)", async () => {
    const fetchFn = emptyUpdatesFetch();
    const pi = makeFakePi();
    const calls = await withConsole(async () => {
      await withEnv(
        {
          BRAID_TG_BOT_TOKEN: BOT_TOKEN,
          TELEGRAM_BOT_TOKEN: undefined,
          BRAID_TG_POLL_DISABLED: undefined,
          TELEGRAM_POLL_DISABLED: undefined,
          BRAID_TG_POLL_ENABLED: undefined,
          TELEGRAM_POLL_ENABLED: undefined,
          BRAID_TG_STATE_FILE: tmpStateFile("silent"),
          TELEGRAM_STATE_FILE: undefined,
          BRAID_TG_POLL_INTERVAL_MS: undefined,
          BRAID_TG_VERBOSE: undefined,
          TELEGRAM_VERBOSE: undefined,
        },
        async () => {
          await telegramExtension(pi, { fetch: fetchFn });
        },
      );
    });
    // 3 tools registered (default-off; no poller auto-started).
    assert.equal(pi.tools.length, 3);
    assert.ok(pi.tools.some((t) => t.name === "telegram_send"));
    assert.equal(
      calls.length,
      0,
      "startup sees no stdout from the extension (all lifecycle info gated)",
    );

    // No poller auto-started by default — no lingering timer.
    pi.emit("session_shutdown");
    await sleep(50);
  });
}
