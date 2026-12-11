import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import definition from '../src/index.js';
import { AbsoluteSolverWorld } from '../src/world.js';
import { registerProfile, resolveProfile } from '../src/profiles/index.js';
import { validateDeviceConfig } from '../src/runtime-config.js';
import { DeviceAdapterRegistry, validateAdapterModules } from '../src/adapters.js';

function adapter(deviceId = 'simulated-new-device') {
  const subscribers = new Set();
  return {
    deviceId, starts: 0, closes: 0, dispatches: 0,
    async start() { this.starts += 1; },
    describe() {
      return {
        deviceId, deviceType: 'brand-new-sensor', adapterVersion: '1.0.0', simulated: true,
        actions: [
          { name: 'play_motion', parameters: { name: ['look_left_and_center', 'different'] } },
          { name: 'stop' },
        ],
      };
    },
    async dispatch(action) {
      this.dispatches += 1;
      return { accepted: true, taskId: `native-${this.dispatches}`, simulated: true, action };
    },
    subscribe(emit) { subscribers.add(emit); return () => subscribers.delete(emit); },
    emit(payload) { for (const emit of [...subscribers]) emit(payload); },
    get subscribers() { return subscribers.size; },
    async close() { this.closes += 1; subscribers.clear(); },
  };
}

const tool = (world, name) => world.tools().find(item => item.name === name).handler;

async function startWorld(t, backend, hostOverrides = {}) {
  const events = [];
  const world = new AbsoluteSolverWorld(
    { cfg: { directoryUrl: '', port: 0, eventLogPath: '', robotEventIntervalMs: 100 } },
    { adapters: backend ? [backend] : [] },
  );
  t.after(() => world.stop());
  await world.start({
    pushEvent: async event => { events.push(event); return { cursor: events.length }; },
    ...hostOverrides,
  });
  return { world, events };
}

async function until(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(20);
  }
  return predicate();
}

test('World dispatches an intent once per callId and reports the native task id only', async t => {
  const backend = adapter();
  const { world, events } = await startWorld(t, backend);
  const deviceState = JSON.parse(await tool(world, 'solver_devices')({}));
  assert.equal(deviceState.hostAdapters, undefined);
  assert.equal(deviceState.approvals, undefined);

  const context = { callId: 'tool-call-1' };
  const [first, second] = await Promise.all([
    tool(world, 'robot_play_motion')({ name: 'look_left_and_center' }, context).then(JSON.parse),
    tool(world, 'robot_play_motion')({ name: 'look_left_and_center' }, context).then(JSON.parse),
  ]);
  assert.deepEqual(first, second);
  assert.equal(first.accepted, true);
  assert.equal(first.state, 'accepted');
  assert.equal(first.taskId, 'native-1');
  assert.equal(first.simulated, true);
  assert.equal('completed' in first, false);
  assert.equal('evidence' in first, false);
  assert.equal(backend.dispatches, 1, 'the same callId dispatches once');

  assert.equal(events.length, 0);
  backend.emit({ transition: 'completed', taskId: 'native-1', callId: 'tool-call-1', simulated: true, text: 'look_left_and_center completed' });
  assert.equal(await until(() => events.length === 1), true);
  const [event] = events;
  assert.equal(event.type, 'absolute-solver.robot-event');
  assert.equal(event.origin, 'internal');
  assert.equal(event.source, 'absolute-solver');
  assert.equal(event.meta.channel, 'robot.semantic');
  assert.equal(event.meta.transition, 'completed');
  assert.equal(event.meta.taskId, 'native-1');
  assert.equal(event.meta.callId, 'tool-call-1');
  assert.equal(event.meta.simulated, true);
  assert.equal(JSON.stringify(event).includes('evidence'), false);
  assert.equal(backend.subscribers, 1);
});

