// Pure barge-in turn state machine shared by the local voice child and unit
// tests. Decides onset TTS cut, frame feeding during playback, and the
// commit-time speaker policy for a turn that interrupted playback. Holds no
// module-level mutable state.

export function defaultIsOwnerSpeaker(sp) {
  if (!sp) return false;
  if (sp.personId === "owner") return true;
  return (
    sp.bestPerson === "owner" &&
    sp.quality?.reason === "owner_continuity"
  );
}

/** True only when a specific different enrolled person is identified. */
export function hasIdentifiedNonOwner(sp) {
  if (!sp || typeof sp.personId !== "string") return false;
  const id = sp.personId.trim();
  return id !== "" && id !== "owner" && id !== "unknown";
}

export function createBargeTracker({
  bargeIn = false,
  bargeInOwnerOnly = true,
  isOwnerSpeaker = defaultIsOwnerSpeaker,
  nonOwnerCheck = hasIdentifiedNonOwner,
  flushTts = () => {},
  notifyParent = () => {},
  log = () => {},
  now = () => Date.now(),
} = {}) {
  let activeBargeTurn = false;

  function onTurnStart({ playbackActive = false } = {}) {
    activeBargeTurn = false;
    if (bargeIn && playbackActive) {
      try {
        flushTts();
      } catch (err) {
        log("barge_in_flush_error", {
          error: String(err?.message ?? err).slice(0, 200),
        });
      }
      activeBargeTurn = true;
      try {
        notifyParent({ type: "barge_in", at: now() });
      } catch (err) {
        log("barge_in_notify_error", {
          error: String(err?.message ?? err).slice(0, 200),
        });
      }
      log("barge_in_cut", { reason: "turn_start" });
    }
    return {
      action: "turn_start",
      barge: activeBargeTurn,
    };
  }

  function shouldFeedChunkDuringPlayback({
    playbackActive = false,
    speakerHandleReady = false,
  } = {}) {
    if (activeBargeTurn || !playbackActive) return "feed";
    if (bargeIn) return "feed";
    void speakerHandleReady;
    return "drop";
  }

  function onTurnCommit({ speakerResolution = null } = {}) {
    const wasBargeTurn = activeBargeTurn;
    activeBargeTurn = false;
    if (
      wasBargeTurn &&
      bargeInOwnerOnly &&
      !isOwnerSpeaker(speakerResolution) &&
      nonOwnerCheck(speakerResolution)
    ) {
      log("barge_non_owner_ignored", {
        person_id: speakerResolution?.personId ?? null,
      });
      return {
        action: "ignore_non_owner",
        reason: "barge_non_owner",
        wasBargeTurn,
      };
    }
    return { action: "proceed", wasBargeTurn };
  }

  function onTurnDrop() {
    activeBargeTurn = false;
  }

  return {
    onTurnStart,
    shouldFeedChunkDuringPlayback,
    onTurnCommit,
    onTurnDrop,
    onTurnEnd: onTurnDrop,
    state: () => ({ activeBargeTurn }),
  };
}
