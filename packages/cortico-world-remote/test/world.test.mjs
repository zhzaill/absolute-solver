import test from 'node:test';
import assert from 'node:assert/strict';
import REMOTE_WORLD from '../src/index.js';
import {
  MAX_BLOB_BYTES,
  MAX_BLOBS_PER_MESSAGE,
  validateBlobs,
} from '../src/protocol.js';
import { connectRaw, createFakeHost, delay, waitFor } from './helpers.mjs';

async function startGateway(overrides = {}) {
  const world = REMOTE_WORLD.create({
    cfg: {
      bind: '127.0.0.1',
      port: 0,
      clients: [
        { clientId: 'alpha', token: 'alpha-token', scopes: ['tools', 'event.push', 'event.read'] },
        { clientId: 'beta', token: 'beta-token', scopes: ['event.read'] },
        { clientId: 'gamma', token: 'gamma-token', scopes: ['tools'] },
      ],
      callTimeoutMs: 1000,
      subscribePollMs: 20,
      ...overrides,
    },
  });
  const host = createFakeHost();
  await world.start(host);
  return { world, host, url: world.url };
}

test('world definition defaults and preflight validation', () => {
  assert.equal(REMOTE_WORLD.id, 'remote');
  assert.equal(REMOTE_WORLD.label, 'Remote World');
  const defaults = REMOTE_WORLD.defaults();
  assert.deepEqual(defaults, {
    enabled: false,
    bind: '127.0.0.1',
    port: 17901,
    clients: [],
    toolPrefix: 'rw_',
    eventPrefix: 'remote.',
    callTimeoutMs: 5000,
    subscribePollMs: 200,
    heartbeatMs: 15000,
  });
  const again = REMOTE_WORLD.defaults();
  assert.notEqual(again, defaults);
  defaults.clients.push({});
  assert.equal(REMOTE_WORLD.defaults().clients.length, 0);

  assert.doesNotThrow(() => REMOTE_WORLD.preflight({ cfg: {} }));
  assert.doesNotThrow(() => REMOTE_WORLD.preflight({
    cfg: { clients: [{ clientId: 'alpha', token: 'secret', scopes: ['tools', 'event.push', 'event.read'] }] },
  }));

  const badConfigs = [
    { port: -1 },
    { port: 70000 },
    { port: 1.5 },
    { bind: '' },
    { clients: 'nope' },
    { clients: [null] },
    { clients: [{ clientId: 'bad-id', token: 'x', scopes: [] }] },
    { clients: [{ clientId: 'alpha', token: '', scopes: [] }] },
    { clients: [{ clientId: 'alpha', token: 'x' }, { clientId: 'alpha', token: 'y' }] },
    { clients: [{ clientId: 'alpha', token: 'x' }, { clientId: 'beta', token: 'x' }] },
    { clients: [{ clientId: 'alpha', token: 'x', scopes: ['admin'] }] },
    { clients: [{ clientId: 'alpha', token: 'x', scopes: ['tools', 'tools'] }] },
    { clients: [{ clientId: 'alpha', token: 'x', scopes: 'tools' }] },
    { toolPrefix: 'bad-prefix' },
    { eventPrefix: '' },
    { callTimeoutMs: 0 },
    { subscribePollMs: 1 },
    { heartbeatMs: 1 },
    { heartbeatMs: 49 },
    { heartbeatMs: 600001 },
    { heartbeatMs: 1.5 },
    { heartbeatMs: 'fast' },
  ];
  for (const cfg of badConfigs) {
    assert.throws(() => REMOTE_WORLD.preflight({ cfg }), Error, JSON.stringify(cfg));
  }
  assert.doesNotThrow(() => REMOTE_WORLD.preflight({ cfg: { heartbeatMs: 0 } }));
  assert.doesNotThrow(() => REMOTE_WORLD.preflight({ cfg: { heartbeatMs: 50 } }));
  assert.doesNotThrow(() => REMOTE_WORLD.preflight({ cfg: { heartbeatMs: 600000 } }));
  assert.throws(
    () => REMOTE_WORLD.preflight({
      cfg: { clients: [{ clientId: 'alpha', token: 'super-secret', scopes: [] }, { clientId: 'beta', token: 'super-secret', scopes: [] }] },
    }),
    (error) => error instanceof Error && !error.message.includes('super-secret'),
  );
});

test('hello auth failures reply unauthorized/unsupported_protocol and close', async () => {
  const { world, url } = await startGateway();
  try {
    const wrong = await connectRaw(url, { hello: { type: 'hello', protocol: 1, clientId: 'alpha', token: 'wrong', tools: [] } });
    const error = await wrong.waitForMessage((m) => m.type === 'error');
    assert.equal(error.code, 'unauthorized');
    const closed = await wrong.waitClosed();
    assert.equal(closed.code, 4003);

    const unknown = await connectRaw(url, { hello: { type: 'hello', protocol: 1, clientId: 'nobody', token: 'alpha-token' } });
    const error2 = await unknown.waitForMessage((m) => m.type === 'error');
    assert.equal(error2.code, 'unauthorized');
    await unknown.waitClosed();

    const old = await connectRaw(url, { hello: { type: 'hello', protocol: 2, clientId: 'alpha', token: 'alpha-token' } });
    const error3 = await old.waitForMessage((m) => m.type === 'error');
    assert.equal(error3.code, 'unsupported_protocol');
    await old.waitClosed();
  } finally {
    await world.stop();
  }
});