test('completed dispatch receipts expire from the bounded duplicate cache', async () => {
  const registry = new DeviceAdapterRegistry({ resultTtlMs: 20 });
  const backend = adapter('ttl-device');
  await registry.register(backend);
  try {
    const context = { callId: 'ttl-call-1' };
    assert.equal((await registry.dispatch('play_motion', { name: 'look_left_and_center' }, context)).accepted, true);
    assert.equal((await registry.dispatch('play_motion', { name: 'look_left_and_center' }, context)).accepted, true);
    assert.equal(backend.dispatches, 1, 'a fresh receipt still deduplicates');
    await delay(30);
    assert.equal((await registry.dispatch('play_motion', { name: 'look_left_and_center' }, context)).accepted, true);
    assert.equal(backend.dispatches, 2, 'an expired receipt is gone, not retained as task state');
    assert.ok(registry.results.size <= 128);
  } finally {
    await registry.stop();
  }
});

test('LLM tools expose exactly the two intent tools and no joint control', async t => {
  const backend = adapter('intent-device');
  const { world } = await startWorld(t, backend);
  const names = world.tools().map(item => item.name);
  assert.deepEqual(names.filter(name => name.startsWith('robot_')), ['robot_play_motion', 'robot_stop']);
  for (const forbidden of ['robot_move_head', 'robot_status', 'task_status', 'task_cancel', 'solver_device_play', 'solver_confirm']) {
    assert.equal(names.includes(forbidden), false, forbidden);
  }
  const play = world.tools().find(item => item.name === 'robot_play_motion');
  assert.deepEqual(play.parameters.properties.name.enum, ['look_left_and_center', 'different']);
  const serialized = JSON.stringify(play.parameters);
  for (const field of ['yaw', 'pitch', 'durationMs', 'joint', 'rad', 'executor', 'readOnly']) {
    assert.equal(serialized.includes(field), false, field);
  }
  assert.equal(JSON.parse(await tool(world, 'robot_play_motion')({ name: 'unsupported' })).reason, 'unsupported_action');
  assert.equal(JSON.parse(await tool(world, 'robot_stop')({ taskId: 'native-1' })).accepted, true);
});

test('stopping the World unsubscribes before closing the adapter and does not cancel tasks', async t => {
  const backend = adapter('lifecycle-device');
  const { world } = await startWorld(t, backend);
  assert.equal(backend.subscribers, 1);
  await world.stop();
  assert.equal(backend.subscribers, 0);
  assert.equal(backend.closes, 1);
  assert.equal(backend.starts, 1);
});

test('registration prevents duplicate chains and cleans up partially failed startup', async () => {
  const registry = new DeviceAdapterRegistry();
  const first = adapter();
  const second = adapter();
  await registry.register(first);
  await assert.rejects(registry.register(second), /already registered/);
  assert.equal(second.starts, 0);
  const failing = adapter('broken-device');
  failing.start = async () => { throw new Error('backend startup failed'); };
  await assert.rejects(registry.register(failing), /backend startup failed/);
  assert.equal(failing.closes, 1);
  assert.equal(registry.adapters.has(failing.deviceId), false);
  await registry.stop();
});

test('stop waits for in-flight registration rollback and never starts a stopped registry', async () => {
  const registry = new DeviceAdapterRegistry();
  const backend = adapter();
  let describe;
  const original = backend.describe;
  backend.describe = () => new Promise(resolve => { describe = () => resolve(original()); });
  const registration = registry.register(backend);
  const stopped = registry.stop();
  describe();
  await assert.rejects(registration, /closed/);
  await stopped;
  assert.equal(backend.starts, 0);
  const next = new DeviceAdapterRegistry();
  const starting = adapter('pending-start');
  let finishStart;
  starting.start = () => new Promise(resolve => { finishStart = resolve; });
  const pending = next.register(starting);
  await new Promise(resolve => setImmediate(resolve));
  const cleanup = next.stop();
  finishStart();
  await assert.rejects(pending, /closed/);
  await cleanup;
  assert.equal(starting.closes, 1);
  assert.equal(next.adapters.size, 0);
});

