import test from 'node:test';
import assert from 'node:assert/strict';
import { DeviceHub } from '../src/hub.js';
import { CLOSE } from '../src/protocol.js';
import { connect, lastFrame, receive, SimulatedSocket } from './support/socket.mjs';

const readAction = { tool: 'read.status', args: {}, target: 'simulator', risk: 'read', summary: 'Read simulated status' };
const writeAction = { tool: 'set.led', args: { enabled: true }, target: 'simulator', risk: 'write', summary: 'Set simulated LED' };

function createHub(t, options = {}) {
  const hub = new DeviceHub(options);
  t.after(() => hub.close());
  return hub;
}

test('public hub rejects frame budgets outside the portable protocol contract', (t) => {
  for (const maxFrameBytes of [0, 255, 4097, 8192, NaN, 2.5]) {
    assert.throws(() => new DeviceHub({ settings: { maxFrameBytes } }), /maxFrameBytes/);
  }
  for (const maxFrameBytes of [256, 4096]) {
    assert.equal(createHub(t, { settings: { maxFrameBytes } }).settings.maxFrameBytes, maxFrameBytes);
  }
});

async function confirm(hub, connection, action, choice = 1, id = 'confirm1') {
  const result = hub.requestConfirm({ action });
  const frame = lastFrame(connection.socket, 'confirm');
  assert.ok(frame, 'approval request reaches its origin device');
  await receive(connection, { type: 'confirm', id, requestId: frame.requestId, choice });
  return result;
}

test('business before hello and incompatible versions close without delivering business', async (t) => {
  let delivered = 0;
  const hub = createHub(t, { pushUserMessage: async () => { delivered += 1; } });
  const socket = new SimulatedSocket();
  const session = hub.attach(socket);
  socket.receive({ type: 'message', id: 'm1', text: 'premature' });
  await session.chain;
  assert.equal(socket.closeCode, CLOSE.badHello);
  assert.equal(delivered, 0);

  const future = new SimulatedSocket();
  const futureSession = hub.attach(future);
  future.receive({ type: 'hello', v: 2, futureField: true });
  await futureSession.chain;
  assert.equal(lastFrame(future, 'error').code, 'protocol_version');
  assert.equal(future.closeCode, CLOSE.protocolVersion);
});

test('portable hub has neutral defaults and fails closed without a brain message handler', async (t) => {
  const hub = createHub(t);
  const connection = await connect(hub);
  assert.equal(lastFrame(connection.socket, 'welcome').server, 'absolute-solver-core');
  assert.equal(connection.session.snapshot().simulated, true);
  assert.equal(hub.state().asr.enabled, false);
  assert.equal(hub.state().tts.enabled, false);
  await receive(connection, { type: 'message', id: 'm1', text: 'deliver me' });
  assert.equal(lastFrame(connection.socket, 'ack').ok, false);
});

test('each connection processes async messages in order and returns the original ack for duplicate ids', async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const hub = createHub(t, {
    pushUserMessage: async ({ msgId }) => {
      calls.push(msgId);
      if (msgId === 'first') { entered.resolve(); await release.promise; }
      return { cursor: calls.length };
    },
  });
  const connection = await connect(hub);
  connection.socket.receive({ type: 'message', id: 'first', text: 'one' });
  await entered.promise;
  connection.socket.receive({ type: 'message', id: 'second', text: 'two' });
  connection.socket.receive({ type: 'message', id: 'first', text: 'duplicate with different body' });
  assert.deepEqual(calls, ['first']);
  release.resolve();
  await connection.session.chain;
  assert.deepEqual(calls, ['first', 'second']);
  const acks = connection.socket.sent.filter((frame) => frame.type === 'ack');
  assert.deepEqual(acks.map((frame) => [frame.id, frame.cursor]), [['first', 1], ['second', 2], ['first', 1]]);
  assert.deepEqual(acks[0], acks[2]);
});

test('idempotency spans reconnects while different device identities stay independent', async (t) => {
  let delivered = 0;
  const hub = createHub(t, { pushUserMessage: async () => ({ cursor: ++delivered }) });
  const first = await connect(hub, { deviceId: 'same-device' });
  await receive(first, { type: 'message', id: 'm1', text: 'first' });
  const reconnected = await connect(hub, { deviceId: 'same-device' });
  assert.equal(first.socket.closeCode, CLOSE.replaced);
  await receive(reconnected, { type: 'message', id: 'm1', text: 'retry' });
  assert.equal(lastFrame(reconnected.socket, 'ack').cursor, 1);
  hub.streamPhase({ state: 'idle' });
  const other = await connect(hub, { deviceId: 'different-device' });
  await receive(other, { type: 'message', id: 'm1', text: 'independent' });
  assert.equal(delivered, 2);
});

