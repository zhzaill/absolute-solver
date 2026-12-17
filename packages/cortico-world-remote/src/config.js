/**
 * Configuration for the Remote World gateway (section `worlds.remote`).
 * Validation never echoes tokens; only client indexes and field names appear in errors.
 */

export const ID = 'remote';
export const LABEL = 'Remote World';

/** Scopes a remote client can be granted in `worlds.remote.clients[].scopes`. */
export const SCOPES = Object.freeze(['tools', 'event.push', 'event.read']);

export const DEFAULTS = {
  enabled: false,
  bind: '127.0.0.1',
  port: 17901,
  clients: [],
  toolPrefix: 'rw_',
  eventPrefix: 'remote.',
  callTimeoutMs: 5000,
  subscribePollMs: 200,
  heartbeatMs: 15000,
};

const NAME_RE = /^[a-zA-Z0-9_]+$/;
const PREFIX_RE = /^[a-zA-Z0-9_]*$/;

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Merge `raw` with DEFAULTS and validate every field. Returns a fresh resolved
 * config object; throws an Error with a human-readable message on invalid input.
 *
 * - port may be 0 (ephemeral) for tests.
 * - clientId and token must be unique across clients; tokens must be non-empty.
 * - scopes must be a subset of SCOPES (duplicates rejected).
 */
export function validateConfig(raw) {
  const config = raw === undefined || raw === null ? {} : raw;  if (!isPlainObject(config)) throw new Error('Remote World config must be an object');

  if (config.enabled !== undefined && typeof config.enabled !== 'boolean') {
    throw new Error('worlds.remote.enabled must be a boolean');
  }

  const bind = config.bind === undefined ? DEFAULTS.bind : config.bind;
  if (typeof bind !== 'string' || bind.trim().length === 0) {
    throw new Error('worlds.remote.bind must be a non-empty string');
  }

  const port = config.port === undefined ? DEFAULTS.port : config.port;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('worlds.remote.port must be an integer between 0 and 65535');
  }

  const toolPrefix = config.toolPrefix === undefined ? DEFAULTS.toolPrefix : config.toolPrefix;
  if (typeof toolPrefix !== 'string' || toolPrefix.length > 32 || !PREFIX_RE.test(toolPrefix)) {
    throw new Error('worlds.remote.toolPrefix must match ^[a-zA-Z0-9_]*$ and be at most 32 characters');
  }

  const eventPrefix = config.eventPrefix === undefined ? DEFAULTS.eventPrefix : config.eventPrefix;
  if (typeof eventPrefix !== 'string' || eventPrefix.length === 0 || eventPrefix.length > 64) {
    throw new Error('worlds.remote.eventPrefix must be a non-empty string of at most 64 characters');
  }

  const callTimeoutMs = config.callTimeoutMs === undefined ? DEFAULTS.callTimeoutMs : config.callTimeoutMs;
  if (!Number.isInteger(callTimeoutMs) || callTimeoutMs < 1 || callTimeoutMs > 600000) {
    throw new Error('worlds.remote.callTimeoutMs must be an integer between 1 and 600000');
  }

  const subscribePollMs = config.subscribePollMs === undefined ? DEFAULTS.subscribePollMs : config.subscribePollMs;
  if (!Number.isInteger(subscribePollMs) || subscribePollMs < 10 || subscribePollMs > 60000) {
    throw new Error('worlds.remote.subscribePollMs must be an integer between 10 and 60000');
  }

  const heartbeatMs = config.heartbeatMs === undefined ? DEFAULTS.heartbeatMs : config.heartbeatMs;
  if (!Number.isInteger(heartbeatMs) || (heartbeatMs !== 0 && (heartbeatMs < 50 || heartbeatMs > 600000))) {
    throw new Error('worlds.remote.heartbeatMs must be 0 (disabled) or an integer between 50 and 600000');
  }

  const clients = config.clients === undefined ? [] : config.clients;
  if (!Array.isArray(clients)) throw new Error('worlds.remote.clients must be an array');

  const seenIds = new Set();
  const seenTokens = new Set();
  const resolvedClients = [];
  for (const [index, client] of clients.entries()) {
    if (!isPlainObject(client)) throw new Error(`worlds.remote.clients[${index}] must be an object`);
    const { clientId, token } = client;
    const scopes = client.scopes === undefined ? [] : client.scopes;

    if (typeof clientId !== 'string' || clientId.length > 64 || !NAME_RE.test(clientId)) {
      throw new Error(`worlds.remote.clients[${index}].clientId must match ^[a-zA-Z0-9_]+$ and be at most 64 characters`);
    }
    if (seenIds.has(clientId)) throw new Error(`worlds.remote.clients[${index}].clientId "${clientId}" is duplicated`);
    seenIds.add(clientId);

    if (typeof token !== 'string' || token.length === 0 || token.length > 512) {
      throw new Error(`worlds.remote.clients[${index}].token must be a non-empty string of at most 512 characters`);
    }
    if (seenTokens.has(token)) throw new Error(`worlds.remote.clients[${index}].token is duplicated with another client`);
    seenTokens.add(token);

    if (!Array.isArray(scopes)) throw new Error(`worlds.remote.clients[${index}].scopes must be an array`);
    const seenScopes = new Set();
    for (const scope of scopes) {
      if (typeof scope !== 'string' || !SCOPES.includes(scope)) {
        throw new Error(`worlds.remote.clients[${index}].scopes contains unknown scope (allowed: ${SCOPES.join(', ')})`);
      }
      if (seenScopes.has(scope)) throw new Error(`worlds.remote.clients[${index}].scopes contains duplicate scope "${scope}"`);
      seenScopes.add(scope);
    }

    resolvedClients.push({ clientId, token, scopes: [...scopes] });
  }

  return {
    ...config,
    enabled: config.enabled === true,
    bind,
    port,
    clients: resolvedClients,
    toolPrefix,
    eventPrefix,
    callTimeoutMs,
    subscribePollMs,
    heartbeatMs,
  };
}

/** Alias used by the World: returns the validated, defaults-merged config. */
export function resolveConfig(raw) {
  return validateConfig(raw);
}
