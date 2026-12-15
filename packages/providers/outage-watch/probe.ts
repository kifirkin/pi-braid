/**
 * Bounded recovery probe for an open route: one GET, short timeout, any
 * answer below 500 counts as reachable.
 */

/** Default bounded probe: one GET, short timeout, any answer below 500 is up. */
export async function httpReachable(
  url: string,
  timeoutMs: number,
): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Release the socket body without reading it; the status is the signal.
    void res.body?.cancel().catch(() => {});
    return res.status < 500;
  } catch {
    return false;
  }
}
