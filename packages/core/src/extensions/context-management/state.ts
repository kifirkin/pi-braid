/**
 * Context Management state - the profile and the role this session is on.
 *
 * Both values are module-level `let`s, so they live in this one module and
 * every reader and writer goes through the accessors below; the entry
 * re-exports the live bindings `_currentProfile` and `_currentRole` for
 * tests.
 */

/**
 * The profile this session asked for, or null while it has asked for none.
 *
 * null is the born state, not a profile: the active set is left as pi-core,
 * the operator's `/tools` list and the other extensions built it. Only
 * `set_tool_profile` moves this off null.
 */
export let _currentProfile: string | null = null;

/**
 * The role default this session is on, or null once an explicit profile was
 * asked for. A role default and a named profile are alternatives: the named
 * one is an exact set, so re-asserting a role on top of it would widen it.
 */
export let _currentRole: string | null = null;

export function setCurrentProfile(profile: string | null): void {
  _currentProfile = profile;
}

export function setCurrentRole(role: string | null): void {
  _currentRole = role;
}

export function currentProfile(): string | null {
  return _currentProfile;
}

export function currentRole(): string | null {
  return _currentRole;
}
