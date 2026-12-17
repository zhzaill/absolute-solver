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
    blobs: [{ mime: 'text/plain', name: 'note.txt', bytes: new TextEncoder().encode('note-body') }],
  }));
  client.tool('softfail', 'Returns failed object', { type: 'object', properties: {} }, () => ({
    text: 'soft failure message',
    failed: true,
    blobs: [{ mime: 'text/plain', dataBase64: 'aGk=' }],
  }));
  try {
    await client.connect();
    await waitFor(() => world.tools().length === 3);
    const boom = await world.tools().find((tool) => tool.name === 'rw_alpha_boom').handler({});
    assert.equal(boom.failed, true);
    assert.match(boom.text, /exploded/);
    const structured = await world.tools().find((tool) => tool.name === 'rw_alpha_structured').handler({});
    assert.equal(structured.failed, undefined);
    assert.equal(structured.text, 'structured-text');
    assert.equal(structured.blobs.length, 1);
    assert.equal(structured.blobs[0].mime, 'text/plain');
    assert.equal(structured.blobs[0].name, 'note.txt');
    assert.equal(structured.blobs[0].fallbackText, 'note.txt');
    assert.equal(Buffer.from(structured.blobs[0].bytes).toString('utf8'), 'note-body');
    const softfail = await world.tools().find((tool) => tool.name === 'rw_alpha_softfail').handler({});
    assert.equal(softfail.failed, true);
    assert.equal(softfail.text, 'soft failure message');
    assert.equal(softfail.blobs, undefined);
  } finally {
    await client.close();
    await world.stop();
  }
});

test('gateway timeout aborts the handler signal, sends no late result and leaves the client healthy', async () => {
  const { world, url } = await startGateway({ callTimeoutMs: 120 });
  const client = new RemoteWorldClient({ url, clientId: 'alpha', token: 'alpha-token' });
  let slowAborted = false;
  let rejectingAborted = false;
  let slowResolvedLate = false;
  let rejectingSettled = false;
  client.tool('slow', 'Slow', { type: 'object', properties: {} }, (_args, ctx) => new Promise((resolve) => {
    assert.ok(ctx?.signal instanceof AbortSignal);
    assert.equal(typeof ctx.callId, 'string');
    ctx.signal.addEventListener('abort', () => {
      slowAborted = true;
      setTimeout(() => {
        slowResolvedLate = true;
        resolve('late-result');
      }, 15);
    }, { once: true });
  }));
  client.tool('rejecting', 'Rejects after abort', { type: 'object', properties: {} }, (_args, ctx) => new Promise((_resolve, reject) => {
    ctx?.signal.addEventListener('abort', () => {
      rejectingAborted = true;
      rejectingSettled = true;
      reject(new Error('aborted-late'));
    }, { once: true });
  }));
  client.tool('ok', 'OK', { type: 'object', properties: {} }, () => 'ok-result');
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    await client.connect();
    await waitFor(() => world.tools().length === 3);
    const sent = [];
    const ws = client.ws;
    const originalSend = ws.send.bind(ws);
    ws.send = (data) => {
      try { sent.push(JSON.parse(String(data))); } catch { /* ignore non-JSON */ }
      return originalSend(data);
    };

    const started = Date.now();
    const result = await world.tools().find((tool) => tool.name === 'rw_alpha_slow').handler({});
    assert.equal(result.failed, true);
    assert.match(result.text, /timed out/);
    assert.ok(Date.now() - started >= 100);
    await waitFor(() => slowAborted === true);
    await delay(40);
    assert.equal(slowResolvedLate, true); // handler resolved late...
    assert.equal(sent.some((m) => m.type === 'tool_result'), false); // ...but no result was sent

    const result2 = await world.tools().find((tool) => tool.name === 'rw_alpha_rejecting').handler({});
    assert.equal(result2.failed, true);
    await waitFor(() => rejectingAborted === true);
    assert.equal(rejectingSettled, true);
    await delay(30);
    assert.equal(sent.some((m) => m.type === 'tool_result'), false);

    // The connection is still healthy and later calls work normally.
    const okResult = await world.tools().find((tool) => tool.name === 'rw_alpha_ok').handler({});
    assert.equal(okResult.failed, undefined);
    assert.equal(okResult.text, 'ok-result');
    await waitFor(() => sent.some((m) => m.type === 'tool_result' && m.ok === true && m.text === 'ok-result'));
    await delay(20);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await client.close();
    await world.stop();
  }
});

