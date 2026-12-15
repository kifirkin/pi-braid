// Context-Manager Formatting Helpers
// Shared formatting used by context_inspect and heartbeat analytics.

export function formatPruneCandidates(candidates: any[], count?: number): string {
  const lines: string[] = [];
  for (let i = 0; i < (count ?? candidates.length); i++) {
    const c = candidates[i];
    if (!c) break;
    const role = c.role || "?";
    const preview = (c.preview || "").slice(0, 60);
    const reason = c.reason || "unknown";
    const age = c.age !== undefined ? `${c.age} turns` : "?";
    const score = c.score !== undefined ? `${(c.score * 100).toFixed(0)}%` : "?";
    lines.push(`${i + 1}. [${role}] ${preview} (age: ${age}, score: ${score})`);
    lines.push(`   Reason: ${reason}`);
  }
  return lines.join("\n");
}