test('registered client tools become first-class gateway tools and calls round-trip', async () => {
  const { world, url } = await startGateway();
  const client = await connectRaw(url);
  try {
    client.send({
      type: 'hello',
      protocol: 1,
      clientId: 'alpha',
      token: 'alpha-token',
      label: 'Alpha app',
      tools: [
        {
          name: 'echo',
          description: 'Echo text',
          parameters: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
        },
        {
          name: 'add',
          description: 'Add numbers',
          parameters: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } },
        },
      ],
    });
    const welcome = await client.waitForMessage((m) => m.type === 'welcome');
    assert.equal(welcome.protocol, 1);
    assert.equal(welcome.clientId, 'alpha');
    assert.deepEqual(welcome.scopes, ['tools', 'event.push', 'event.read']);
    assert.equal(welcome.actualPort, world.port);
    assert.equal(typeof world.port, 'number');
    assert.match(world.url, /^ws:\/\/127\.0\.0\.1:\d+$/);

    const tools = world.tools();
    assert.deepEqual(tools.map((tool) => tool.name), ['rw_alpha_echo', 'rw_alpha_add']);
    const echo = tools.find((tool) => tool.name === 'rw_alpha_echo');
    assert.deepEqual(echo.tags, ['act']);
    assert.equal(echo.description, 'Echo text');
    assert.deepEqual(echo.parameters, {
      type: 'object',
      properties: { message: { type: 'string' } },
      required: ['message'],
    });

    const callPromise = echo.handler({ message: 'hi' });
    const call = await client.waitForMessage((m) => m.type === 'tool_call');
    assert.equal(call.tool, 'echo');
    assert.deepEqual(call.args, { message: 'hi' });
    assert.equal(typeof call.id, 'string');
    assert.ok(call.id.length > 0);
    assert.ok(call.deadlineMs > Date.now());
    client.send({ type: 'tool_result', id: call.id, ok: true, text: 'echo:hi' });
    assert.deepEqual(await callPromise, { text: 'echo:hi' });

    const failPromise = echo.handler({ message: 'boom' });
    const call2 = await waitFor(() => client.messages.filter((m) => m.type === 'tool_call')[1]);
    client.send({ type: 'tool_result', id: call2.id, ok: false, error: 'kaboom' });
    const failed = await failPromise;
    assert.equal(failed.failed, true);
    assert.match(failed.text, /kaboom/);
  } finally {
    client.socket.close();
    await world.stop();
  }
});

test('tool calls fail on timeout and when the client is offline', async () => {
  const { world, url } = await startGateway({ callTimeoutMs: 120 });
  const client = await connectRaw(url, {
    hello: {
      type: 'hello',
      protocol: 1,
      clientId: 'alpha',
      token: 'alpha-token',
      tools: [{ name: 'slow', description: 'slow', parameters: { type: 'object', properties: {} } }],
    },
  });
  try {
    await client.waitForMessage((m) => m.type === 'welcome');
    const tool = world.tools().find((t) => t.name === 'rw_alpha_slow');
    assert.ok(tool);
    const started = Date.now();
    const timedOut = await tool.handler({});
    assert.equal(timedOut.failed, true);
    assert.match(timedOut.text, /timed out/);
    assert.ok(Date.now() - started >= 90);

    // A late tool_result for a timed-out call is ignored and the connection stays usable.
    const call = client.messages.find((m) => m.type === 'tool_call');
    client.send({ type: 'tool_result', id: call.id, ok: true, text: 'late' });
    await delay(30);
    assert.equal(client.closed, null);

    client.socket.close();
    await waitFor(() => world.tools().length === 0);
    const offline = await tool.handler({});
    assert.equal(offline.failed, true);
    assert.match(offline.text, /offline/i);
  } finally {
    client.socket.close();
    await world.stop();
  }
});

test('reconnect replaces the old connection, resends pending calls with the same id, and ignores duplicate results', async () => {
  const { world, url } = await startGateway({ callTimeoutMs: 2000 });
  const hello = {
    type: 'hello',
    protocol: 1,
    clientId: 'alpha',
    token: 'alpha-token',
    tools: [{ name: 'work', description: 'work', parameters: { type: 'object', properties: {} } }],
  };
  const first = await connectRaw(url, { hello });
  let second;
  try {
    await first.waitForMessage((m) => m.type === 'welcome');
    const tool = world.tools().find((t) => t.name === 'rw_alpha_work');
    const callPromise = tool.handler({ step: 1 });
    const firstCall = await first.waitForMessage((m) => m.type === 'tool_call');
    assert.deepEqual(firstCall.args, { step: 1 });

    second = await connectRaw(url, { hello });
    const replaced = await first.waitClosed();
    assert.equal(replaced.code, 4001);
    assert.equal(replaced.reason, 'replaced');
    await second.waitForMessage((m) => m.type === 'welcome');
    const resent = await waitFor(() => second.messages.find((m) => m.type === 'tool_call'));
    assert.equal(resent.id, firstCall.id);
    assert.equal(resent.tool, 'work');
    assert.deepEqual(resent.args, { step: 1 });
    assert.equal(world.tools().length, 1);

    second.send({ type: 'tool_result', id: resent.id, ok: true, text: 'first-result' });
    assert.deepEqual(await callPromise, { text: 'first-result' });

    // Duplicate result after completion is ignored; the connection remains healthy.
    second.send({ type: 'tool_result', id: resent.id, ok: true, text: 'duplicate-ignored' });
    second.send({ type: 'push_event', id: 'p-after', event: { type: 'remote.ping', text: 'still alive' } });
    const ack = await second.waitForMessage((m) => m.type === 'ack' && m.id === 'p-after');
    assert.equal(ack.ok, true);
  } finally {
    first.socket.close();
    second?.socket.close();
    await world.stop();
  }
});

