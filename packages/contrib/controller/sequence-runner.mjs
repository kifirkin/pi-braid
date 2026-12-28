// Bounded timed keyboard macro runner.
//
// Executes only pre-validated keyboard/type/wait sub-steps through injected
// executeSubStep, with native-speed abort checks between sub-steps and <=50ms
// slices during waits. Never bypasses loop/executor safety because sub-steps
// call back into the existing executor/sender path.

function normalizeAbortSignal(value) {
  if (value === true) return { abort: true, reason: "aborted" };
  if (value && typeof value === "object" && value.abort) {
    return { abort: true, reason: String(value.reason ?? "aborted") };
  }
  return { abort: false, reason: null };
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runSequence(
  sequence,
  {
    executeSubStep,
    shouldAbort,
    sleepImpl = defaultSleep,
    maxAbortSliceMs = 50,
    stopOnError = true,
  } = {},
) {
  const steps = Array.isArray(sequence) ? sequence : (sequence?.steps ?? []);
  if (!Array.isArray(steps) || steps.length === 0) {
    return {
      completed: 0,
      currentIndex: 0,
      total: 0,
      aborted: false,
      failed: true,
      reason: "empty_sequence",
      subResults: [],
    };
  }
  if (typeof executeSubStep !== "function") {
    throw new TypeError("runSequence: executeSubStep function is required");
  }
  const abortCheck =
    typeof shouldAbort === "function" ? shouldAbort : () => false;
  const sliceMs = Math.max(
    5,
    Math.min(200, Math.round(Number(maxAbortSliceMs) || 50)),
  );
  const subResults = [];
  const total = steps.length;

  for (let i = 0; i < total; i += 1) {
    const pre = normalizeAbortSignal(await abortCheck());
    if (pre.abort) {
      return {
        completed: i,
        currentIndex: i,
        total,
        aborted: true,
        failed: false,
        reason: pre.reason,
        subResults,
      };
    }

    const step = steps[i];
    if (step?.kind === "wait") {
      let remaining = Math.max(0, Math.round(Number(step.ms) || 0));
      let waited = 0;
      while (remaining > 0) {
        const slice = Math.min(sliceMs, remaining);
        await sleepImpl(slice);
        waited += slice;
        remaining -= slice;
        const post = normalizeAbortSignal(await abortCheck());
        if (post.abort) {
          subResults.push({
            index: i,
            kind: "wait",
            ok: false,
            partialMs: waited,
          });
          return {
            completed: i,
            currentIndex: i,
            total,
            aborted: true,
            failed: false,
            reason: post.reason,
            partialSubStepMs: waited,
            subResults,
          };
        }
      }
      subResults.push({ index: i, kind: "wait", ok: true, ms: step.ms });
      continue;
    }

    let result;
    try {
      result = await executeSubStep(step, i);
    } catch (err) {
      result = {
        ok: false,
        reason: `sub_step_exception:${err?.name ?? "Error"}`,
      };
    }
    const ok = result != null && result.ok !== false;
    subResults.push({
      index: i,
      kind: step?.kind ?? "unknown",
      ok,
      ...(ok
        ? {}
        : {
            reason: String(
              result?.reason ?? result?.error ?? "sub_step_failed",
            ).slice(0, 120),
          }),
    });
    if (!ok && stopOnError) {
      return {
        completed: i,
        currentIndex: i,
        total,
        aborted: false,
        failed: true,
        reason: String(
          result?.reason ?? result?.error ?? "sub_step_failed",
        ).slice(0, 120),
        subResults,
      };
    }
  }

  return {
    completed: total,
    currentIndex: total,
    total,
    aborted: false,
    failed: false,
    reason: null,
    subResults,
  };
}