test('an identical idle phase still releases a newly claimed conversation', async (t) => {
  const hub = createHub(t, { pushUserMessage: async () => ({ cursor: 1 }) });
  const first = await connect(hub, { deviceId: 'first' });
  const second = await connect(hub, { deviceId: 'second' });
  const phase = { state: 'idle', enteredAt: '2026-12-01T00:00:00.000Z' };
  hub.streamPhase(phase);
  await receive(first, { type: 'message', id: 'a1', text: 'one' });
  hub.streamPhase(phase);
  await receive(second, { type: 'message', id: 'b1', text: 'two' });
  assert.equal(lastFrame(second.socket, 'ack').ok, true);
});

test('one active conversation rejects another device until idle and pins output to its connection', async (t) => {
  let delivered = 0;
  const hub = createHub(t, { pushUserMessage: async () => ({ cursor: ++delivered }) });
  const first = await connect(hub, { deviceId: 'first' });
  const second = await connect(hub, { deviceId: 'new-kind', deviceKind: 'brand-new-type', caps: ['text'] });
  await receive(first, { type: 'message', id: 'a1', text: 'start' });
  await receive(second, { type: 'message', id: 'b1', text: 'competing' });
  assert.equal(lastFrame(second.socket, 'ack').error, 'conversation_busy');
  assert.equal(delivered, 1);
  hub.streamDelta('only first');
  assert.equal(lastFrame(first.socket, 'delta').text, 'only first');
  assert.equal(lastFrame(second.socket, 'delta'), undefined);
  hub.streamRoundEnd();
  assert.equal(hub.conversationActive, true);
  const replacement = await connect(hub, { deviceId: 'first' });
  assert.equal(hub.streamDelta('old connection output'), 0);
  assert.equal(lastFrame(replacement.socket, 'delta'), undefined);
  hub.streamPhase({ state: 'idle' });
  await receive(second, { type: 'message', id: 'b2', text: 'now allowed' });
  assert.equal(lastFrame(second.socket, 'ack').ok, true);
  hub.streamDelta('new device reply');
  assert.equal(lastFrame(second.socket, 'delta').text, 'new device reply');
  assert.equal(delivered, 2);
});

test('unsolicited action result from a closed connection cannot settle the replacement connection', async (t) => {
  const hub = createHub(t);
  const first = await connect(hub, { deviceId: 'same' });
  hub.setOrigin(first.session);
  await receive(first, { type: 'action_result', correlationId: 'cached', ok: true, readback: { old: true } });
  const second = await connect(hub, { deviceId: 'same' });
  hub.setOrigin(second.session);
  const pending = hub.awaitActionResult('cached');
  hub.handleActionResult(first.session, { correlationId: 'cached', ok: true, readback: { spoofed: true } });
  assert.equal(hub.pendingActions.size, 1);
  await receive(second, { type: 'action_result', correlationId: 'cached', ok: true, readback: { current: true } });
  assert.deepEqual((await pending).readback, { current: true });
});

test('delta stays with its origin and respects the recipient byte budget without losing text', async (t) => {
  const hub = createHub(t);
  const origin = await connect(hub, { deviceId: 'origin', maxFrameBytes: 256 });
  const observer = await connect(hub, { deviceId: 'observer' });
  hub.setOrigin(origin.session);
  const text = '中文🧠\\\"\n'.repeat(300);
  assert.equal(hub.streamDelta(text), 1);
  const deltas = origin.socket.sent.filter((frame) => frame.t === 'delta');
  assert.ok(deltas.length > 1);
  assert.equal(deltas.map((frame) => frame.text).join(''), text);
  assert.ok(deltas.every((frame) => Buffer.byteLength(JSON.stringify(frame)) <= 256));
  assert.equal(observer.socket.sent.some((frame) => frame.t === 'delta'), false);
});

test('approval binds the action, server nonce and expiry and can be consumed only once', async (t) => {
  const hub = createHub(t);
  const connection = await connect(hub);
  hub.setOrigin(connection.session);
  const approved = await confirm(hub, connection, writeAction);
  assert.equal(approved.decision, 'allow_once');
  assert.equal(hub.consumeApproval({ ...approved, action: { ...writeAction, args: { enabled: false } } }).ok, false);
  assert.equal(hub.consumeApproval({ ...approved, nonce: 'fabricated' }).ok, false);
  assert.equal(hub.consumeApproval({ ...approved, expiresAt: new Date(Date.parse(approved.expiresAt) + 60_000).toISOString() }).ok, false);
  assert.equal(hub.consumeApproval(approved).ok, true);
  assert.equal(hub.consumeApproval(approved).error, 'nonce_replayed');
});

