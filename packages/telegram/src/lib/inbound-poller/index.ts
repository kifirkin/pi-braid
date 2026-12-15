/**
 * Inbound poller folder facade: re-exports the public surface of the split
 * poller modules from one path.
 */

export {
  REPLY_EXCERPT_MAX_CHARS,
  ORIGIN_NAME_MAX_CHARS,
  DEFAULT_POLL_TIMEOUT_SECONDS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_TUNNEL_FAILURE_THRESHOLD,
  ERROR_THROTTLE_MS,
} from "./types.js";

export type {
  IncomingReplyContext,
  IncomingForwardOrigin,
  IncomingTimeSource,
  ForwardOriginRead,
  IncomingProvenance,
  IncomingOwnerMessage,
  WatchdogTunnelStatusEvent,
  IncomingMediaContext,
  InboundPollerOptions,
  PollerState,
  PollOnceResult,
  MessageVerdict,
  PauseStateReader,
} from "./types.js";

export type {
  PollLogLevel,
  PollLog,
  ThrottledLogger,
} from "./throttled-logger.js";
export { createThrottledLogger } from "./throttled-logger.js";

export { classifyUpdate, isAllowed } from "./acceptance.js";

export { extractReplyContext } from "./reply-context.js";

export { forwardOriginLink } from "./provenance-fields.js";

export { extractForwardOrigin, originTimeSource } from "./forward-origin.js";

export { readMessageProvenance } from "./message-provenance.js";

export { extractIncomingMessage } from "./extract-incoming-message.js";

export { defaultStateFile, loadState, saveState } from "./state.js";

export {
  formatTunnelDownMessage,
  formatTunnelRecoveryMessage,
} from "./tunnel-liveness.js";

export type { InboundPoller } from "./poller.js";
export { createInboundPoller, PAUSED_INBOUND_ACK_TEXT } from "./poller.js";
