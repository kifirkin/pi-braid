/**
 * Compact the codemode section in only mode (braid.prompt.codemodeCompact).
 *
 * Why: with `codemode.mode: "only"` pi hides every direct-exposure tool from
 * the model and lists it again inside the codemode section as a full
 * script-call declaration, so the declarations leave the tools channel and
 * return in the prompt. On this install's catalog the section costs 25,578
 * characters for 18 tools against 30,062 characters of direct declarations -
 * only mode saves almost nothing, and the compact form is 1,948 characters.
 * The catalog and its selection stay pi's:
 * this reads pi's rendered section and only shortens each tool block to its
 * heading and a one-line purpose. `api()` / `describeTool()` answer the whole
 * signature on demand inside a script, so nothing is lost that a lookup cannot
 * return.
 *
 * Where it runs: `context_with_system`, not `before_agent_start`. pi's own
 * codemode extension writes `sections.codemode` from its own before_agent_start
 * handler, and which of the two handlers runs first follows extension load
 * order - not a contract (measured: in the probe's order braid's handler ran
 * first, saw the section absent, and an early rewrite there changed nothing in
 * the request). `context_with_system` owns the request prompt after the whole
 * hook chain and is the documented seam for editing system messages for one
 * request.
 */

import type { ContextWithSystemEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SystemMessage } from "@earendil-works/pi-ai";
import { getCodemodeCompactEnabled } from "../../../lib/config/braid-settings.js";
import { CODEMODE_TOOL } from "../codemode/script-contract.js";
import { firstSentence } from "./tool-guidelines.js";

/** What the rewrite needs to know about one registered tool. */
export interface CodemodeSectionTool {
  readonly name: string;
  readonly description?: string;
}

/** pi's per-tool heading: `### \`id\``, or `### \`id\` (\`original\`)` when they differ. */
const HEADING = /^### `([^`]+)`(?: \(`([^`]+)`\))?$/;

/** The line renderToolSample() puts before every declaration fence. */
const DECLARATION = "codemode tool declaration:";

/** One line replaces every signature; the lookup is the documented path. */
const DISCOVERY_LINE =
  'Full signature of any tool on demand: `await api("<name>")` or `await describeTool("<name>")` inside a script.';

/**
 * Shorten every recognized tool block of pi's codemode section to its heading
 * plus the tool's one-line purpose. Everything else - namespace lines, the
 * "Tools scripts can call:" line for budget-hidden tools, blank lines - is
 * kept verbatim. A heading whose tool is not in `tools` keeps its whole block,
 * so an unfamiliar name is never silently reduced to a stub. Returns the
 * input unchanged when no block was recognized.
 */
export function compactCodemodeSection(
  section: string,
  tools: readonly CodemodeSectionTool[],
): string {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const lines = section.split("\n");
  const out: string[] = [];
  let compacted = 0;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const heading = HEADING.exec(line);
    if (!heading) {
      out.push(line);
      index++;
      continue;
    }
    const tool = byName.get(heading[2] ?? heading[1]);
    out.push(line);
    index++;
    if (!tool) continue;
    compacted++;
    const purpose = firstSentence(tool.description ?? "");
    if (purpose) out.push(purpose);
    // Drop the block body up to and including its declaration fence. The
    // body is description + guidelines + "codemode tool declaration:" +
    // a fenced ts block; the next heading or the fence's close ends it.
    let fenced = false;
    while (index < lines.length) {
      const next = lines[index];
      if (HEADING.test(next)) break;
      if (next.startsWith(DECLARATION)) {
        fenced = true;
      } else if (fenced && next.trim() === "```") {
        index++;
        break;
      }
      index++;
    }
  }
  if (compacted === 0) return section;
  return withDiscoveryLine(out.join("\n"));
}

/** Put the lookup line right inside the opening tag, or at the top untagged. */
function withDiscoveryLine(text: string): string {
  const open = "<codemode>";
  const at = text.indexOf(open);
  if (at < 0) return `${DISCOVERY_LINE}\n\n${text.replace(/^\n+/, "")}`;
  const head = text.slice(0, at + open.length);
  const tail = text.slice(at + open.length).replace(/^\n+/, "");
  return `${head}\n\n${DISCOVERY_LINE}\n\n${tail}`;
}

/** Inputs the rewrite reads, kept explicit so the decision is testable. */
export interface CodemodeCompactInput {
  readonly enabled: boolean;
  readonly mode: string | undefined;
  readonly tools: readonly CodemodeSectionTool[];
}

function isSystemMessage(
  message: ContextWithSystemEvent["messages"][number],
): message is SystemMessage {
  return message.role === "system";
}

/**
 * Rewrite the codemode section of the request's leading prompt when the
 * setting is on and pi is in only mode. Returns undefined (no change) for
 * every other state, when no system message carries the section, or when a
 * later system message removed it.
 */
export function compactCodemodeRequest(
  event: ContextWithSystemEvent,
  input: CodemodeCompactInput,
): { messages: ContextWithSystemEvent["messages"] } | undefined {
  if (!input.enabled || input.mode !== "only") return undefined;
  for (let index = event.messages.length - 1; index >= 0; index--) {
    const message = event.messages[index];
    if (!isSystemMessage(message) || !message.sections) continue;
    if (!(CODEMODE_TOOL in message.sections)) continue;
    const current = message.sections[CODEMODE_TOOL];
    // The latest writer wins: a null here means the section was removed.
    if (current === null || current === undefined) return undefined;
    const compact = compactCodemodeSection(current, input.tools);
    if (compact === current) return undefined;
    const messages = [...event.messages];
    messages[index] = {
      ...message,
      sections: { ...message.sections, [CODEMODE_TOOL]: compact },
    };
    return { messages };
  }
  return undefined;
}

/** Register the rewrite for the request seam. */
export function registerCodemodeCompact(pi: ExtensionAPI): void {
  pi.on("context_with_system", (event) =>
    compactCodemodeRequest(event, {
      enabled: getCodemodeCompactEnabled(),
      mode: pi.getSettings().codemode?.mode,
      tools: pi.getAllTools(),
    }),
  );
}