test('SDK blobs round-trip for tool results and pushEvent; invalid or oversize blobs are rejected before sending', async () => {
  const { world, host, url } = await startGateway();
  const client = new RemoteWorldClient({ url, clientId: 'alpha', token: 'alpha-token' });
  const toolBytes = new Uint8Array([0, 1, 2, 250, 255]);
  client.tool('blob', 'Returns blobs', { type: 'object', properties: {} }, () => ({
    text: 'blobbed',
    blobs: [
      { mime: 'image/png', name: 'shot.png', bytes: toolBytes },
      { mime: 'text/plain', fallbackText: 'note', dataBase64: Buffer.from('hello').toString('base64') },
    ],
  }));
  client.tool('badblob', 'Invalid base64', { type: 'object', properties: {} }, () => ({
    text: 'bad',
    blobs: [{ mime: 'text/plain', dataBase64: '***' }],
  }));
  client.tool('badmime', 'Invalid mime', { type: 'object', properties: {} }, () => ({
    text: 'bad',
    blobs: [{ mime: 'not a mime', dataBase64: '' }],
  }));
  try {
    await client.connect();
    await waitFor(() => world.tools().length === 3);

    const outcome = await world.tools().find((tool) => tool.name === 'rw_alpha_blob').handler({});
    assert.equal(outcome.failed, undefined);
    assert.equal(outcome.text, 'blobbed');
    assert.equal(outcome.blobs.length, 2);
    assert.deepEqual(new Uint8Array(outcome.blobs[0].bytes), toolBytes);
    assert.equal(outcome.blobs[0].mime, 'image/png');
    assert.equal(outcome.blobs[0].name, 'shot.png');
    assert.equal(outcome.blobs[0].fallbackText, 'shot.png');
    assert.equal(outcome.blobs[1].mime, 'text/plain');
    assert.equal(outcome.blobs[1].name, undefined);
    assert.equal(outcome.blobs[1].fallbackText, 'note');
    assert.equal(Buffer.from(outcome.blobs[1].bytes).toString('utf8'), 'hello');

    // Invalid tool-return blobs become failed receipts without sending bad blob data.
    const bad = await world.tools().find((tool) => tool.name === 'rw_alpha_badblob').handler({});
    assert.equal(bad.failed, true);
    assert.match(bad.text, /base64/);
    const badMime = await world.tools().find((tool) => tool.name === 'rw_alpha_badmime').handler({});
    assert.equal(badMime.failed, true);
    assert.match(badMime.text, /mime/);

    // pushEvent with bytes encodes to base64 on the wire and reaches the host as BlobInput.
    const eventBytes = new Uint8Array([7, 8, 9, 255]);
    const receipt = await client.pushEvent({
      type: 'remote.attachment',
      text: 'attached',
      blobs: [{ mime: 'application/octet-stream', name: 'data.bin', bytes: eventBytes }],
    });
    assert.equal(host.events.length, 1);
    const stored = host.events.find((event) => event.cursor === receipt.cursor);
    assert.equal(stored.blobs.length, 1);
    assert.deepEqual(new Uint8Array(stored.blobs[0].bytes), eventBytes);
    assert.equal(stored.blobs[0].mime, 'application/octet-stream');
    assert.equal(stored.blobs[0].name, 'data.bin');
    assert.equal(stored.blobs[0].fallbackText, 'data.bin');

    const receipt2 = await client.pushEvent({
      type: 'remote.note',
      text: 'note',
      blobs: [{ mime: 'text/plain', dataBase64: Buffer.from('abc').toString('base64') }],
    });
    assert.equal(host.events.length, 2);
    const stored2 = host.events.find((event) => event.cursor === receipt2.cursor);
    assert.equal(stored2.blobs[0].fallbackText, 'text/plain');
    assert.equal(Buffer.from(stored2.blobs[0].bytes).toString('utf8'), 'abc');

    // Invalid base64 is rejected client-side before sending (no host call, cursor unchanged).
    await assert.rejects(
      client.pushEvent({
        type: 'remote.note',
        text: 'x',
        blobs: [{ mime: 'text/plain', dataBase64: 'not-base64!' }],
      }),
      (error) => error instanceof RemoteWorldError && error.code === 'bad_message' && /base64/.test(error.message),
    );
    assert.equal(host.events.length, 2);

    // Oversize bytes (> 1 MiB decoded) rejected client-side.
    const huge = new Uint8Array(1024 * 1024 + 1);
    await assert.rejects(
      client.pushEvent({
        type: 'remote.note',
        text: 'x',
        blobs: [{ mime: 'application/octet-stream', bytes: huge }],
      }),
      (error) => error instanceof RemoteWorldError && error.code === 'bad_message' && /1048576/.test(error.message),
    );
    assert.equal(host.events.length, 2);

    // Invalid mime and too many blobs rejected client-side.
    await assert.rejects(
      client.pushEvent({ type: 'remote.note', text: 'x', blobs: [{ mime: 'nope', dataBase64: '' }] }),
      (error) => error instanceof RemoteWorldError && error.code === 'bad_message' && /mime/.test(error.message),
    );
    await assert.rejects(
      client.pushEvent({
        type: 'remote.note',
        text: 'x',
        blobs: Array.from({ length: 9 }, () => ({ mime: 'text/plain', dataBase64: '' })),
      }),
      (error) => error instanceof RemoteWorldError && error.code === 'bad_message' && /8/.test(error.message),
    );
    assert.equal(host.events.length, 2);
  } finally {
    await client.close();
    await world.stop();
  }
});

