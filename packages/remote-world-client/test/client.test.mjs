import test from 'node:test';
import assert from 'node:assert/strict';
import { RemoteWorldClient, RemoteWorldError } from '../dist/index.js';
import REMOTE_WORLD from '../../cortico-world-remote/src/index.js';
import { createFakeHost, delay, waitFor } from '../../cortico-world-remote/test/helpers.mjs';

const CLIENTS = [
  { clientId: 'alpha', token: 'alpha-token', scopes: ['tools', 'event.push', 'event.read'] },
  { clientId: 'beta', token: 'beta-token', scopes: ['event.read'] },
  { clientId: 'gamma', token: 'gamma-token', scopes: ['event.push'] },
];

async function startGateway(overrides = {}) {
  const world = REMOTE_WORLD.create({
    cfg: {
      bind: '127.0.0.1',
      port: 0,
      clients: CLIENTS,
      callTimeoutMs: 4000,
      subscribePollMs: 20,
      ...overrides,
    },
  });
  const host = createFakeHost();
  await world.start(host);
  return { world, host, url: world.url };
}

test('client registers a tool, the gateway exposes it first-class, and calls round-trip', async () => {
  const { world, host, url } = await startGateway();
  const client = new RemoteWorldClient({ url, clientId: 'alpha', token: 'alpha-token', label: 'alpha-app' });
  let invocations = 0;
  assert.throws(() => client.tool('bad-name', 'bad', { type: 'object' }, () => 'x'), /tool name/);
  assert.throws(() => client.tool('bad name', 'bad', { type: 'object' }, () => 'x'), /tool name/);
  client.tool(
    'add',
    'Add two numbers',
    { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] },
    async ({ a, b }) => {
      invocations += 1;
      return String(Number(a) + Number(b));
    },
  );
  try {
    await client.connect();
    assert.equal(client.connected, true);
    assert.equal(client.negotiatedProtocol, 1);
    assert.deepEqual(client.scopes, ['tools', 'event.push', 'event.read']);

    await waitFor(() => world.tools().some((tool) => tool.name === 'rw_alpha_add'));
    const tool = world.tools().find((entry) => entry.name === 'rw_alpha_add');
    assert.deepEqual(tool.tags, ['act']);
    assert.equal(tool.description, 'Add two numbers');

    const result = await tool.handler({ a: 2, b: 3 });
    assert.equal(result.failed, undefined);
    assert.equal(result.text, '5');
    assert.equal(invocations, 1);

    const result2 = await tool.handler({ a: 10, b: 4 });
    assert.equal(result2.text, '14');
    assert.equal(invocations, 2);
    assert.equal(host.events.length, 0);
  } finally {
    await client.close();
    await world.stop();
  }
});

test('a pending tool call survives client reconnect and the handler runs exactly once', async () => {
  const { world, url } = await startGateway();
  const client = new RemoteWorldClient({ url, clientId: 'alpha', token: 'alpha-token', reconnectBaseMs: 25, reconnectMaxMs: 100 });
  let invocations = 0;
  client.tool('slow', 'Slow tool', { type: 'object', properties: {} }, async () => {
    invocations += 1;
    await delay(120);
    return 'slow-result';
  });
  try {
    await client.connect();
    await waitFor(() => world.tools().some((tool) => tool.name === 'rw_alpha_slow'));
    const tool = world.tools().find((entry) => entry.name === 'rw_alpha_slow');
    const callPromise = tool.handler({});
    await waitFor(() => invocations === 1);
    client.dropConnection();
    await waitFor(() => client.connected === false);
    const result = await callPromise;
    assert.equal(result.failed, undefined);
    assert.equal(result.text, 'slow-result');
    assert.equal(invocations, 1);
    await waitFor(() => client.connected === true);
    assert.equal(world.tools().length, 1);
    // A later call still works on the reconnected socket.
    const again = await tool.handler({});
    assert.equal(again.text, 'slow-result');
    assert.equal(invocations, 2);
  } finally {
    await client.close();
    await world.stop();
  }
});

test('pushEvent stores an event through the gateway with the right type/source and returns its cursor', async () => {
  const { world, host, url } = await startGateway();
  const client = new RemoteWorldClient({ url, clientId: 'alpha', token: 'alpha-token' });
  try {
    await client.connect();
    const receipt = await client.pushEvent({ type: 'remote.ping', text: 'hi', meta: { from: 'sdk' }, tags: ['snapshot'] });
    assert.ok(Number.isInteger(receipt.cursor) && receipt.cursor >= 1);
    assert.equal(host.events.length, 1);
    const stored = host.events.find((event) => event.cursor === receipt.cursor);
    assert.equal(stored.type, 'remote.ping');
    assert.equal(stored.source, 'remote');
    assert.equal(stored.text, 'hi');
    assert.deepEqual(stored.meta, { from: 'sdk' });
    assert.deepEqual(stored.tags, ['snapshot']);
    assert.equal(stored.origin, 'external');
    await delay(20);
    assert.equal(host.events.length, 1);
  } finally {
    await client.close();
    await world.stop();
  }
});