test('push_event stores an event through host.pushEvent and enforces scope and validation', async () => {
  const { world, host, url } = await startGateway();
  const alpha = await connectRaw(url, { hello: { type: 'hello', protocol: 1, clientId: 'alpha', token: 'alpha-token', tools: [] } });
  const beta = await connectRaw(url, { hello: { type: 'hello', protocol: 1, clientId: 'beta', token: 'beta-token', tools: [] } });
  try {
    await alpha.waitForMessage((m) => m.type === 'welcome');
    await beta.waitForMessage((m) => m.type === 'welcome');

    alpha.send({
      type: 'push_event',
      id: 'p1',
      event: { type: 'remote.ping', text: 'hi', meta: { n: 1 }, tags: ['snapshot'] },
    });
    const ack = await alpha.waitForMessage((m) => m.type === 'ack' && m.id === 'p1');
    assert.deepEqual(ack, { type: 'ack', id: 'p1', ok: true, cursor: 1 });
    assert.equal(host.events.length, 1);
    const stored = host.events[0];
    assert.equal(stored.cursor, 1);
    assert.equal(stored.type, 'remote.ping');
    assert.equal(stored.source, 'remote');
    assert.equal(stored.text, 'hi');
    assert.deepEqual(stored.meta, { n: 1 });
    assert.deepEqual(stored.tags, ['snapshot']);
    assert.equal(stored.origin, 'external');
    assert.ok(!Number.isNaN(Date.parse(stored.ts)));

    // beta lacks event.push -> forbidden ack, host unchanged
    beta.send({ type: 'push_event', id: 'p2', event: { type: 'remote.ping', text: 'denied' } });
    const denied = await beta.waitForMessage((m) => m.type === 'ack' && m.id === 'p2');
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'forbidden');
    assert.equal(host.events.length, 1);

    // wrong prefix -> bad_message ack, no push
    alpha.send({ type: 'push_event', id: 'p3', event: { type: 'other.ping', text: 'nope' } });
    const bad = await alpha.waitForMessage((m) => m.type === 'ack' && m.id === 'p3');
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'bad_message');
    assert.equal(host.events.length, 1);

    // malformed push_event (no id) -> error frame, gateway survives
    alpha.send({ type: 'push_event', event: { type: 'remote.ping', text: 'no-id' } });
    const err = await alpha.waitForMessage((m) => m.type === 'error');
    assert.equal(err.code, 'bad_message');
    assert.equal(host.events.length, 1);

    alpha.send({ type: 'push_event', id: 'p4', event: { type: 'remote.pong', text: 'ok' } });
    const ack4 = await alpha.waitForMessage((m) => m.type === 'ack' && m.id === 'p4');
    assert.equal(ack4.ok, true);
    assert.equal(ack4.cursor, 2);
  } finally {
    alpha.socket.close();
    beta.socket.close();
    await world.stop();
  }
});

test('subscribe polls the host store, supports filters and cursor start, and requires event.read', async () => {
  const { world, host, url } = await startGateway();
  for (const text of ['e1', 'e2', 'e3']) {
    await host.pushEvent({ type: 'remote.tick', source: 'remote', text });
  }
  const alpha = await connectRaw(url, { hello: { type: 'hello', protocol: 1, clientId: 'alpha', token: 'alpha-token', tools: [] } });
  const gamma = await connectRaw(url, { hello: { type: 'hello', protocol: 1, clientId: 'gamma', token: 'gamma-token', tools: [] } });
  try {
    await alpha.waitForMessage((m) => m.type === 'welcome');
    await gamma.waitForMessage((m) => m.type === 'welcome');

    gamma.send({ type: 'subscribe', id: 's-denied', cursor: 0 });
    const denied = await gamma.waitForMessage((m) => m.id === 's-denied');
    assert.equal(denied.type, 'ack');
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'forbidden');

    alpha.send({ type: 'subscribe', id: 's1', cursor: 0 });
    const grant = await alpha.waitForMessage((m) => m.id === 's1' && m.type === 'ack');
    assert.equal(grant.ok, true);
    const batch = await alpha.waitForMessage((m) => m.type === 'event_batch' && m.id === 's1');
    assert.deepEqual(batch.events.map((event) => event.cursor), [1, 2, 3]);
    assert.equal(batch.nextCursor, 3);
    assert.deepEqual(batch.events[0], {
      cursor: 1,
      type: 'remote.tick',
      source: 'remote',
      ts: host.events[0].ts,
      text: 'e1',
    });
    alpha.send({ type: 'ack', id: 's1', cursor: 3 });

    await host.pushEvent({ type: 'remote.tick', source: 'remote', text: 'e4' });
    const batch2 = await alpha.waitForMessage(
      (m) => m.type === 'event_batch' && m.id === 's1' && m.events.some((event) => event.cursor === 4),
    );
    assert.deepEqual(batch2.events.map((event) => event.cursor), [4]);
    assert.equal(batch2.nextCursor, 4);

    // cursor omitted: start after current latest (no replay); filter by typePrefix
    alpha.send({ type: 'subscribe', id: 's2', filter: { typePrefix: 'remote.keep' } });
    await alpha.waitForMessage((m) => m.type === 'ack' && m.id === 's2');
    await delay(70);
    assert.equal(alpha.messages.some((m) => m.type === 'event_batch' && m.id === 's2'), false);
    await host.pushEvent({ type: 'remote.drop', source: 'remote', text: 'skip me' }); // cursor 5
    await host.pushEvent({ type: 'remote.keep.one', source: 'remote', text: 'keep me' }); // cursor 6
    await host.pushEvent({ type: 'remote.drop', source: 'remote', text: 'skip me too' }); // cursor 7
    const filtered = await alpha.waitForMessage((m) => m.type === 'event_batch' && m.id === 's2');
    assert.deepEqual(filtered.events.map((event) => event.cursor), [6]);
    assert.equal(filtered.events[0].text, 'keep me');
    assert.equal(filtered.nextCursor, 6);

    // subscriptions die with the connection
    alpha.socket.close();
    await alpha.waitClosed();
    await delay(50);
    await host.pushEvent({ type: 'remote.keep.two', source: 'remote', text: 'after close' }); // cursor 8
    await delay(60);
    assert.equal(
      alpha.messages.some((m) => m.type === 'event_batch' && m.id === 's2' && m.events.some((event) => event.cursor === 8)),
      false,
    );
  } finally {
    alpha.socket.close();
    gamma.socket.close();
    await world.stop();
  }
});

