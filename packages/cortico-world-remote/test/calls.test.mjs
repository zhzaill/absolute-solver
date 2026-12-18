import test from 'node:test';
import assert from 'node:assert/strict';
import definition from '../src/index.js';
import { connectRaw, createFakeHost, waitFor } from './helpers.mjs';

async function setup(t, callTimeoutMs = 3000) {
  const clients = ['probe', 'other'].map(clientId => ({ clientId, token: `private-${clientId}`, scopes: ['tools'] }));
  const world = definition.create({ cfg: { bind: '127.0.0.1', port: 0, clients, callTimeoutMs, heartbeatMs: 0 } });
  await world.start(createFakeHost());
  t.after(() => world.stop());
  const connect = async (index = 0) => {
    const { clientId, token } = clients[index];
    const client = await connectRaw(world.url, { hello: { type: 'hello', protocol: 1, clientId, token,
      tools: [{ name: 'echo', description: 'private-description', parameters: { type: 'object' } }] } });
    await client.waitForMessage(m => m.type === 'welcome');
    return client;
  };
  const client = await connect();
  const [echo] = world.tools();
  const view = world.webUi();
  const snapshot = async () => (await view.invoke('calls', 'snapshot', [])).calls;
  return { world, client, connect, echo, view, snapshot };
}

const frame = (client, exclude) => client.waitForMessage(m => m.type === 'tool_call' && m.id !== exclude);
const reply = (client, id, fields = {}) => client.send({ type: 'tool_result', id, ok: true, ...fields });
// The server responds to a bad type after processing all previous frames on the same connection.
async function flush(client, tag) {
  client.send({ type: `invalid-${tag}` });
  await client.waitForMessage(m => m.type === 'error' && m.message.endsWith(`invalid-${tag}`));
}

test('read-only audit joins host and wire IDs without leaking payloads, tokens, schemas or duplicate results', async t => {
  const { world, echo, client, view, snapshot } = await setup(t);
  assert.deepEqual(view.panels[0].getMethods, ['snapshot']);
  assert.deepEqual(await view.invoke('calls', 'snapshot'), { version: 1, calls: [] });
  await assert.rejects(view.invoke('calls', 'send'));
  await assert.rejects(view.invoke('other', 'snapshot'));
  const pending = echo.handler({ input: 'private-args' }, { callId: 'host:1', role: 'private-context' });
  const first = await frame(client);
  assert.doesNotMatch(JSON.stringify(first), /host:1|private-context/);
  const [start] = await snapshot();
  assert.equal(start.status, 'pending');
  assert.equal(start.hostCallId, 'host:1');
  assert.equal(start.wireId, first.id);
  assert.equal(start.sends, 1);
  assert.equal(start.endedAt, null);
  reply(client, first.id, { text: 'private-reply', blobs: [{ mime: 'text/plain', dataBase64: 'YWJj', fallbackText: 'private-blob' }] });
  assert.equal((await pending).text, 'private-reply');
  reply(client, first.id, { ok: false, error: 'duplicate' });
  const failed = echo.handler({}, { callId: 'host:1' });
  const second = await frame(client, first.id);
  reply(client, second.id, { ok: false, error: 'private-error' });
  assert.equal((await failed).failed, true);
  const rows = await snapshot();
  assert.deepEqual(rows.map(c => [c.status, c.wireId, c.lateAt]), [['failed', second.id, null], ['succeeded', first.id, null]]);
  assert.ok(rows.every(c => Date.parse(c.endedAt) >= Date.parse(c.at)));
  assert.equal(start.status, 'pending');
  assert.deepEqual(Object.keys(start).sort(), ['at', 'clientId', 'endedAt', 'hostCallId', 'kind', 'lateAt', 'sends', 'status', 'tool', 'wireId']);
  const audit = world.auditLog().filter(e => e.kind === 'call');
  assert.deepEqual(audit, [...rows].reverse());
  assert.doesNotMatch(JSON.stringify([rows, audit]), /private-|YWJj/);
  rows[0].status = audit[1].status = 'forged';
  assert.equal((await snapshot())[0].status, 'failed');
  assert.deepEqual(world.tools().map(t => t.name), ['rw_probe_echo']);
});

test('one call across a replacement connection; shutdown is distinct from a client failure', async t => {
  const { world, echo, client, connect, snapshot } = await setup(t);
  const pending = echo.handler({}, { callId: 'same-id' });
  const first = await frame(client);
  const next = await connect();
  assert.deepEqual(await frame(next), first);
  reply(next, first.id);
  await pending;
  assert.deepEqual((await snapshot()).map(c => [c.hostCallId, c.wireId, c.status, c.sends]), [['same-id', first.id, 'succeeded', 2]]);
  const stopped = echo.handler({});
  await frame(next, first.id);
  await world.stop();
  assert.equal((await stopped).failed, true);
  assert.equal((await snapshot())[0].status, 'shutdown');
  assert.equal((await snapshot())[0].hostCallId, null);
});

for (const status of ['timeout', 'cancelled']) {
  test(`${status}: only the first valid late reply from the original client is annotated; terminal outcome never changes`, async t => {
    const { client, connect, echo, snapshot } = await setup(t, status === 'timeout' ? 150 : 3000);
    const other = await connect(1);
    const controller = new AbortController();
    const result = echo.handler({}, { callId: 'call_123', signal: controller.signal });
    const { id } = await frame(client);
    if (status === 'cancelled') controller.abort();
    assert.equal((await result).failed, true);
    const [end] = await snapshot();
    assert.equal(end.status, status);
    assert.equal(end.lateAt, null);
    reply(other, id);
    await flush(other, 'other');
    reply(client, 'unknown');
    reply(client, id, { ok: 'not-boolean' });
    await flush(client, 'bad');
    assert.deepEqual(await snapshot(), [end]);
    reply(client, id, { text: 'private-late' });
    await flush(client, 'late');
    const [{ lateAt }] = await snapshot();
    assert.ok(Date.parse(lateAt) >= Date.parse(end.endedAt));
    reply(client, id);
    await flush(client, 'duplicate');
    assert.deepEqual(await snapshot(), [{ ...end, lateAt }]);
  });
}

test('unsent calls have no wire ID; unsafe host IDs omitted; directory reads cannot exhaust the bounded call history', async t => {
  const { client, echo, world, snapshot } = await setup(t);
  const signal = AbortSignal.abort();
  for (const callId of ['private-probe', 'bad id', 'x'.repeat(129), { private: 1 }, undefined]) {
    assert.equal((await echo.handler({}, { callId, signal })).failed, true);
  }
  await echo.handler({ n: 1n });
  client.socket.close();
  await waitFor(() => !world.tools().length);
  await echo.handler({});
  const calls = await snapshot();
  assert.deepEqual(calls.map(c => c.status), ['offline', 'invalid_args', ...Array(5).fill('cancelled')]);
  assert.ok(calls.every(c => c.sends === 0 && c.wireId === null && c.hostCallId === null));
  assert.ok(!client.messages.some(m => m.type === 'tool_call'));
  for (let i = 0; i < 60; i++) await echo.handler({}, { callId: `c-${i}` });
  for (let i = 0; i < 220; i++) world.tools();
  assert.equal(world.auditLog().length, 200);
  assert.deepEqual((await snapshot()).map(c => c.hostCallId), Array.from({ length: 48 }, (_, i) => `c-${59 - i}`));
});