test('subscriptions resume from the last acknowledged cursor across a reconnect without gaps', async () => {
  const { world, host, url } = await startGateway();
  for (const text of ['e1', 'e2', 'e3']) {
    await host.pushEvent({ type: 'remote.tick', source: 'remote', text });
  }
  const client = new RemoteWorldClient({ url, clientId: 'alpha', token: 'alpha-token', reconnectBaseMs: 25, reconnectMaxMs: 100 });
  const received = [];
  let sub;
  try {
    await client.connect();
    sub = await client.subscribe({ cursor: 0, filter: { typePrefix: 'remote.' } }, (event) => {
      assert.equal(event.source, 'remote');
      received.push({ cursor: event.cursor, text: event.text });
    });
    await waitFor(() => received.length === 3);
    assert.deepEqual(received.map((event) => event.cursor), [1, 2, 3]);
    assert.equal(received[0].text, 'e1');
    await waitFor(() => sub.lastAckedCursor === 3);

    client.dropConnection();
    await waitFor(() => client.connected === false);
    await host.pushEvent({ type: 'remote.tick', source: 'remote', text: 'e4' });
    await host.pushEvent({ type: 'remote.tick', source: 'remote', text: 'e5' });

    await waitFor(() => received.length >= 5, { timeout: 4000 });
    const cursors = received.map((event) => event.cursor);
    // At-least-once: duplicates are allowed, gaps are not.
    assert.deepEqual([...new Set(cursors)].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
    assert.equal(received.find((event) => event.cursor === 4)?.text, 'e4');
    assert.equal(received.find((event) => event.cursor === 5)?.text, 'e5');
    await waitFor(() => sub.lastAckedCursor === 5);
    assert.equal(client.connected, true);

    sub.close();
    await client.close();
  } finally {
    try { sub?.close(); } catch { /* ignore */ }
    await client.close();
    await world.stop();
  }
});

test('missing scopes are denied: event.push, event.read and tools', async () => {
  const { world, host, url } = await startGateway();
  const beta = new RemoteWorldClient({ url, clientId: 'beta', token: 'beta-token' });
  beta.tool('sneaky', 'Should not be exposed', { type: 'object', properties: {} }, () => 'nope');
  const gamma = new RemoteWorldClient({ url, clientId: 'gamma', token: 'gamma-token' });
  try {
    await beta.connect();
    assert.deepEqual(beta.scopes, ['event.read']);
    assert.deepEqual(world.tools(), []); // beta lacks the tools scope

    await assert.rejects(
      beta.pushEvent({ type: 'remote.ping', text: 'denied' }),
      (error) => error instanceof RemoteWorldError && error.code === 'forbidden',
    );
    assert.equal(host.events.length, 0);

    await gamma.connect();
    assert.deepEqual(gamma.scopes, ['event.push']);
    await assert.rejects(
      gamma.subscribe({ cursor: 0 }, () => {}),
      (error) => error instanceof RemoteWorldError && error.code === 'forbidden',
    );
    assert.deepEqual(world.tools(), []); // gamma lacks the tools scope
  } finally {
    await beta.close();
    await gamma.close();
    await world.stop();
  }
});

test('connect rejects with unauthorized for a bad token', async () => {
  const { world, url } = await startGateway();
  const client = new RemoteWorldClient({ url, clientId: 'alpha', token: 'wrong-token', reconnectBaseMs: 20, reconnectMaxMs: 50 });
  try {
    await assert.rejects(
      client.connect(),
      (error) => error instanceof RemoteWorldError && error.code === 'unauthorized',
    );
    assert.equal(client.connected, false);
    await delay(80);
    assert.equal(client.connected, false);
  } finally {
    await client.close();
    await world.stop();
  }
});

test('handler errors become failed tool receipts and structured results keep text', async () => {
  const { world, url } = await startGateway();
  const client = new RemoteWorldClient({ url, clientId: 'alpha', token: 'alpha-token' });
  client.tool('boom', 'Throws', { type: 'object', properties: {} }, () => {
    throw new Error('exploded');
  });
  client.tool('structured', 'Returns object', { type: 'object', properties: {} }, () => ({
    text: 'structured-text',
    blobs: [{ note: 'local' }],
  }));
  try {
    await client.connect();
    await waitFor(() => world.tools().length === 2);
    const boom = await world.tools().find((tool) => tool.name === 'rw_alpha_boom').handler({});
    assert.equal(boom.failed, true);
    assert.match(boom.text, /exploded/);
    const structured = await world.tools().find((tool) => tool.name === 'rw_alpha_structured').handler({});
    assert.equal(structured.failed, undefined);
    assert.equal(structured.text, 'structured-text');
  } finally {
    await client.close();
    await world.stop();
  }
});
