#!/usr/bin/env node
/** Runs only against installed packages; check-core-package.mjs copies this into an isolated project. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import definition from 'cortico-world-absolute-solver';

const evidence = { simulated: true, physical: false, physicalAcceptance: 'not_run' };
const directory = new URL('./node_modules/cortico-world-absolute-solver/', import.meta.url);
const worldEntry = import.meta.resolve('cortico-world-absolute-solver');
const worldRequire = createRequire(worldEntry);
const installedRoot = await realpath(fileURLToPath(new URL('./node_modules/', import.meta.url)));
for (const specifier of ['absolute-solver-core', 'absolute-solver-board', 'ws']) {
  const resolved = await realpath(worldRequire.resolve(specifier));
  const expected = await realpath(fileURLToPath(new URL(`./node_modules/${specifier}/`, import.meta.url)));
  assert.ok(resolved.startsWith(expected), `${specifier} must resolve from the external archive installation`);
  assert.ok(resolved.startsWith(installedRoot));
}
const metadata = JSON.parse(await readFile(new URL('package.json', directory), 'utf8'));
assert.equal(metadata.name, 'cortico-world-absolute-solver');
assert.equal(metadata.cortico.kind, 'world');
assert.equal(metadata.cortico.api, 6);
for (const subpath of Object.keys(metadata.exports)) {
  const specifier = subpath === '.' ? metadata.name : metadata.name + subpath.slice(1);
  const resolved = await realpath(fileURLToPath(import.meta.resolve(specifier)));
  assert.ok(resolved.startsWith(await realpath(fileURLToPath(directory))), `${specifier} must be included in the world archive`);
  await import(specifier, subpath === './package.json' ? { with: { type: 'json' } } : {});
}

class Peer {
  constructor(url) {
    this.frames = [];
    this.waiters = new Set();
    this.socket = new WebSocket(url);
    this.socket.on('message', (raw, binary) => {
      assert.equal(binary, false, 'the smoke protocol uses JSON text frames');
      const frame = JSON.parse(raw.toString('utf8'));
      this.frames.push({ frame, bytes: raw.length, consumed: false });
      for (const wake of [...this.waiters]) wake();
    });
    this.socket.on('error', () => {});
  }

  async open() {
    if (this.socket.readyState !== WebSocket.OPEN) await once(this.socket, 'open', { signal: AbortSignal.timeout(5000) });
  }

  send(frame) { this.socket.send(JSON.stringify(frame)); }

  next(type, predicate = () => true) {
    return new Promise((resolve, reject) => {
      let timer;
      const check = () => {
        const entry = this.frames.find(({ frame, consumed }) => !consumed && (frame.type === type || frame.t === type) && predicate(frame));
        if (!entry) return;
        entry.consumed = true;
        clearTimeout(timer);
        this.waiters.delete(check);
        resolve(entry.frame);
      };
      timer = setTimeout(() => {
        this.waiters.delete(check);
        reject(new Error(`Timed out waiting for ${type}`));
      }, 5000);
      this.waiters.add(check);
      check();
    });
  }
}

const deliveries = [];
const logs = [];
const token = 'smoke-only-device-secret';
const until = async (predicate, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return predicate();
};
const cfg = {
  ...definition.defaults(), profile: 'cardputer', bind: '127.0.0.1', port: 0, token,
  directoryUrl: '', eventLogPath: '', noticeAckTimeoutMs: 1000,
};
await definition.preflight({ cfg });
const world = await definition.create({ cfg, dataDir: fileURLToPath(new URL('./world-data/', import.meta.url)), secret: () => '' });
assert.equal(world.id, 'absolute-solver');
const log = Object.fromEntries(['trace', 'debug', 'info', 'warn', 'error'].map(level => [level, (...args) => logs.push({ level, args })]));
let peer;
let hub;
let server;
try {
  await world.start({ log, pushEvent: async (event, options) => {
    deliveries.push({ event, options });
    return { cursor: deliveries.length };
  } });
  hub = world.hub;
  server = world.server;
  assert.ok(hub, 'the world must own a hub');
  assert.ok(world.serverPort > 0, 'the world must own a listening transport');
  assert.equal(world.outputTap(), undefined, 'no output tap before a device initiates a turn');
  peer = new Peer(`ws://127.0.0.1:${world.serverPort}`);
  await peer.open();
  peer.send({ type: 'hello', v: 1, token, deviceId: 'pack-simulated', fw: 'pack-smoke', maxFrameBytes: 1024, simulated: true });
  const welcome = await peer.next('welcome');
  assert.equal(welcome.server, 'cortico-world-cardputer', 'the Cardputer profile must preserve firmware welcome compatibility');
  const ready = hub.state().devices.find(device => device.deviceId === 'pack-simulated');
  assert.equal(ready.deviceKind, 'cardputer');
  assert.deepEqual(ready.caps, ['text', 'display']);
  assert.equal(ready.simulated, true);
  console.log(JSON.stringify({ step: 'hello', profile: 'cardputer', legacyDefaults: true, ...evidence }));

  const message = { type: 'message', id: 'pack-message', text: '通过 world 传入的模拟消息 👋' };
  peer.send(message);
  const ack = await peer.next('ack', frame => frame.id === message.id);
  assert.equal(ack.ok, true);
  assert.equal(ack.cursor, 1);
  peer.send(message);
  assert.deepEqual(await peer.next('ack', frame => frame.id === message.id), ack);
  assert.equal(deliveries.length, 1, 'duplicate messages must not reach Coo twice');
  assert.equal(deliveries[0].event.text, message.text);
  assert.equal(deliveries[0].event.source, 'absolute-solver');
  assert.equal(deliveries[0].options.trigger, 'interrupt');
  console.log(JSON.stringify({ step: 'message', deliveries: 1, duplicateDeliveries: 0, ...evidence }));

  const tap = world.outputTap();
  assert.equal(typeof tap?.onEvent, 'function');
  const reply = '通过 Coo 输出旁路返回的流式中文 👋\n'.repeat(45);
  tap.onEvent({ type: 'response.output_text.delta', delta: reply });
  let reconstructed = '';
  while (reconstructed.length < reply.length) reconstructed += (await peer.next('delta')).text;
  assert.equal(reconstructed, reply);
  world.onRunPhase({ state: 'thinking', round: 1, running: [] });
  assert.equal((await peer.next('phase')).state, 'thinking');
  tap.onRoundEnd();
  await peer.next('round_end');
  assert.ok(peer.frames.every(entry => entry.bytes <= 1024), 'all server frames must respect the negotiated budget');
  console.log(JSON.stringify({ step: 'delta', reconstructed: true, outputTap: true, onRunPhase: true, ...evidence }));

  const tool = name => {
    const found = world.tools().find(item => item.name === name);
    assert.equal(typeof found?.handler, 'function', `${name} is exposed by the world`);
    return found;
  };
   assert.equal(world.tools().some(item => item.name.includes('confirm') || item.name.startsWith('solver_device_')), false);
   assert.equal(world.tools().some(item => ['robot_status', 'task_status', 'task_cancel', 'robot_move_head'].includes(item.name)), false);
   const motion = JSON.parse(await tool('robot_play_motion').handler({ name: 'look_left_and_center' }, { callId: 'pack-motion' }));
   assert.equal(motion.accepted, true);
   assert.equal(motion.state, 'accepted');
   assert.equal(motion.simulated, true);
   assert.ok(motion.taskId);
   assert.equal('completed' in motion, false);
   assert.equal('evidence' in motion, false);
   const ownEvents = () => deliveries.filter(item => item.event.type === 'absolute-solver.robot-event' && item.event.meta.taskId === motion.taskId);
   assert.equal(await until(() => ownEvents().some(item => item.event.meta.transition === 'completed')), true, 'completed must arrive as a semantic event');
   assert.deepEqual(ownEvents().map(item => item.event.meta.transition), ['started', 'completed']);
   assert.equal(ownEvents().every(item => item.event.meta.channel === 'robot.semantic' && item.options.trigger === 'piggyback'), true);
   assert.equal(deliveries.some(item => item.event.type === 'absolute-solver.device-result'), false);
   assert.equal(peer.frames.some(({ frame }) => frame.type === 'confirm'), false);
   assert.equal(await until(() => peer.frames.filter(({ frame }) => frame.type === 'notice' && String(frame.text).includes('look_left_and_center')).length >= 2), true, 'machine announcements arrive as separate notices');
   for (let index = 0; index < 2; index++) await peer.next('notice', frame => String(frame.text).includes('look_left_and_center'));
   console.log(JSON.stringify({ step: 'robot_play_motion', state: motion.state, taskId: motion.taskId, events: ownEvents().map(item => item.event.meta.transition), announcements: 2, noConfirm: true, ...evidence }));

  const notification = tool('solver_notify').handler({ title: '归档验收', text: '模拟设备确认收到通知。' });
  const notice = await peer.next('notice');
  peer.send({ type: 'notice_ack', id: notice.id, displayedAt: Date.now() });
  const receiptValue = await notification;
  const receipt = typeof receiptValue === 'string' ? JSON.parse(receiptValue) : receiptValue;
  assert.equal(receipt.sent, 1);
  assert.equal(receipt.acked, 1);
  assert.equal(receipt.timedOut, 0);
  const devices = await tool('solver_devices').handler({});
  assert.ok(!JSON.stringify({ devices, logs, frames: peer.frames, ui: world.webUi(), vars: world.envPromptVars() }).includes(token), 'device tokens must not leak into facts, UI, logs or outgoing frames');
  console.log(JSON.stringify({ step: 'receipt', level: 'L2-simulated', sent: receipt.sent, acked: receipt.acked, timedOut: receipt.timedOut, ...evidence }));
} finally {
  try { await world.stop(); } finally { peer?.socket.terminate(); }
}
assert.equal(hub.closed, true, 'world.stop must close its owned hub');
assert.equal(server.address(), null, 'world.stop must close its owned listener');
assert.equal(world.server, null);
await world.stop();
console.log(JSON.stringify({ ok: true, contract: 'world-definition-create-start-websocket', lifecycleClosed: true, registryAvailability: 'not_checked', ...evidence }));
