/**
 * Browser tool TUI renderers - one factory for every browser tool's call and
 * result rendering.
 */

import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

/**
 * braid's tool renderers read an extra `isError` flag to color error results
 * (pi-core signals tool errors through thrown exceptions, so the flag is
 * render-only and absent from the SDK's AgentToolResult type). Declaring it
 * here keeps the flag typed instead of silencing the whole file.
 */
export type BrowserToolResult = AgentToolResult<any> & { isError?: boolean };

// TUI renderer factory

/**
 * Generalized TUI renderers for browser tools. Replaces 26 hand-rolled
 * renderCall/renderResult functions with a single factory. The default
 * rules cover the common case (first line of content, ✓/✗, color from
 * details) and tool-specific counts (cookies, tabs) are handled by
 * inspecting result.details.
 */
export function makeBrowserRenderer(
  toolName: string,
  options: { successDetailKey?: string; successUnit?: string } = {},
) {
  return {
    renderCall(args: unknown, theme: any) {
      const a = (args ?? {}) as Record<string, unknown>;
      let preview = "";
      if (typeof a.url === "string") preview = " " + a.url;
      else if (typeof a.code === "string") {
        preview =
          " " + (a.code.length > 60 ? a.code.slice(0, 60) + "…" : a.code);
      } else if (typeof a.tab_id === "string") preview = " " + a.tab_id;
      else if (typeof a.filePath === "string") preview = " " + a.filePath;
      else if (a.interactive === true) preview = " --interactive";
      return new Text(
        theme.fg("toolTitle", theme.bold(toolName)) +
          theme.fg("accent", preview),
        0,
        0,
      );
    },
    renderResult(result: any, _opts: any, theme: any) {
      const details = (result?.details ?? {}) as Record<string, unknown>;
      // Tool-specific: a number from details we want to display prominently
      if (
        options.successDetailKey &&
        typeof details[options.successDetailKey] === "number" &&
        (details[options.successDetailKey] as number) >= 0
      ) {
        const n = details[options.successDetailKey] as number;
        const unit = options.successUnit ?? "";
        return new Text(
          theme.fg("success", "✓ ") + theme.fg("muted", `${n} ${unit}`.trim()),
          0,
          0,
        );
      }
      // Default: first line of content, colored by error/timedOut flag
      const text =
        (result?.content?.[0] as { text?: string } | undefined)?.text ?? "";
      const firstLine = text.split("\n")[0] ?? "";
      const preview =
        firstLine.length > 80 ? firstLine.slice(0, 80) + "…" : firstLine;
      const isError = (result as { isError?: boolean }).isError === true;
      const timedOut =
        (result as { details?: { timedOut?: boolean } }).details?.timedOut ===
        true;
      if (timedOut) {
        return new Text(
          theme.fg("warning", "⏱ ") + theme.fg("muted", preview),
          0,
          0,
        );
      }
      if (isError) {
        return new Text(
          theme.fg("error", "✗ ") + theme.fg("muted", preview),
          0,
          0,
        );
      }
      return new Text(
        theme.fg("success", "✓ ") + theme.fg("muted", preview),
        0,
        0,
      );
    },
  };
}