test('expired approvals cannot be revived with a caller-supplied later expiry', async (t) => {
  const hub = createHub(t);
  const connection = await connect(hub);
  hub.setOrigin(connection.session);
  const approved = await confirm(hub, connection, writeAction);
  const expiredTime = Date.parse(approved.expiresAt) + 1;
  t.mock.method(Date, 'now', () => expiredTime);
  assert.equal(hub.consumeApproval(approved).ok, false);
  assert.equal(hub.consumeApproval({ ...approved, expiresAt: new Date(expiredTime + 60_000).toISOString() }).ok, false);
});

test('unknown tools cannot obtain remembered approval by claiming read risk', async (t) => {
  const hub = createHub(t);
  const connection = await connect(hub);
  hub.setOrigin(connection.session);
  const pending = hub.requestConfirm({ action: { ...readAction, tool: 'shell' } });
  const frame = lastFrame(connection.socket, 'confirm');
  assert.deepEqual(frame.options.map((option) => option.key), ['1', '2']);
  await receive(connection, { type: 'confirm', id: 'invalid', requestId: frame.requestId, choice: 4 });
  assert.equal(lastFrame(connection.socket, 'ack').ok, false);
  assert.equal(hub.pendingConfirms.size, 1);
  await receive(connection, { type: 'confirm', id: 'deny', requestId: frame.requestId, choice: 2 });
  const denied = await pending;
  assert.equal(denied.decision, 'deny');
  assert.equal(hub.consumeApproval(denied).ok, false);
});

test('remembered read approval still requires a fresh server-issued single-use nonce', async (t) => {
  const hub = createHub(t);
  const connection = await connect(hub);
  hub.setOrigin(connection.session);
  const first = await confirm(hub, connection, readAction, 3);
  assert.equal(first.decision, 'allow_session');
  assert.equal(hub.consumeApproval(first).ok, true);
  const second = await hub.requestConfirm({ action: readAction });
  assert.equal(second.remembered, true);
  assert.notEqual(second.nonce, first.nonce);
  assert.equal(hub.consumeApproval({ ...second, nonce: 'invented' }).ok, false);
  assert.equal(hub.consumeApproval(second).ok, true);
  assert.equal(hub.consumeApproval(second).ok, false);
});

test('approval from another device is ignored, and losing the origin denies the pending request', async (t) => {
  const hub = createHub(t);
  const origin = await connect(hub, { deviceId: 'origin' });
  const other = await connect(hub, { deviceId: 'other' });
  hub.setOrigin(origin.session);
  const pending = hub.requestConfirm({ action: writeAction });
  const frame = lastFrame(origin.socket, 'confirm');
  await receive(other, { type: 'confirm', id: 'intruder', requestId: frame.requestId, choice: 1 });
  assert.equal(lastFrame(other.socket, 'ack').ok, false);
  assert.equal(hub.pendingConfirms.size, 1);
  origin.session.close();
  const denied = await pending;
  assert.equal(denied.decision, 'deny');
  assert.equal(denied.reason, 'device_offline');
  assert.equal(hub.consumeApproval(denied).ok, false);
});

test('notice delivery requires a receipt from the selected device', async (t) => {
  const facts = [];
  const hub = createHub(t, { fact: (type, data) => facts.push({ type, data }) });
  const origin = await connect(hub, { deviceId: 'origin' });
  const other = await connect(hub, { deviceId: 'other' });
  hub.setOrigin(origin.session);
  const pending = hub.notify({ id: 'notice1', text: 'Simulated notice' });
  assert.ok(lastFrame(origin.socket, 'notice'));
  assert.equal(lastFrame(other.socket, 'notice'), undefined);
  await receive(other, { type: 'notice_ack', id: 'notice1', displayedAt: Date.now() });
  assert.equal(hub.pendingNotices.get('notice1').acked.size, 0);
  await receive(origin, { type: 'notice_ack', id: 'notice1', displayedAt: Date.now() });
  const result = await pending;
  assert.equal(result.sent, 1);
  assert.equal(result.acked, 1);
  assert.equal(result.timedOut, 0);
  assert.deepEqual(result.devices, [{ deviceId: 'origin', acked: true, simulated: true }]);
  assert.deepEqual(facts.findLast((fact) => fact.type === 'notice.result').data.devices, result.devices);
});

test('missing notice receipt never becomes acknowledged merely because a device disconnects', async (t) => {
  const hub = createHub(t);
  const origin = await connect(hub);
  hub.setOrigin(origin.session);
  const pending = hub.notify({ id: 'notice1', text: 'Unacknowledged' });
  origin.session.close();
  const result = await pending;
  assert.equal(result.sent, 1);
  assert.equal(result.acked, 0);
  assert.equal(result.timedOut, 1);
});