test('clients without the tools scope cannot register gateway tools', async () => {
  const { world, url } = await startGateway();
  const beta = await connectRaw(url, {
    hello: {
      type: 'hello',
      protocol: 1,
      clientId: 'beta',
      token: 'beta-token',
      tools: [{ name: 'sneaky', description: 'sneaky', parameters: { type: 'object', properties: {} } }],
    },
  });
  try {
    const welcome = await beta.waitForMessage((m) => m.type === 'welcome');
    assert.deepEqual(welcome.scopes, ['event.read']);
    assert.deepEqual(world.tools(), []);
  } finally {
    beta.socket.close();
    await world.stop();
  }
});

test('malformed JSON, unknown types and bad frames do not crash the gateway', async () => {
  const { world, host, url } = await startGateway();
  const client = await connectRaw(url);
  try {
    client.sendRaw('{not json');
    const err1 = await client.waitForMessage((m) => m.type === 'error');
    assert.equal(err1.code, 'bad_message');

    // non-hello before auth
    client.send({ type: 'push_event', id: 'x', event: { type: 'remote.ping', text: 'x' } });
    const err2 = await waitFor(() => client.messages.filter((m) => m.type === 'error')[1]);
    assert.equal(err2.code, 'bad_message');

    client.sendRaw('123'); // valid JSON, wrong shape
    const err3 = await waitFor(() => client.messages.filter((m) => m.type === 'error')[2]);
    assert.equal(err3.code, 'bad_message');

    // auth still works on the same socket
    client.send({
      type: 'hello',
      protocol: 1,
      clientId: 'alpha',
      token: 'alpha-token',
      tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object', properties: {} } }],
    });
    await client.waitForMessage((m) => m.type === 'welcome');
    assert.equal(world.tools().length, 1);

    client.send({ type: 'tool_result', id: 5, ok: 'yes' });
    const err4 = await waitFor(() => client.messages.filter((m) => m.type === 'error').find((m) => /tool_result/.test(m.message)));
    assert.equal(err4.code, 'bad_message');

    client.send({ type: 'nonsense' });
    const err5 = await waitFor(() => client.messages.filter((m) => m.type === 'error').find((m) => /Unknown message type/.test(m.message)));
    assert.equal(err5.code, 'bad_message');

    client.send({ type: 'hello', protocol: 1, clientId: 'alpha', token: 'alpha-token' });
    const err6 = await waitFor(() => client.messages.filter((m) => m.type === 'error').find((m) => /Already authenticated/.test(m.message)));
    assert.equal(err6.code, 'bad_message');

    client.send({ type: 'push_event', id: 'ok', event: { type: 'remote.ping', text: 'still alive' } });
    const ack = await client.waitForMessage((m) => m.type === 'ack' && m.id === 'ok');
    assert.equal(ack.ok, true);
    assert.equal(host.events.length, 1);
  } finally {
    client.socket.close();
    await world.stop();
  }
});

test('hello rejects duplicate tool names with duplicate_tool', async () => {
  const { world, url } = await startGateway();
  const client = await connectRaw(url, {
    hello: {
      type: 'hello',
      protocol: 1,
      clientId: 'alpha',
      token: 'alpha-token',
      tools: [
        { name: 'same', description: 'a', parameters: { type: 'object' } },
        { name: 'same', description: 'b', parameters: { type: 'object' } },
      ],
    },
  });
  try {
    const error = await client.waitForMessage((m) => m.type === 'error');
    assert.equal(error.code, 'duplicate_tool');
    await client.waitClosed();
    assert.deepEqual(world.tools(), []);
  } finally {
    client.socket.close();
    await world.stop();
  }
});

test('webUi, envPromptVars and describe match the API 6 World shape', async () => {
  const { world, url } = await startGateway();
  try {
    const view = world.webUi('en');
    assert.equal(view.label, 'Remote World');
    assert.ok(Array.isArray(view.lamps) && view.lamps.length > 0 && view.lamps.length <= 7);
    assert.ok(view.lamps.every((lamp) => typeof lamp.label === 'string' && typeof lamp.state === 'string'));
    assert.ok(Array.isArray(view.badges));
    assert.equal(typeof world.envPromptVars()['remote.status'], 'string');
    assert.equal(REMOTE_WORLD.describe.tools.length, 0);
    assert.equal(REMOTE_WORLD.describe.events.length, 0);
    assert.equal(world.id, 'remote');

    const client = await connectRaw(url, {
      hello: {
        type: 'hello',
        protocol: 1,
        clientId: 'alpha',
        token: 'alpha-token',
        tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object', properties: {} } }],
      },
    });
    await client.waitForMessage((m) => m.type === 'welcome');
    assert.match(world.envPromptVars()['remote.tools'], /rw_alpha_ping/);
    assert.match(world.envPromptVars()['remote.clients'], /alpha/);
    client.socket.close();

    await world.stop();
    await world.stop(); // idempotent
    assert.equal(world.port, null);
    assert.equal(world.url, null);
  } finally {
    await world.stop();
  }
});

