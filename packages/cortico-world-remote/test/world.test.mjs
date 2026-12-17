import test from 'node:test';
import assert from 'node:assert/strict';
import REMOTE_WORLD from '../src/index.js';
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
  ];
  for (const cfg of badConfigs) {
    assert.throws(() => REMOTE_WORLD.preflight({ cfg }), Error, JSON.stringify(cfg));
  }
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
