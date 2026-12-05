#!/usr/bin/env node
/** Executed in an external archive installation by check-core-package.mjs. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import definition from 'cortico-world-absolute-solver';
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
  assert.equal(legacy.profile.id, 'cardputer');
  assert.equal(legacy.configGroup.owner, 'world:cardputer');
} finally { await legacy.stop(); }
console.log(JSON.stringify({ step: 'installed-cardputer-compatibility-shell', ...evidence }));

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
  const call = async (name, args) => JSON.parse(await world.tools().find(tool => tool.name === name).handler(args));
  try {
    definition.preflight({ cfg });
    await world.start({ pushEvent: async event => { events.push(event); return { cursor: events.length }; } });
    const descriptor = await call('solver_device_query', { deviceId: 'archive-duck' });
    assert.equal(descriptor.deviceType, 'microduck');
    assert.equal(descriptor.evidence.eventPump, false);
    assert.equal(descriptor.capabilities.find(cap => cap.id === 'motion.head.look_left_and_center').available, true);
    assert.equal(descriptor.capabilities.find(cap => cap.id === 'motion.head.look_left_and_center').skillContract.skill, 'look_left_and_center');
    assert.equal(typeof descriptor.evidence.adapterSessionId, 'string');
    const request = { deviceId: 'archive-duck', capability: 'motion.head.look_left_and_center', requestId: 'archive-cancel', mode: 'shadow', args: {} };
    const [first, duplicate] = await Promise.all([call('solver_device_invoke', request), call('solver_device_invoke', request)]);
    assert.ok(first.taskId); assert.equal(first.taskId, duplicate.taskId);
    assert.equal(first.confirmed, false);
    assert.equal(first.reason, first.evidence.original.reason);
    await call('solver_device_cancel', request);
    let terminal;
    for (let n = 0; n < 60; n++) {
      terminal = await call('solver_device_status', request);
      if (terminal.terminal) break;
      await delay(50);
    }
    assert.equal(terminal.state, 'cancelled'); assert.equal(terminal.confirmed, true);
    assert.equal(terminal.taskId, first.taskId); assert.equal(terminal.correlationId, first.correlationId);
    assert.equal(terminal.evidence.original.task_id, first.taskId);
    assert.equal(terminal.physical, false); assert.equal(terminal.simulated, true);
    const observation = await call('solver_device_observe', {
      deviceId: 'archive-duck', capability: 'observe', requestId: 'archive-post-task-observation',
    });
    assert.equal(observation.observation.version, 1);
    assert.equal(observation.observation.state, 'confirmed');
    assert.equal(observation.observation.simulated, true);
    const goal = await call('solver_device_evaluate', {
      deviceId: 'archive-duck', requestId: request.requestId, observationId: observation.observation.observationId,
      goal: { goalId: 'shadow-feedback-present', conditions: [{ path: 'facts.feedback.yaw_deg', op: 'exists' }] },
    });
    assert.equal(goal.goalOutcome.status, 'achieved');
    assert.equal(goal.ok, terminal.ok);
    assert.equal((await call('solver_device_invoke', { ...request, mode: 'physical' })).reason, 'request_id_conflict');
    assert.equal((await call('solver_device_invoke', { ...request, requestId: 'unknown-cap', capability: 'fly' })).reason, 'capability_not_supported');
    await call('solver_device_status', request);
    assert.equal(events.filter(event => event.type === 'absolute-solver.device-result' && event.meta.requestId === request.requestId).length, 1);
    console.log(JSON.stringify({ step: 'installed-solver-microduck-query-task-cancel-observe-evaluate-correlation', taskId: terminal.taskId, requestId: terminal.requestId, state: terminal.state, goalOutcome: goal.goalOutcome.status, ...evidence }));
  } finally { await world.stop(); }
}
