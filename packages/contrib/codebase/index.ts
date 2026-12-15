/**
 * Codebase Extension — consolidated tree + dependency graph analyzer.
 *
 * One tool, three actions:
 *   - "tree"   : directory structure with stats
 *   - "graph"  : dependency analysis (dead-ends, orphans, hubs, cycles)
 *   - "impact" : what breaks if a given file changes
 *
 * The dep parser is a
 * robust multi-pattern regex (not an AST) — see PARSER_NOTE.
 *
 * Large repos are bounded: MAX_FILES caps the walk. Beyond that, analysis
 * still runs on the first N files and the truncation is reported.
 */

import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  AgentToolResult,
  AgentToolUpdateCallback,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../logger.js";
import { readToggleVerdict } from "../module-toggle.js";
import { analyzeRepo } from "./analysis.js";
import {
  formatGraph,
  formatImpact,
  formatTree,
  formatTreeCompact,
} from "./format.js";
import { getImpact, summarizeRepo } from "./graph.js";
import { codebaseSchema } from "./schema.js";
import { resolveFind, resolveMaxDepth } from "./tool-inputs.js";
import { buildTree } from "./walk.js";

const log = createLogger("codebase");

// Extension factory

export default function codebaseExtension(pi: ExtensionAPI): void {
  const toggle = readToggleVerdict(["codebase"]);
  if (toggle.disabled) {
    log.info(
      `[codebase] disabled via settings (braid.contrib.${toggle.key}: false).`,
    );
    return;
  }

  const tool: ToolDefinition = {
    name: "codebase",
    exposure: "deferred",
    label: "Codebase",
    promptSnippet: "Explore codebase structure or analyze module dependencies",
    description:
      "Analyze a codebase's structure or module dependencies. " +
      "Action 'tree': directory layout with stats. " +
      "Action 'graph': import/export analysis (dead-ends, orphans, hubs, cycles). " +
      "Action 'impact': what breaks if a given file changes. " +
      "Uses a fast structural pass — for type-aware analysis, use madge or dependency-cruiser.",
    parameters: codebaseSchema,
    execute: async (
      _toolCallId: string,
      params: Record<string, unknown>,
      _signal: AbortSignal | undefined,
      onUpdate: AgentToolUpdateCallback<Record<string, unknown>> | undefined,
      ctx: ExtensionContext,
    ): Promise<AgentToolResult<unknown>> => {
      let resolvedRoot = (params.path as string) ?? ".";
      if (resolvedRoot.startsWith("~")) {
        resolvedRoot = resolvedRoot.replace(/^~/, os.homedir());
      }
      const rootAbs = path.resolve(ctx.cwd ?? ".", resolvedRoot);
      const action = (params.action as string) ?? "tree";

      try {
        fsSync.accessSync(rootAbs, fsSync.constants.R_OK);
      } catch {
        return {
          content: [
            { type: "text" as const, text: `❌ Path not found: ${rootAbs}` },
          ],
          details: { root: rootAbs },
        };
      }

      if (action === "tree") {
        // A blank depth arrives as 0 (see tool-inputs.ts), which walked no
        // further than the root entry.
        const maxDepth = resolveMaxDepth(params.maxDepth);
        const patterns = (params.exclude as string[] | undefined) ?? [];
        const showStats = (params.showStats as boolean | undefined) ?? true;
        const compact = (params.compact as boolean | undefined) ?? false;
        onUpdate?.({
          content: [{ type: "text" as const, text: `Walking ${rootAbs}...` }],
          details: {},
        });
        const result = await buildTree(rootAbs, maxDepth, patterns, showStats);

        let text: string;
        if (compact) {
          text = formatTreeCompact(rootAbs, result);
        } else {
          text = formatTree(rootAbs, result, showStats);
        }
        return {
          content: [{ type: "text" as const, text }],
          details: {
            root: rootAbs,
            tree: result.tree,
            totalFiles: result.files,
            totalDirs: result.dirs,
            totalSize: result.size,
            totalLines: result.lines,
            typeBreakdown: result.breakdown,
          },
        };
      }

      if (action === "graph" || action === "impact") {
        onUpdate?.({
          content: [
            {
              type: "text" as const,
              text: `Analyzing dependencies in ${rootAbs}...`,
            },
          ],
          details: {},
        });
        const repo = await analyzeRepo(rootAbs);
        const summary = summarizeRepo(repo);

        if (action === "impact") {
          const target = (params.file as string) ?? "";
          if (!target) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: "❌ `file` parameter required for impact action.",
                },
              ],
              details: {},
            };
          }
          const impact = getImpact(repo, target);
          return {
            content: [
              { type: "text" as const, text: formatImpact(target, impact) },
            ],
            details: { target, ...impact, repo: rootAbs },
          };
        }

        // graph
        // A blank filter selects no section (see tool-inputs.ts), which left
        // a header-only graph.
        const find = resolveFind(params.find);
        return {
          content: [
            {
              type: "text" as const,
              text: formatGraph(rootAbs, summary, repo, find),
            },
          ],
          details: {
            root: rootAbs,
            ...summary,
            truncated: repo.truncated,
          },
        };
      }

      return {
        content: [
          { type: "text" as const, text: `❌ Unknown action: ${action}` },
        ],
        details: {},
      };
    },
  };

  pi.registerTool(
    tool as unknown as Parameters<ExtensionAPI["registerTool"]>[0],
  );
  log.info("Codebase extension registered (consolidated tree+graph+impact).");
}
