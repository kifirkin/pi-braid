/**
 * The bare environment variable a foreign provider reads its key from, filled
 * from the route's numbered key ring when only `<PREFIX>_P0`... is set.
 *
 * A route whose provider this package does not build (another extension owns
 * it, e.g. pi-commandcode-provider) cannot have its auth re-pointed at the
 * ring: that provider resolves its own key, usually from the bare variable
 * `route.keys` names or an auth file. The owner exports ring keys with the
 * numbered suffix (`<PREFIX>_P0`..`<PREFIX>_P9`); copying the first present
 * one into the bare variable lets the provider's own lookup find a key. A
 * bare value already set is never overwritten - it is the owner's explicit
 * single key and wins, as it does in the ring.
 */
export const MAX_NUMBERED_KEYS = 10;

export function bridgeForeignRouteKey(
  prefix: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!prefix) return false;
  if (env[prefix]?.trim()) return false;
  for (let index = 0; index < MAX_NUMBERED_KEYS; index++) {
    const value = env[`${prefix}_P${index}`]?.trim();
    if (value) {
      env[prefix] = value;
      return true;
    }
  }
  return false;
}
