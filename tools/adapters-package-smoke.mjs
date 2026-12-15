#!/usr/bin/env node
/** Executed in an external archive installation by check-core-package.mjs. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import definition from 'cortico-world-absolute-solver';
import { createSimAdapter } from 'cortico-world-absolute-solver/adapters/sim';
import { createKissAdapter } from 'cortico-world-absolute-solver/adapters/kiss';
import cardputer from 'cortico-world-cardputer';

const evidence = { simulated: true, physical: false, physicalAcceptance: 'not_run' };
for (const name of ['cortico-world-cardputer', ...(process.argv.includes('--microduck') ? ['cortico-world-microduck'] : [])]) {
  const entry = await realpath(fileURLToPath(import.meta.resolve(name)));
  const expected = await realpath(fileURLToPath(new URL(`./node_modules/${name}/`, import.meta.url)));
  assert.ok(entry.startsWith(expected), `${name} must load its installed archive`);
  const metadata = JSON.parse(await readFile(new URL(`./node_modules/${name}/package.json`, import.meta.url), 'utf8'));
  for (const group of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const version of Object.values(metadata[group] || {})) assert.doesNotMatch(version, /^(?:file:|link:|workspace:)/);
  }
}

// The old shell must still create its actual cp_* entry points/config/profile.
const legacyCfg = { ...cardputer.defaults(), bind: '127.0.0.1', port: 0, eventLogPath: '' };
cardputer.preflight({ cfg: legacyCfg });
const legacy = cardputer.create({ cfg: legacyCfg });
try {
  await legacy.start({ pushEvent: async () => ({ cursor: 1 }) });
  assert.ok(legacy.tools().some(tool => tool.name === 'cp_devices'));
  assert.equal(legacy.tools().some(tool => tool.name.includes('confirm')), false);
  assert.equal(legacy.profile.id, 'cardputer');
  assert.equal(legacy.configGroup.owner, 'world:cardputer');
} finally { await legacy.stop(); }
console.log(JSON.stringify({ step: 'installed-cardputer-compatibility-shell', ...evidence }));

// Public built-in adapters must also be present in the installed archive.
const simulatedWorld = definition.create({ cfg: { ...definition.defaults(), directoryUrl: '', port: 0, eventLogPath: '' } });
const robotEvents = [];
try {
  await simulatedWorld.registerAdapter(createSimAdapter());
  await simulatedWorld.start({ pushEvent: async event => { robotEvents.push(event); return { cursor: robotEvents.length }; } });
  const tools = simulatedWorld.tools();
  assert.equal(tools.some(tool => tool.name.includes('confirm') || tool.name.startsWith('solver_device_')), false);
  assert.equal(tools.some(tool => ['robot_status', 'task_status', 'task_cancel', 'robot_move_head'].includes(tool.name)), false);
  const motion = tools.find(tool => tool.name === 'robot_play_motion');
  const invoke = () => motion.handler({ name: 'look_left_and_center' }, { callId: 'archive-once' }).then(JSON.parse);
  const [first, duplicate] = await Promise.all([invoke(), invoke()]);
  assert.deepEqual(first, duplicate);
  assert.equal(first.accepted, true); assert.equal(first.state, 'accepted'); assert.equal(first.simulated, true);
  assert.ok(first.taskId); assert.equal('completed' in first, false); assert.equal('evidence' in first, false);
  const ownEvents = () => robotEvents.filter(event => event.type === 'absolute-solver.robot-event' && event.meta.taskId === first.taskId);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !ownEvents().some(event => event.meta.transition === 'completed')) await delay(20);
  assert.deepEqual(ownEvents().map(event => event.meta.transition), ['started', 'completed']);
  assert.equal(ownEvents().every(event => event.meta.channel === 'robot.semantic'), true);
  assert.equal(robotEvents.some(event => event.type === 'absolute-solver.device-result'), false);
  console.log(JSON.stringify({ step: 'installed-sim-robot-intent-and-events', taskId: first.taskId, events: ownEvents().map(event => event.meta.transition), ...evidence }));
} finally { await simulatedWorld.stop(); }

let kissRequests = 0;
const disabledKiss = createKissAdapter({ fetch: async () => { kissRequests++; throw new Error('unexpected request'); } });
try {
  await disabledKiss.start();
  const result = await disabledKiss.dispatch('play_motion', { name: 'look_left_and_center' }, { callId: 'archive-kiss' });
  assert.equal(result.accepted, false); assert.equal(result.reason, 'kiss_physical_disabled');
  assert.equal(kissRequests, 0);
  console.log(JSON.stringify({ step: 'installed-kiss-disabled-without-dispatch', ...evidence }));
} finally { await disabledKiss.close(); }

// A previously unknown device kind uses unchanged strict wire-v1.
const deliveries = [];
const cfg = { ...definition.defaults(), directoryUrl: '', port: 0, eventLogPath: '' };
const world = definition.create({ cfg });
let peer;
try {
  await world.start({ pushEvent: async event => { deliveries.push(event); return { cursor: deliveries.length }; } });
  peer = new WebSocket(`ws://127.0.0.1:${world.serverPort}`);
  const frames = [];
  peer.on('message', raw => frames.push(JSON.parse(raw.toString())));
  await once(peer, 'open');
  peer.send(JSON.stringify({ type: 'hello', v: 1, deviceId: 'new-archive-device', deviceKind: 'new-archive-sensor', fw: 'fixture', simulated: true }));
  const until = async predicate => {
    for (let n = 0; n < 100; n++) { if (predicate()) return; await delay(10); }
    throw new Error('archive peer timeout: ' + JSON.stringify(frames));
  };
  await until(() => frames.some(frame => frame.type === 'welcome'));
  assert.equal(world.hub.originSession(), null);
  const device = world.hub.state().devices.find(item => item.deviceId === 'new-archive-device');
  assert.deepEqual(device.caps, ['text']);
  peer.send(JSON.stringify({ type: 'message', id: 'new-message', text: 'simulated archive input' }));
  await until(() => deliveries.length === 1);
  assert.equal(deliveries[0].senderKey, 'new-archive-sensor');
  assert.ok(Number.isFinite(Date.parse(deliveries[0].ts)));
  world.outputTap().onEvent({ type: 'response.output_text.delta', delta: 'targeted archive reply' });
  await until(() => frames.some(frame => (frame.type || frame.t) === 'delta' && frame.text === 'targeted archive reply'));
  world.onRunPhase({ state: 'idle', tools: [] });
  console.log(JSON.stringify({ step: 'new-device-kind-wire-v1-text-only', ...evidence }));
} finally { peer?.terminate(); await world.stop(); }

if (process.argv.includes('--microduck')) {
  const cfg = { ...definition.defaults(), directoryUrl: '', port: 0, eventLogPath: '', adapterModules: [{
    module: 'cortico-world-microduck/adapter', exportName: 'createMicroduckAdapter',
    options: { deviceId: 'archive-duck', config: { shadowMode: true } },
  }] };
  const world = definition.create({ cfg });
  const events = [];
  const call = async (name, args, context) => JSON.parse(await world.tools().find(tool => tool.name === name).handler(args, context));
  try {
    definition.preflight({ cfg });
    const { createMicroduckAdapter } = await import('cortico-world-microduck/adapter');
    const adapter = createMicroduckAdapter(cfg.adapterModules[0].options);
    if (typeof adapter.dispatch !== 'function' || typeof adapter.subscribe !== 'function') {
      await assert.rejects(world.start({ pushEvent: async () => ({ cursor: 1 }) }));
      console.log(JSON.stringify({ step: 'installed-legacy-microduck-contract-rejected', migrationRequired: true, ...evidence }));
    } else {
      await world.start({ pushEvent: async event => { events.push(event); return { cursor: events.length }; } });
      const descriptor = world.adapterRegistry.descriptor();
      assert.equal(descriptor.deviceType, 'microduck');
      assert.equal(descriptor.simulated, true);
      assert.ok(descriptor.actions.some(action => action.name === 'play_motion'));
      const context = { callId: 'archive-intent' }, args = { name: 'look_left_and_center' };
      const [first, duplicate] = await Promise.all([call('robot_play_motion', args, context), call('robot_play_motion', args, context)]);
      assert.equal(first.accepted, true); assert.ok(first.taskId); assert.equal(first.taskId, duplicate.taskId);
      assert.equal('completed' in first, false);
      assert.equal(events.some(event => event.type === 'absolute-solver.device-result'), false);
      console.log(JSON.stringify({ step: 'installed-solver-microduck-intent-correlation', taskId: first.taskId, ...evidence }));
    }
  } finally { await world.stop(); }
}
