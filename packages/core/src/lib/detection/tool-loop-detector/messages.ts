/**
 * Whisper text for the repeat and alternation loop shapes.
 */

import type { ToolCallRecord } from "./types.js";

const SUGGESTED_ACTIONS =
  `\n\n**Suggested actions:**\n` +
  `1. Use \`think()\` tool to re-evaluate your approach\n` +
  `2. Check if the problem has changed - you may be solving the wrong issue\n` +
  `3. Consider breaking the task into smaller steps\n` +
  `4. Use the \`memory()\` tool to find past solutions to similar problems`;

export function repeatMessage(call: ToolCallRecord, count: number, acrossTurns: boolean): string {
  const observed = acrossTurns
    ? `the same \`${call.tool}\` call, with identical arguments, ran in ${count} consecutive turns.`
    : `the same \`${call.tool}\` call, with identical arguments, repeated ${count} times in a row.`;
  return `Tool loop detected: ${observed}${SUGGESTED_ACTIONS}`;
}

export function alternationMessage(a: ToolCallRecord, b: ToolCallRecord, count: number): string {
  const pair =
    a.tool === b.tool
      ? `\`${a.tool}\` with two different arguments`
      : `\`${a.tool}\`, \`${b.tool}\``;
  return (
    `Tool loop detected: two calls alternated ${count} times in a row ` +
    `(${pair}), each call identical to its counterpart.` +
    SUGGESTED_ACTIONS
  );
}
