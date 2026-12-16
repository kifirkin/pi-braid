/**
 * virtual-router-scope.ts — the `enabledModels` scope readout.
 *
 * Part of the virtual-router split; re-exported by virtual-router.ts.
 */

// Session scope

/**
 * Why the session's model sits outside the owner's `enabledModels` list, or
 * null when it sits inside it (or no list is configured).
 *
 * pi uses that list for startup selection and for cycling, but it never refuses
 * a model that a boot or a resume put in place: a resumed session can run a
 * model the owner took off the list, and a seat ran one for hours
 * with nothing saying so. This is the readout, not a policy - braid cannot
 * change pi's selection, so it says what it sees. A pattern matches the way pi's
 * own scope does: against `provider/id` and against the bare id, exact or as a
 * glob with `*` and `?`.
 */
export function scopeProblem(
  provider: string,
  modelId: string,
  patterns: readonly string[] | undefined | null,
): string | null {
  if (!patterns || patterns.length === 0) return null; // no list: nothing to be outside of
  const reference = `${provider}/${modelId}`.toLowerCase();
  const bare = modelId.toLowerCase();
  const matches = (pattern: string): boolean => {
    const glob = pattern.trim().toLowerCase();
    if (!glob) return false;
    if (!/[*?]/.test(glob)) return glob === reference || glob === bare;
    const source = glob
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".");
    const rx = new RegExp(`^${source}$`);
    return rx.test(reference) || rx.test(bare);
  };
  if (patterns.some(matches)) return null;
  return `${provider}/${modelId} is not in enabledModels (${patterns.join(", ")})`;
}