test('a cleanup failure does not skip other devices and can be retried', async () => {
  const registry = new DeviceAdapterRegistry();
  const broken = adapter('cleanup-broken');
  broken.close = () => { throw new Error('close failed'); };
  const other = adapter('cleanup-other');
  await registry.register(broken); await registry.register(other);
  await assert.rejects(registry.stop(), /cleanup failed/);
  assert.equal(other.closes, 1);
  assert.equal(registry.adapters.size, 1);
  broken.close = async () => { broken.closes += 1; };
  await registry.stop();
  assert.equal(broken.closes, 1);
  assert.equal(registry.adapters.size, 0);
});

test('World restart retains failed adapter cleanup until the owner can be released', async () => {
  const backend = adapter('restart-cleanup');
  const world = new AbsoluteSolverWorld({ cfg: { directoryUrl: '', port: 0, eventLogPath: '' } }, { adapters: [backend] });
  const host = { pushEvent: async () => ({ cursor: 1 }) };
  await world.start(host);
  const registry = world.adapterRegistry;
  const close = backend.close;
  backend.close = () => { throw new Error('owner still held'); };
  try {
    await assert.rejects(world.stop(), /cleanup failed/);
    await assert.rejects(world.start(host), /cleanup failed/);
    assert.equal(world.adapterRegistry, registry);
    assert.equal(backend.starts, 1);
    backend.close = close;
    await world.start(host);
    assert.notEqual(world.adapterRegistry, registry);
    assert.equal(backend.starts, 2);
  } finally { backend.close = close; await world.stop(); }
});

test('profile registry accepts a host dialect without expanding wire-v1 capabilities', () => {
  const remove = registerProfile({ id: 'new-device-test', label: 'New device', serverName: 'solver-fixture',
    helloDefaults: { deviceKind: 'new-device-test', caps: ['text'] }, senderKeyFor: kind => kind });
  try {
    assert.doesNotThrow(() => validateDeviceConfig({ profile: 'new-device-test' }));
    assert.equal(resolveProfile('new-device-test').helloDefaults.caps.includes('motion'), false);
    assert.throws(() => registerProfile({ ...resolveProfile('new-device-test') }), /already registered/);
    assert.throws(() => registerProfile({ ...resolveProfile('new-device-test'), id: 'unsafe-test', helloDefaults: { caps: ['physical'] } }), /Invalid/);
    assert.throws(() => registerProfile({ ...resolveProfile('new-device-test'), id: 'old-approval-test', helloDefaults: { caps: ['text', 'confirm'] } }), /Invalid/);
  } finally { remove(); }
  assert.throws(() => validateDeviceConfig({ profile: 'new-device-test' }), /不支持/);
});

test('module config is explicit, local and refuses remote or malformed factories', () => {
  for (const value of [null, {}, [{ module: 'https://example.invalid/adapter.js' }], [{ module: 'data:text/javascript,x' }],
    [{ module: '../relative.js' }], [{ module: 'adapter', exportName: 'x.y' }], [{ module: 'adapter', options: [] }],
    [{ module: 'adapter', autoPhysical: true }], [{ module: 'file://remote-host/adapter.js' }]]) {
    assert.throws(() => validateAdapterModules(value));
  }
  assert.doesNotThrow(() => validateAdapterModules([{ module: 'cortico-world-microduck/adapter', exportName: 'createMicroduckAdapter', options: { config: { shadowMode: true } } }]));
});

test('definition loads a configured local adapter and releases it when the world stops', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'solver-adapter-fixture-'));
  const module = join(directory, 'adapter.mjs');
  await writeFile(module, `export function createDeviceAdapter() { return (${adapter.toString()})('fixture-loaded'); }`);
  const cfg = { ...definition.defaults(), directoryUrl: '', port: 0, eventLogPath: '', adapterModules: [{ module }] };
  const world = definition.create({ cfg, dataDir: directory });
  try {
    definition.preflight({ cfg });
    await world.start({ pushEvent: async () => ({ cursor: 1 }) });
    const descriptor = world.adapterRegistry.descriptor();
    assert.equal(descriptor.actions[0].name, 'play_motion');
    assert.equal(descriptor.simulated, true);
  } finally {
    await world.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