function helloAlpha(tools) {
  return { type: 'hello', protocol: 1, clientId: 'alpha', token: 'alpha-token', ...(tools ? { tools } : {}) };
}

const SLOW_TOOL = { name: 'slow', description: 'slow tool', parameters: { type: 'object', properties: {} } };

test('timed-out tool call sends tool_cancel timeout, resolves failed, ignores late results and is not resent on reconnect', async () => {
  const { world, url } = await startGateway({ callTimeoutMs: 120 });
  const hello = helloAlpha([SLOW_TOOL]);
  const client = await connectRaw(url, { hello });
  let second;
  try {
    await client.waitForMessage((m) => m.type === 'welcome');
    const tool = world.tools().find((t) => t.name === 'rw_alpha_slow');
    assert.ok(tool);
    const pending = tool.handler({});
    const call = await client.waitForMessage((m) => m.type === 'tool_call');
    const cancel = await client.waitForMessage((m) => m.type === 'tool_cancel');
    assert.deepEqual(cancel, { type: 'tool_cancel', id: call.id, reason: 'timeout' });
    const result = await pending;
    assert.equal(result.failed, true);
    assert.match(result.text, /timed out/);
    assert.match(result.text, /cancelled/);

    // A late result for the cancelled id is ignored; the socket stays healthy.
    client.send({ type: 'tool_result', id: call.id, ok: true, text: 'late' });
    await delay(30);
    assert.equal(client.closed, null);

    // Reconnect must not resend a cancelled call.
    second = await connectRaw(url, { hello });
    await second.waitForMessage((m) => m.type === 'welcome');
    await delay(80);
    assert.equal(second.messages.some((m) => m.type === 'tool_call' && m.id === call.id), false);
  } finally {
    client.socket.close();
    second?.socket.close();
    await world.stop();
  }
});

test('ctx.signal abort sends tool_cancel aborted, resolves failed, and is a no-op after completion', async () => {
  const { world, host, url } = await startGateway({ callTimeoutMs: 2000 });
  const hello = helloAlpha([SLOW_TOOL]);
  const client = await connectRaw(url, { hello });
  try {
    await client.waitForMessage((m) => m.type === 'welcome');
    const tool = world.tools().find((t) => t.name === 'rw_alpha_slow');
    assert.ok(tool);

    // Already-aborted signal: fails immediately without sending a tool_call.
    const pre = new AbortController();
    pre.abort();
    const preResult = await tool.handler({}, { signal: pre.signal });
    assert.equal(preResult.failed, true);
    assert.match(preResult.text, /aborted/);
    assert.equal(client.messages.some((m) => m.type === 'tool_call'), false);

    // In-flight abort: client receives tool_cancel aborted and handler resolves failed.
    const controller = new AbortController();
    const pending = tool.handler({ step: 1 }, { signal: controller.signal });
    const call = await client.waitForMessage((m) => m.type === 'tool_call');
    controller.abort();
    const cancel = await client.waitForMessage((m) => m.type === 'tool_cancel');
    assert.deepEqual(cancel, { type: 'tool_cancel', id: call.id, reason: 'aborted' });
    const result = await pending;
    assert.equal(result.failed, true);
    assert.match(result.text, /aborted/);
    assert.equal(host.events.length, 0);

    // Abort after completion is a no-op (no extra tool_cancel).
    const controller2 = new AbortController();
    const pending2 = tool.handler({ step: 2 }, { signal: controller2.signal });
    const call2 = await waitFor(() => client.messages.filter((m) => m.type === 'tool_call')[1]);
    client.send({ type: 'tool_result', id: call2.id, ok: true, text: 'done' });
    assert.equal((await pending2).text, 'done');
    controller2.abort();
    await delay(40);
    assert.equal(client.messages.filter((m) => m.type === 'tool_cancel').length, 1);
  } finally {
    client.socket.close();
    await world.stop();
  }
});

test('stop sends tool_cancel shutdown for pending calls and resolves them failed', async () => {
  const { world, url } = await startGateway({ callTimeoutMs: 5000 });
  const client = await connectRaw(url, { hello: helloAlpha([SLOW_TOOL]) });
  try {
    await client.waitForMessage((m) => m.type === 'welcome');
    const tool = world.tools().find((t) => t.name === 'rw_alpha_slow');
    const pending = tool.handler({});
    const call = await client.waitForMessage((m) => m.type === 'tool_call');
    const stopPromise = world.stop();
    const cancel = await client.waitForMessage((m) => m.type === 'tool_cancel');
    assert.deepEqual(cancel, { type: 'tool_cancel', id: call.id, reason: 'shutdown' });
    const result = await pending;
    assert.equal(result.failed, true);
    assert.match(result.text, /stopped/);
    await stopPromise;
  } finally {
    client.socket.close();
    await world.stop();
  }
});