test('action receipts are bound to both correlation id and reporting device', async (t) => {
  const facts = [];
  const hub = createHub(t, { fact: (type, data) => facts.push({ type, data }) });
  const origin = await connect(hub, { deviceId: 'origin' });
  const other = await connect(hub, { deviceId: 'other' });
  hub.setOrigin(origin.session);
  const pending = hub.awaitActionResult('action1');
  await receive(other, { type: 'action_result', correlationId: 'action1', ok: true, readback: { spoofed: true } });
  assert.equal(hub.pendingActions.size, 1);
  await receive(origin, { type: 'action_result', correlationId: 'action1', ok: true, readback: { led: true } });
  const result = await pending;
  assert.equal(result.deviceId, 'origin');
  assert.equal(result.simulated, true);
  assert.deepEqual(result.readback, { led: true });
  assert.equal(facts.findLast((fact) => fact.type === 'action.result').data.simulated, true);
  await receive(other, { type: 'action_result', correlationId: 'action1', ok: false, readback: { spoofed: true } });
  assert.deepEqual((await hub.awaitActionResult('action1')).readback, { led: true });
});

test('speech results and facts retain the target device simulation marker', async (t) => {
  const facts = [];
  const hub = createHub(t, {
    tts: { enabled: true, synthesize: async () => Buffer.alloc(320) },
    fact: (type, data) => facts.push({ type, data }),
  });
  const connection = await connect(hub, { caps: ['text', 'audio'] });
  hub.setOrigin(connection.session);

  const pending = hub.speak('hello');
  await new Promise((resolve) => setImmediate(resolve));
  const end = lastFrame(connection.socket, 'audio_end');
  assert.ok(end);
  const startedAt = Date.now();
  await receive(connection, { type: 'playback_ack', id: end.id, startedAt, finishedAt: startedAt, bytes: 320 });

  const result = await pending;
  assert.equal(result.acked, true);
  assert.equal(result.simulated, true);
  assert.equal(facts.findLast((fact) => fact.type === 'audio.playback_ack').data.simulated, true);
  assert.equal(facts.findLast((fact) => fact.type === 'audio.down').data.simulated, true);
});

test('recording enforces speaker exclusion, PCM16 alignment and bounded audio windows', async (t) => {
  const hub = createHub(t, { settings: { audioMaxSeconds: 1 }, asr: { enabled: true } });
  const connection = await connect(hub, { caps: ['text', 'audio'] });
  hub.speakerBusy = true;
  assert.equal(connection.session.beginRecording().error, 'speaker_busy');
  hub.speakerBusy = false;
  assert.equal(connection.session.beginRecording().ok, true);
  assert.equal(connection.session.appendRecording(Buffer.alloc(3)).ok, false);
  assert.equal(connection.session.appendRecording(Buffer.alloc(32000)).ok, true);
  assert.equal(connection.session.appendRecording(Buffer.alloc(2)).ok, false);
  assert.equal(connection.session.recording, null);
});

test('outbound PCM honors a smaller negotiated binary frame budget exactly', async (t) => {
  const hub = createHub(t);
  const connection = await connect(hub, { caps: ['text', 'audio'], maxFrameBytes: 256 });
  const pcm = Buffer.from(Array.from({ length: 3200 }, (_, i) => i % 256));
  assert.equal((await connection.session.sendAudio(pcm, { id: 'audio1' })).ok, true);
  const chunks = connection.socket.sent.filter(Buffer.isBuffer);
  assert.ok(chunks.every((chunk) => chunk.length <= 256 && chunk.length % 2 === 0));
  assert.deepEqual(Buffer.concat(chunks), pcm);
  assert.equal(lastFrame(connection.socket, 'audio_end').id, 'audio1');
});

test('hello deadline and missed heartbeat budget close stalled simulated connections', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const hub = createHub(t);
  const stalled = new SimulatedSocket();
  hub.attach(stalled);
  t.mock.timers.tick(hub.settings.helloTimeoutMs);
  assert.equal(stalled.closeCode, CLOSE.helloTimeout);

  const connection = await connect(hub);
  connection.socket.ping = () => {};
  t.mock.timers.tick(hub.settings.heartbeatMs * hub.settings.heartbeatMaxMissed);
  assert.equal(connection.socket.closeCode, null);
  t.mock.timers.tick(hub.settings.heartbeatMs);
  assert.equal(connection.socket.closeCode, CLOSE.heartbeatTimeout);
});
