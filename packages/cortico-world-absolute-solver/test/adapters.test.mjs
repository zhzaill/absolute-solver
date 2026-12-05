import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import definition from '../src/index.js';
import { AbsoluteSolverWorld } from '../src/world.js';
import { registerProfile, resolveProfile } from '../src/profiles/index.js';
import { validateDeviceConfig } from '../src/runtime-config.js';
import { DeviceAdapterRegistry, validateAdapterModules } from '../src/adapters.js';

function adapter(deviceId = 'simulated-new-device') {
  return {
    deviceId, starts: 0, stops: 0, executions: 0,
    async start() { this.starts++; }, async stop() { this.stops++; },
    describe() { return { deviceId, deviceType: 'brand-new-sensor', adapterVersion: '1.0.0', simulated: true,
      capabilities: [{ id: 'sample', supported: true, available: true, modes: ['read'], reason: null }],
       freshness: { state: 'simulated', ageMs: 0 }, evidence: { source: 'offline-fixture', simulated: true, adapterSessionId: 'fixture-session' } }; },
    async invoke(request) { this.executions++; return { ...request, taskId: 'original-task', state: 'sampled',
      ok: true, terminal: true, confirmed: true, physical: false, simulated: true,
      evidence: { source: 'offline-fixture', sample: 12, simulated: true } }; },
  };
}
const tool = (world, name) => world.tools().find(item => item.name === name).handler;

test('World queries host adapters and correlates exactly one terminal event without opening a socket', async () => {
  const world = new AbsoluteSolverWorld({ cfg: { directoryUrl: '', eventLogPath: '' } });
  const backend = adapter();
  const events = [];
  world.host = { pushEvent: async event => { events.push(event); return { cursor: events.length }; } };
  try {
    await world.registerAdapter(backend);
    const devices = JSON.parse(await tool(world, 'solver_devices')({}));
    assert.equal(devices.hostAdapters[0].deviceType, 'brand-new-sensor');
    assert.equal(world.server, null);
    const request = { deviceId: backend.deviceId, capability: 'sample', requestId: 'new-request', mode: 'read' };
    const result = JSON.parse(await tool(world, 'solver_device_invoke')(request));
    assert.equal(result.taskId, 'original-task');
    assert.equal(result.simulated, true);
    assert.equal(result.physical, false);
    assert.deepEqual(result.goalOutcome, { version: 1, status: 'unknown', reason: 'goal_not_evaluated', evidence: [] });
    assert.ok(result.correlationId);
    await Promise.all([tool(world, 'solver_device_status')(request), tool(world, 'solver_device_invoke')(request)]);
    assert.equal(backend.executions, 1);
    assert.equal(events.length, 1);
    assert.ok(Number.isFinite(Date.parse(events[0].ts)));
    assert.equal(events[0].meta.requestId, request.requestId);
    assert.equal(JSON.parse(await tool(world, 'solver_device_invoke')({ ...request, mode: 'physical' })).reason, 'request_id_conflict');
    assert.equal(events.length, 1, 'a rejected conflicting request is not a second task terminal');
  } finally { await world.stop(); }
  assert.equal(backend.stops, 1);
});

test('LLM device tools expose independent observation and goal evaluation without changing execution success', async () => {
  const world = new AbsoluteSolverWorld({ cfg: { directoryUrl: '', eventLogPath: '' } });
  const backend = adapter('goal-device');
  const events = [];
  world.host = { pushEvent: async event => { events.push(event); return { cursor: events.length }; } };
  try {
    await world.registerAdapter(backend);
    const action = { deviceId: backend.deviceId, capability: 'sample', requestId: 'move-once', mode: 'read' };
    const started = JSON.parse(await tool(world, 'solver_device_invoke')(action));
    const sampled = JSON.parse(await tool(world, 'solver_device_observe')({
      deviceId: backend.deviceId, capability: 'sample', requestId: 'post-action-read',
    }));
    assert.equal(sampled.observation.version, 1);
    assert.equal(sampled.observation.state, 'confirmed');
    assert.equal(sampled.observation.adapterSessionId, 'fixture-session');
    const evaluated = JSON.parse(await tool(world, 'solver_device_evaluate')({
      deviceId: backend.deviceId, requestId: action.requestId,
      observationId: sampled.observation.observationId,
      goal: { goalId: 'sample-is-present', conditions: [{ path: 'facts.sample', op: 'eq', value: 12 }] },
    }));
    assert.equal(evaluated.goalOutcome.status, 'achieved');
    assert.equal(evaluated.ok, started.ok);
    assert.equal(evaluated.terminal, started.terminal);
    assert.equal(events.length, 2, 'evaluation does not create a second execution or terminal event');
  } finally { await world.stop(); }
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
  assert.equal(failing.stops, 1);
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
  assert.equal(starting.stops, 1);
  assert.equal(next.adapters.size, 0);
});

test('a synchronous cleanup failure does not skip other devices and can be retried', async () => {
  const registry = new DeviceAdapterRegistry();
  const broken = adapter('cleanup-broken');
  broken.stop = () => { throw new Error('close failed'); };
  const other = adapter('cleanup-other');
  await registry.register(broken); await registry.register(other);
  await assert.rejects(registry.stop(), /cleanup failed/);
  assert.equal(other.stops, 1);
  assert.equal(registry.adapters.size, 1);
  broken.stop = () => { broken.stops++; };
  await registry.stop();
  assert.equal(broken.stops, 1);
  assert.equal(registry.adapters.size, 0);
});

test('World restart retains failed adapter cleanup until the owner can be released', async () => {
  const backend = adapter('restart-cleanup');
  const world = new AbsoluteSolverWorld({ cfg: { directoryUrl: '', port: 0, eventLogPath: '' } }, { adapters: [backend] });
  const host = { pushEvent: async () => ({ cursor: 1 }) };
  await world.start(host);
  const registry = world.adapterRegistry;
  const stop = backend.stop;
  backend.stop = () => { throw new Error('owner still held'); };
  try {
    await assert.rejects(world.stop(), /cleanup failed/);
    await assert.rejects(world.start(host), /cleanup failed/);
    assert.equal(world.adapterRegistry, registry);
    assert.equal(backend.starts, 1);
    backend.stop = stop;
    await world.start(host);
    assert.notEqual(world.adapterRegistry, registry);
    assert.equal(backend.starts, 2);
  } finally { backend.stop = stop; await world.stop(); }
});

test('profile registry accepts a host dialect without expanding wire-v1 capabilities', () => {
  const remove = registerProfile({ id: 'new-device-test', label: 'New device', serverName: 'solver-fixture',
    helloDefaults: { deviceKind: 'new-device-test', caps: ['text'] }, senderKeyFor: kind => kind });
  try {
    assert.doesNotThrow(() => validateDeviceConfig({ profile: 'new-device-test' }));
    assert.equal(resolveProfile('new-device-test').helloDefaults.caps.includes('motion'), false);
    assert.throws(() => registerProfile({ ...resolveProfile('new-device-test') }), /already registered/);
    assert.throws(() => registerProfile({ ...resolveProfile('new-device-test'), id: 'unsafe-test', helloDefaults: { caps: ['physical'] } }), /Invalid/);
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
    const descriptor = JSON.parse(await tool(world, 'solver_device_query')({ deviceId: 'fixture-loaded' }));
    assert.equal(descriptor.capabilities[0].id, 'sample');
    assert.equal(descriptor.simulated, true);
  } finally {
    await world.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