test('tool_result and push_event carry validated blobs; invalid blobs are rejected and failure blobs ignored', async () => {
  const { world, host, url } = await startGateway();
  const client = await connectRaw(url, { hello: helloAlpha([SLOW_TOOL]) });
  try {
    await client.waitForMessage((m) => m.type === 'welcome');
    const tool = world.tools().find((t) => t.name === 'rw_alpha_slow');
    const imageBytes = Buffer.from([0, 1, 2, 255, 254]);
    const pending = tool.handler({});
    const call = await client.waitForMessage((m) => m.type === 'tool_call');
    client.send({
      type: 'tool_result',
      id: call.id,
      ok: true,
      text: 'rendered',
      blobs: [
        { mime: 'image/png', name: 'out.png', dataBase64: imageBytes.toString('base64') },
        { mime: 'text/plain', dataBase64: Buffer.from('hello').toString('base64'), fallbackText: 'note' },
      ],
    });
    const outcome = await pending;
    assert.equal(outcome.failed, undefined);
    assert.equal(outcome.text, 'rendered');
    assert.equal(outcome.blobs.length, 2);
    const [first, second] = outcome.blobs;
    assert.ok(Buffer.isBuffer(first.bytes));
    assert.deepEqual(first.bytes, imageBytes);
    assert.equal(first.mime, 'image/png');
    assert.equal(first.name, 'out.png');
    assert.equal(first.fallbackText, 'out.png');
    assert.equal(second.mime, 'text/plain');
    assert.equal(second.fallbackText, 'note');
    assert.equal(second.name, undefined);
    assert.equal(second.bytes.toString('utf8'), 'hello');

    // Invalid base64 in tool_result: error frame, call stays pending, failure with blobs ignores them.
    const callCountBefore = client.messages.filter((m) => m.type === 'tool_call').length;
    const pendingBad = tool.handler({});
    const callBad = await waitFor(() => client.messages.filter((m) => m.type === 'tool_call')[callCountBefore]);
    client.send({
      type: 'tool_result',
      id: callBad.id,
      ok: true,
      text: 'bad',
      blobs: [{ mime: 'text/plain', dataBase64: 'not base64!!' }],
    });
    const err = await waitFor(() => client.messages.find((m) => m.type === 'error' && m.id === callBad.id));
    assert.equal(err.code, 'bad_message');
    assert.match(err.message, /base64/);
    assert.equal(client.closed, null);
    client.send({
      type: 'tool_result',
      id: callBad.id,
      ok: false,
      error: 'nope',
      blobs: [{ mime: 'bad', dataBase64: '!!!' }],
    });
    const badOutcome = await pendingBad;
    assert.equal(badOutcome.failed, true);
    assert.equal(badOutcome.text, 'nope');
    assert.equal(badOutcome.blobs, undefined);

    // push_event with a blob stores BlobInput on the host event.
    const eventBytes = Buffer.from([9, 8, 7]);
    client.send({
      type: 'push_event',
      id: 'pb1',
      event: {
        type: 'remote.attachment',
        text: 'with blob',
        blobs: [{ mime: 'application/octet-stream', name: 'raw.bin', dataBase64: eventBytes.toString('base64') }],
      },
    });
    const ack = await client.waitForMessage((m) => m.type === 'ack' && m.id === 'pb1');
    assert.equal(ack.ok, true);
    assert.equal(host.events.length, 1);
    const stored = host.events[0];
    assert.equal(stored.blobs.length, 1);
    assert.ok(Buffer.isBuffer(stored.blobs[0].bytes));
    assert.deepEqual(stored.blobs[0].bytes, eventBytes);
    assert.equal(stored.blobs[0].mime, 'application/octet-stream');
    assert.equal(stored.blobs[0].name, 'raw.bin');
    assert.equal(stored.blobs[0].fallbackText, 'raw.bin');

    // Invalid blob fields/mime rejected with ack bad_message and no host call.
    client.send({
      type: 'push_event',
      id: 'pb2',
      event: { type: 'remote.attachment', text: 'bad', blobs: [{ mime: 'nope', dataBase64: '' }] },
    });
    const badAck = await client.waitForMessage((m) => m.type === 'ack' && m.id === 'pb2');
    assert.equal(badAck.ok, false);
    assert.equal(badAck.code, 'bad_message');
    assert.match(badAck.error, /mime/);
    assert.equal(host.events.length, 1);

    // Caps are centralized in validateBlobs.
    const perBlobOversize = Buffer.alloc(MAX_BLOB_BYTES + 1).toString('base64');
    assert.equal(validateBlobs([{ mime: 'application/octet-stream', dataBase64: perBlobOversize }]).ok, false);
    const chunk = Buffer.alloc(800 * 1024, 1).toString('base64');
    const totalOversize = validateBlobs(Array.from({ length: 3 }, () => ({ mime: 'application/octet-stream', dataBase64: chunk })));
    assert.equal(totalOversize.ok, false);
    assert.match(totalOversize.error, /total/);
    const tooMany = validateBlobs(Array.from({ length: MAX_BLOBS_PER_MESSAGE + 1 }, () => ({ mime: 'text/plain', dataBase64: '' })));
    assert.equal(tooMany.ok, false);
    assert.equal(validateBlobs([{ mime: 'text/plain', dataBase64: 'abc' }]).ok, false); // not padded / invalid length
    const defaulted = validateBlobs([{ mime: 'text/plain', dataBase64: 'aGk=' }]);
    assert.equal(defaulted.ok, true);
    assert.equal(defaulted.blobs[0].fallbackText, 'text/plain');
  } finally {
    client.socket.close();
    await world.stop();
  }
});

test('heartbeat pings keep answered sockets alive and close silent ones with 4009 heartbeat_timeout', async () => {
  const { world, url } = await startGateway({ heartbeatMs: 80 });
  const client = await connectRaw(url, { hello: helloAlpha([]) });
  try {
    await client.waitForMessage((m) => m.type === 'welcome');
    for (let index = 0; index < 4; index += 1) {
      const ping = await waitFor(() => client.messages.filter((m) => m.type === 'ping')[index], { timeout: 1500 });
      assert.equal(typeof ping.id, 'string');
      client.send({ type: 'pong', id: ping.id });
    }
    await delay(40);
    assert.equal(client.closed, null);

    // Unknown ping ids and malformed pongs are ignored without crashing.
    client.send({ type: 'pong', id: 'unknown-ping-id' });
    client.send({ type: 'pong' });
    client.send({ type: 'pong', id: 42 });
    const pingCount = client.messages.filter((m) => m.type === 'ping').length;
    const nextPing = await waitFor(() => client.messages.filter((m) => m.type === 'ping')[pingCount], { timeout: 1500 });
    client.send({ type: 'pong', id: nextPing.id });
    await delay(40);
    assert.equal(client.closed, null);

    // Stop answering: closed with 4009 within about two intervals.
    const closed = await client.waitClosed(1000);
    assert.equal(closed.code, 4009);
    assert.equal(closed.reason, 'heartbeat_timeout');
  } finally {
    client.socket.close();
    await world.stop();
  }
});

