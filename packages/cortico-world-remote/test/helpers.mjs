import { WebSocket } from 'ws';

export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(predicate, { timeout = 3000, interval = 10, message = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${message}`);
    await delay(interval);
  }
}

/**
 * Minimal in-memory Cortico host for tests: pushEvent appends an external
 * event with an increasing cursor (starting at 1) and exposes
 * latestCursor()/range({ fromCursor, toCursor, limit }) with the real store's
 * inclusive fromCursor and newest-N limit semantics.
 */
export function createFakeHost() {
  const events = [];
  let next = 1;
  const store = {
    latestCursor: () => next - 1,
    get: (cursor) => events.find((event) => event.cursor === cursor),
    range: ({ fromCursor, toCursor, limit } = {}) => {
      const from = Number.isInteger(fromCursor) ? fromCursor : 1;
      const to = Number.isInteger(toCursor) ? toCursor : next - 1;
      let matched = events.filter((event) => event.cursor >= from && event.cursor <= to);
      if (Number.isInteger(limit) && limit >= 0 && matched.length > limit) matched = matched.slice(matched.length - limit);
      return matched;
    },
  };
  return {
    events,
    store,
    async pushEvent(event) {
      const envelope = {
        cursor: next++,
        ts: typeof event.ts === 'string' ? event.ts : new Date().toISOString(),
        type: event.type,
        source: event.source,
        origin: event.origin ?? 'external',
        text: event.text,
        ...(event.meta !== undefined ? { meta: event.meta } : {}),
        ...(Array.isArray(event.tags) && event.tags.length ? { tags: [...event.tags] } : {}),
        ...(Array.isArray(event.blobs) && event.blobs.length ? { blobs: event.blobs } : {}),
      };
      events.push(envelope);
      return envelope;
    },
    log: { trace() {}, debug() {}, info() {}, warn() {}, error() {} },
  };
}

/** Raw protocol client used by gateway tests. */
export function connectRaw(url, { hello } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const state = { socket, messages: [], closed: null, errors: [] };
    socket.on('message', (data) => {
      const text = data.toString();
      try {
        state.messages.push(JSON.parse(text));
      } catch {
        state.messages.push({ raw: text });
      }
    });
    socket.on('close', (code, reason) => {
      state.closed = { code, reason: reason.toString() };
    });
    socket.on('error', (error) => {
      state.errors.push(error);
    });
    const client = {
      get messages() { return state.messages; },
      get closed() { return state.closed; },
      get errors() { return state.errors; },
      get socket() { return socket; },
      send: (message) => socket.send(JSON.stringify(message)),
      sendRaw: (text) => socket.send(text),
      waitForMessage: (predicate, timeout = 3000) => waitFor(
        () => state.messages.find(predicate),
        { timeout, message: 'matching message' },
      ),
      waitClosed: (timeout = 3000) => waitFor(() => state.closed, { timeout, message: 'socket close' }),
    };
    socket.once('open', () => {
      if (hello !== undefined) client.send(hello);
      resolve(client);
    });
    socket.once('error', reject);
  });
}
