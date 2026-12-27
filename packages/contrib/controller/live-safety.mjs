// Shared live-session safety wiring: default string helper, read-only cursor
// takeover reader and the double-Esc stop monitor. Every resolver degrades to
// null or a no-op instead of throwing, so a missing helper or Swift tool never
// blocks a live loop.
import { createCursorReader } from "./cursor.mjs";
import { startEscStopMonitor } from "./esc-stop.mjs";
import { createStringHelper } from "./string-helper.mjs";

/** Resolve the string helper for a live session. An explicit helper always
 *  wins; otherwise one is built from config.stringHelper when enabled.
 *  Returns null when disabled or when construction fails. */
export function resolveLiveStringHelper({
  config = null,
  stringHelper = null,
  create = null,
  env,
} = {}) {
  if (stringHelper !== null && stringHelper !== undefined) return stringHelper;
  if (config?.stringHelper?.enabled === false) return null;
  try {
    const factory = typeof create === "function" ? create : createStringHelper;
    const options = { ...(config?.stringHelper ?? {}) };
    delete options.enabled;
    if (env !== undefined) options.env = env;
    const helper = factory(options);
    return helper && typeof helper === "object" ? helper : null;
  } catch {
    return null;
  }
}

/** Resolve the read-only cursor position reader for user-takeover detection.
 *  An explicit function wins; otherwise the default reader is built when
 *  enabled and the config toggle is on. Returns null on any failure. */
export function resolveLiveCursorPosition({
  config = null,
  cursorPosition = null,
  create = null,
  enabled = true,
} = {}) {
  if (typeof cursorPosition === "function") return cursorPosition;
  if (enabled === false || config?.live?.userTakeover === false) return null;
  try {
    const factory = typeof create === "function" ? create : createCursorReader;
    const reader = factory({});
    return typeof reader === "function" ? reader : null;
  } catch {
    return null;
  }
}

/** Run a controller loop with the double-Esc stop monitor around it. The
 *  monitor starts before loop.run() and stops in finally on every settle path.
 *  A monitor that cannot become ready is logged and ignored; loop.run() still
 *  executes. With enabled false or live.escStop false, this is just loop.run(). */
export function withEscStopMonitor(
  loop,
  {
    config = null,
    enabled = true,
    onStop = null,
    onWarning = null,
    monitorFactory = null,
    log = null,
  } = {},
) {
  const escEnabled = enabled !== false && config?.live?.escStop !== false;
  if (!escEnabled) return loop.run();
  let aborted = false;
  const trigger = () => {
    if (aborted) return;
    aborted = true;
    try {
      loop.abort("user_esc_stop");
    } catch {
      // A loop that already finished has nothing to abort.
    }
    try {
      if (typeof onStop === "function") onStop();
    } catch {
      // Callback errors must not affect the run result.
    }
  };
  let monitor = null;
  try {
    const factory =
      typeof monitorFactory === "function"
        ? monitorFactory
        : (options) => startEscStopMonitor(options);
    monitor = factory({ onTrigger: trigger });
  } catch (err) {
    if (typeof log === "function") {
      try {
        log({ type: "esc_monitor_unavailable", error: err });
      } catch {
        // Logging must not stop the loop.
      }
    }
    return loop.run();
  }
  if (monitor && monitor.ready && typeof monitor.ready.then === "function") {
    monitor.ready.then(
      (info) => {
        const payload =
          info && typeof info === "object" && !Array.isArray(info)
            ? info
            : monitor.readyInfo &&
                typeof monitor.readyInfo === "object" &&
                !Array.isArray(monitor.readyInfo)
              ? monitor.readyInfo
              : null;
        if (!payload || payload.accessibilityTrusted !== false) return;
        const entry = {
          type: "esc_monitor_unavailable",
          reason: "accessibility_not_trusted",
        };
        if (typeof log === "function") {
          try {
            log(entry);
          } catch {
            // Logging must not stop the loop.
          }
        }
        if (typeof onWarning === "function") {
          try {
            onWarning(entry);
          } catch {
            // Warning callbacks must not stop the loop.
          }
        }
      },
      (err) => {
        if (typeof log === "function") {
          try {
            log({ type: "esc_monitor_unavailable", error: err });
          } catch {
            // Logging must not stop the loop.
          }
        }
      },
    );
  }
  let runPromise;
  try {
    runPromise = Promise.resolve().then(() => loop.run());
  } catch (err) {
    runPromise = Promise.reject(err);
  }
  return runPromise.finally(() => {
    try {
      if (monitor && typeof monitor.stop === "function") monitor.stop();
    } catch {
      // Stop is best-effort; the run result stands.
    }
  });
}