test('heartbeatMs 0 disables heartbeats', async () => {
  const { world, url } = await startGateway({ heartbeatMs: 0 });
  const client = await connectRaw(url, { hello: helloAlpha([]) });
  try {
    await client.waitForMessage((m) => m.type === 'welcome');
    await delay(150);
    assert.equal(client.messages.some((m) => m.type === 'ping'), false);
    assert.equal(client.closed, null);
  } finally {
    client.socket.close();
    await world.stop();
  }
});

test('auditLog records catalog snapshots and denials in a bounded ring', async () => {
  const { world, url } = await startGateway();
  const alpha = await connectRaw(url, { hello: helloAlpha([SLOW_TOOL]) });
  const beta = await connectRaw(url, {
    hello: { type: 'hello', protocol: 1, clientId: 'beta', token: 'beta-token', tools: [{ name: 'sneaky', description: 'x', parameters: { type: 'object' } }] },
  });
  const gamma = await connectRaw(url, {
    hello: { type: 'hello', protocol: 1, clientId: 'gamma', token: 'gamma-token', tools: [{ name: 'hush', description: 'x', parameters: { type: 'object' } }] },
  });
  try {
    await alpha.waitForMessage((m) => m.type === 'welcome');
    await beta.waitForMessage((m) => m.type === 'welcome');
    await gamma.waitForMessage((m) => m.type === 'welcome');

    assert.deepEqual(world.tools().map((tool) => tool.name), ['rw_alpha_slow', 'rw_gamma_hush']);
    let log = world.auditLog();
    const catalog = log.filter((entry) => entry.kind === 'catalog').at(-1);
    assert.ok(catalog);
    assert.equal(typeof catalog.at, 'string');
    assert.deepEqual(catalog.tools, ['rw_alpha_slow', 'rw_gamma_hush']);
    assert.deepEqual(catalog.clients.find((client) => client.clientId === 'alpha'), {
      clientId: 'alpha',
      scopes: ['tools', 'event.push', 'event.read'],
      tools: ['slow'],
    });
    // beta lacks the tools scope: its declared tool is ignored and the attempt is audited.
    assert.deepEqual(catalog.clients.find((client) => client.clientId === 'beta'), {
      clientId: 'beta',
      scopes: ['event.read'],
      tools: [],
    });
    assert.deepEqual(catalog.clients.find((client) => client.clientId === 'gamma'), {
      clientId: 'gamma',
      scopes: ['tools'],
      tools: ['hush'],
    });
    assert.ok(!log.some((entry) => (
      entry.kind === 'denied' && entry.clientId === 'gamma' && entry.action === 'hello.tools'
    )));
    assert.ok(log.some((entry) => (
      entry.kind === 'denied' && entry.clientId === 'beta' && entry.action === 'hello.tools' && entry.requiredScope === 'tools'
    )));

    // Scope denials on push_event/subscribe append denied entries without changing behavior.
    beta.send({ type: 'push_event', id: 'd1', event: { type: 'remote.x', text: 'no' } });
    const deniedPush = await beta.waitForMessage((m) => m.type === 'ack' && m.id === 'd1');
    assert.equal(deniedPush.ok, false);
    assert.equal(deniedPush.code, 'forbidden');
    gamma.send({ type: 'subscribe', id: 'd2', cursor: 0 });
    const deniedSub = await gamma.waitForMessage((m) => m.type === 'ack' && m.id === 'd2');
    assert.equal(deniedSub.ok, false);
    assert.equal(deniedSub.code, 'forbidden');
    log = world.auditLog();
    assert.ok(log.some((entry) => (
      entry.kind === 'denied' && entry.clientId === 'beta' && entry.action === 'push_event' && entry.requiredScope === 'event.push'
    )));
    assert.ok(log.some((entry) => (
      entry.kind === 'denied' && entry.clientId === 'gamma' && entry.action === 'subscribe' && entry.requiredScope === 'event.read'
    )));

    // webUi carries a small last-audit badge; auditLog returns defensive copies.
    const badge = world.webUi('en').badges.find((item) => item.label === 'Audit');
    assert.ok(badge);
    assert.match(String(badge.value), /denied/);
    const copy = world.auditLog();
    copy.find((entry) => entry.kind === 'catalog').tools.push('mutated');
    assert.equal(world.auditLog().find((entry) => entry.kind === 'catalog').tools.includes('mutated'), false);

    // Catalog changes after a client disconnects produce a new catalog snapshot.
    alpha.socket.close();
    await alpha.waitClosed();
    await waitFor(() => !world.records.has('alpha'));
    const catalogCount = world.auditLog().filter((entry) => entry.kind === 'catalog').length;
    assert.deepEqual(world.tools().map((tool) => tool.name), ['rw_gamma_hush']);
    const after = world.auditLog().filter((entry) => entry.kind === 'catalog');
    assert.equal(after.length, catalogCount + 1);
    assert.deepEqual(after.at(-1).tools, ['rw_gamma_hush']);
    assert.deepEqual(after.at(-1).clients.map((client) => client.clientId).sort(), ['beta', 'gamma']);

    // Ring is bounded at 200 entries (oldest evicted).
    for (let index = 0; index < 250; index += 1) world.tools();
    assert.equal(world.auditLog().length, 200);
    assert.equal(world.tools().some((tool) => /audit/i.test(tool.name)), false);
  } finally {
    alpha.socket.close();
    beta.socket.close();
    gamma.socket.close();
    await world.stop();
  }
});

