import { DEFAULTS, ID, LABEL, validateConfig } from './config.js';
import { RemoteWorld } from './world.js';

export { DEFAULTS, ID, LABEL, SCOPES, validateConfig, resolveConfig } from './config.js';
export {
  PROTOCOL_VERSION,
  MAX_PAYLOAD_BYTES,
  HELLO_TIMEOUT_MS,
  TOOL_NAME_RE,
  EVENT_TAGS,
  MAX_BLOBS_PER_MESSAGE,
  MAX_BLOB_BYTES,
  MAX_BLOBS_TOTAL_BYTES,
  MAX_IDEMPOTENCY_KEY_LENGTH,
} from './protocol.js';
export { RemoteWorld, MAX_AUDIT_ENTRIES, MAX_PUSH_IDEMPOTENCY_ENTRIES } from './world.js';

/**
 * Cortico API 6 WorldDefinition for the Remote World gateway.
 *
 * `describe.tools` is intentionally empty: first-class tools are dynamic and
 * appear in `world.tools()` only while a client with the `tools` scope is
 * connected. Cortico may log undeclared tool/event names; that is expected.
 */
export const REMOTE_WORLD = {
  id: ID,
  label: LABEL,
  defaults: () => structuredClone(DEFAULTS),
  preflight: ({ cfg = {} } = {}) => {
    validateConfig(cfg);
  },
  configOptions: () => [],
  describe: {
    tools: [],
    events: [],
  },
  create: (ctx = {}) => new RemoteWorld(ctx),
};

export default REMOTE_WORLD;