test('SDK answers heartbeat pings and stays connected across several intervals and a reconnect', async () => {
  const { world, url } = await startGateway({ heartbeatMs: 60 });
  const client = new RemoteWorldClient({
    url,
    clientId: 'alpha',
    token: 'alpha-token',
    reconnectBaseMs: 25,
    reconnectMaxMs: 100,
  });
  try {
    await client.connect();
    await waitFor(() => client.lastPingAt !== null, { timeout: 1000 });
    const firstPingAt = client.lastPingAt;
    await delay(240);
    assert.equal(client.connected, true);
    assert.ok(client.lastPingAt !== null && client.lastPingAt >= firstPingAt);

    client.dropConnection();
    await waitFor(() => client.connected === false);
    await waitFor(() => client.connected === true, { timeout: 2000 });
    await waitFor(() => client.lastPingAt !== null && client.lastPingAt > firstPingAt, { timeout: 1000 });
    await delay(200);
    assert.equal(client.connected, true);
  } finally {
    await client.close();
    await world.stop();
  }
});

test('SDK pushEvent idempotency keys make caller retries safe and generated keys differ', async () => {
  const { world, host, url } = await startGateway();
  const client = new RemoteWorldClient({ url, clientId: 'alpha', token: 'alpha-token' });
  try {
    await client.connect();
    const first = await client.pushEvent({ type: 'remote.ping', text: 'once', idempotencyKey: 'retry-key' });
    const retry = await client.pushEvent({ type: 'remote.ping', text: 'once', idempotencyKey: 'retry-key' });
    assert.equal(first.cursor, retry.cursor);
    assert.equal(host.events.length, 1);

    const other = await client.pushEvent({ type: 'remote.ping', text: 'once', idempotencyKey: 'other-key' });
    assert.notEqual(other.cursor, first.cursor);
    assert.equal(host.events.length, 2);

    // Keys omitted: each call generates a fresh key, so both push.
    const auto1 = await client.pushEvent({ type: 'remote.ping', text: 'auto' });
    const auto2 = await client.pushEvent({ type: 'remote.ping', text: 'auto' });
    assert.notEqual(auto1.cursor, auto2.cursor);
    assert.equal(host.events.length, 4);

    // Failed pushes are not cached as successes: the same key can be reused after a validation failure.
    await assert.rejects(
      client.pushEvent({ type: 'other.bad', text: 'bad prefix', idempotencyKey: 'reuse-after-fail' }),
      (error) => error instanceof RemoteWorldError && error.code === 'bad_message',
    );
    assert.equal(host.events.length, 4);
    const afterFail = await client.pushEvent({ type: 'remote.ping', text: 'now valid', idempotencyKey: 'reuse-after-fail' });
    assert.equal(host.events.length, 5);
    assert.equal(host.events.at(-1).cursor, afterFail.cursor);

    // Over-long key rejected client-side.
    await assert.rejects(
      client.pushEvent({ type: 'remote.ping', text: 'x', idempotencyKey: 'k'.repeat(121) }),
      (error) => error instanceof RemoteWorldError && error.code === 'bad_message',
    );
    assert.equal(host.events.length, 5);
  } finally {
    await client.close();
    await world.stop();
  }
});
