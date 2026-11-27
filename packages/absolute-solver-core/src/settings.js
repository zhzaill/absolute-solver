import {
  DEFAULT_HEARTBEAT_MAX_MISSED,
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_HELLO_TIMEOUT_MS,
  DEFAULT_IDEMPOTENCY_TTL_MS,
  DEFAULT_MAX_FRAME_BYTES,
} from './protocol.js';

/** Transport-independent budgets; listening, secrets and service endpoints belong to consumers. */
export const DEFAULT_SETTINGS = Object.freeze({
  token: '',
  maxFrameBytes: DEFAULT_MAX_FRAME_BYTES,
  helloTimeoutMs: DEFAULT_HELLO_TIMEOUT_MS,
  heartbeatMs: DEFAULT_HEARTBEAT_MS,
  heartbeatMaxMissed: DEFAULT_HEARTBEAT_MAX_MISSED,
  idempotencyTtlMs: DEFAULT_IDEMPOTENCY_TTL_MS,
  maxClients: 8,
  confirmTimeoutMs: 60_000,
  noticeAckTimeoutMs: 5_000,
  playbackAckTimeoutMs: 15_000,
  actionResultTimeoutMs: 10_000,
  audioMaxSeconds: 120,
  audioIdleTimeoutMs: 5_000,
});