test('push_event idempotencyKey dedupes successful pushes per client, survives reconnect, and never caches failures', async () => {
  const { world, host, url } = await startGateway();
  const hello = helloAlpha([]);
  const alpha = await connectRaw(url, { hello });
  const beta = await connectRaw(url, {
    hello: { type: 'hello', protocol: 1, clientId: 'beta', token: 'beta-token', tools: [] },
  });
  let alpha2;
  try {
    await alpha.waitForMessage((m) => m.type === 'welcome');
    await beta.waitForMessage((m) => m.type === 'welcome');

    alpha.send({ type: 'push_event', id: 'k1', idempotencyKey: 'key-1', event: { type: 'remote.ping', text: 'first' } });
    const ack1 = await alpha.waitForMessage((m) => m.type === 'ack' && m.id === 'k1');
    assert.equal(ack1.ok, true);
    assert.equal(ack1.cursor, 1);
    alpha.send({ type: 'push_event', id: 'k2', idempotencyKey: 'key-1', event: { type: 'remote.ping', text: 'first' } });
    const ack2 = await alpha.waitForMessage((m) => m.type === 'ack' && m.id === 'k2');
    assert.equal(ack2.ok, true);
    assert.equal(ack2.cursor, 1);
    assert.equal(host.events.length, 1);

    // Different key pushes again.
    alpha.send({ type: 'push_event', id: 'k3', idempotencyKey: 'key-2', event: { type: 'remote.ping', text: 'second' } });
    const ack3 = await alpha.waitForMessage((m) => m.type === 'ack' && m.id === 'k3');
    assert.equal(ack3.ok, true);
    assert.equal(ack3.cursor, 2);
    assert.equal(host.events.length, 2);

    // Denied and invalid pushes are not cached.
    beta.send({ type: 'push_event', id: 'k4', idempotencyKey: 'beta-key', event: { type: 'remote.ping', text: 'denied' } });
    const ack4 = await beta.waitForMessage((m) => m.type === 'ack' && m.id === 'k4');
    assert.equal(ack4.ok, false);
    assert.equal(ack4.code, 'forbidden');
    alpha.send({ type: 'push_event', id: 'k5', idempotencyKey: 'key-reuse', event: { type: 'other.bad', text: 'bad prefix' } });
    const ack5 = await alpha.waitForMessage((m) => m.type === 'ack' && m.id === 'k5');
    assert.equal(ack5.ok, false);
    assert.equal(ack5.code, 'bad_message');
    assert.equal(host.events.length, 2);
    alpha.send({ type: 'push_event', id: 'k6', idempotencyKey: 'key-reuse', event: { type: 'remote.ping', text: 'now valid' } });
    const ack6 = await alpha.waitForMessage((m) => m.type === 'ack' && m.id === 'k6');
    assert.equal(ack6.ok, true);
    assert.equal(ack6.cursor, 3);
    assert.equal(host.events.length, 3);

    // A failed host push is not cached; retrying the same key succeeds.
    const realPush = host.pushEvent;
    let failOnce = true;
    host.pushEvent = async (event) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('host down');
      }
      return realPush(event);
    };
    alpha.send({ type: 'push_event', id: 'k7', idempotencyKey: 'key-host', event: { type: 'remote.ping', text: 'retry me' } });
    const ack7 = await alpha.waitForMessage((m) => m.type === 'ack' && m.id === 'k7');
    assert.equal(ack7.ok, false);
    assert.equal(ack7.code, 'failed');
    assert.equal(host.events.length, 3);
    alpha.send({ type: 'push_event', id: 'k8', idempotencyKey: 'key-host', event: { type: 'remote.ping', text: 'retry me' } });
    const ack8 = await alpha.waitForMessage((m) => m.type === 'ack' && m.id === 'k8');
    assert.equal(ack8.ok, true);
    assert.equal(ack8.cursor, 4);
    assert.equal(host.events.length, 4);
    host.pushEvent = realPush;

    // Cache is per clientId and survives a reconnect.
    alpha2 = await connectRaw(url, { hello });
    await alpha2.waitForMessage((m) => m.type === 'welcome');
    alpha2.send({ type: 'push_event', id: 'k9', idempotencyKey: 'key-1', event: { type: 'remote.ping', text: 'first' } });
    const ack9 = await alpha2.waitForMessage((m) => m.type === 'ack' && m.id === 'k9');
    assert.equal(ack9.ok, true);
    assert.equal(ack9.cursor, 1);
    assert.equal(host.events.length, 4);

    // Invalid key shapes are rejected.
    alpha2.send({ type: 'push_event', id: 'k10', idempotencyKey: '', event: { type: 'remote.ping', text: 'x' } });
    const ack10 = await alpha2.waitForMessage((m) => m.type === 'ack' && m.id === 'k10');
    assert.equal(ack10.ok, false);
    assert.equal(ack10.code, 'bad_message');
    alpha2.send({ type: 'push_event', id: 'k11', idempotencyKey: 'x'.repeat(121), event: { type: 'remote.ping', text: 'x' } });
    const ack11 = await alpha2.waitForMessage((m) => m.type === 'ack' && m.id === 'k11');
    assert.equal(ack11.ok, false);
    assert.equal(ack11.code, 'bad_message');
    assert.equal(host.events.length, 4);
  } finally {
    alpha.socket.close();
    beta.socket.close();
    alpha2?.socket.close();
    await world.stop();
  }
});
