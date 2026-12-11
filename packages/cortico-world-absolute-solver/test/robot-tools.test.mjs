import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { AbsoluteSolverWorld } from '../src/world.js';
import { DeviceAdapterRegistry } from '../src/adapters.js';
import { createSimAdapter } from '../src/adapters/sim.js';
import { createKissAdapter } from '../src/adapters/kiss.js';

const call = async (world, name, args = {}, context) => JSON.parse(await world.tools().find(tool => tool.name === name).handler(args, context));

async function fixture(t, adapter, options = {}) {
  const events = [];
  const world = new AbsoluteSolverWorld(
    { cfg: { directoryUrl: '', eventLogPath: '', port: 0, robotEventIntervalMs: 100 } },
    { adapters: [adapter] },
  );
  t.after(() => world.stop());
  await world.start({ pushEvent: async event => { events.push(event); return { cursor: events.length }; } });
  return { world, events, options };
}

async function until(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(20);
  }
  return predicate();
}

test('sim play_motion returns accepted + native task id and reports transitions only as events', async t => {
  const { world, events } = await fixture(t, createSimAdapter({ durationMs: 30 }));
  const result = await call(world, 'robot_play_motion', { name: 'look_left_and_center' }, { callId: 'play-1' });
  assert.equal(result.ok, true);
  assert.equal(result.accepted, true);
  assert.equal(result.state, 'accepted');
  assert.match(result.taskId, /^sim-task-\d+$/);
  assert.equal(result.simulated, true);
  for (const field of ['completed', 'terminal', 'evidence', 'state', 'ok', 'goalOutcome']) {
    if (field === 'state' || field === 'ok') continue;
    assert.equal(field in result, false, field);
  }

  assert.equal(await until(() => events.filter(event => event.meta?.taskId === result.taskId).length >= 2), true);
  const own = events.filter(event => event.meta?.taskId === result.taskId);
  assert.deepEqual(own.map(event => event.meta.transition), ['started', 'completed']);
  for (const event of own) {
    assert.equal(event.type, 'absolute-solver.robot-event');
    assert.equal(event.meta.channel, 'robot.semantic');
    assert.equal(event.meta.callId, 'play-1');
    assert.equal(event.meta.simulated, true);
    assert.equal(JSON.stringify(event.meta).includes('evidence'), false);
  }
});

test('robot_stop is a one-way intent; the stopped fact arrives as an event', async t => {
  const { world, events } = await fixture(t, createSimAdapter({ durationMs: 5000 }));
  const started = await call(world, 'robot_play_motion', { name: 'look_left_and_center' }, { callId: 'stop-1' });
  assert.equal(started.accepted, true);
  const stopped = await call(world, 'robot_stop', { taskId: started.taskId });
  assert.equal(stopped.accepted, true);
  assert.equal(stopped.taskId, started.taskId);
  assert.equal(stopped.state, 'accepted');
  assert.equal(await until(() => events.some(event => event.meta?.taskId === started.taskId && event.meta.transition === 'stopped')), true);
});

test('sim stop with an unknown task id does not stop an unrelated motion', async t => {
  const { world, events } = await fixture(t, createSimAdapter({ durationMs: 60 }));
  const started = await call(world, 'robot_play_motion', { name: 'look_left_and_center' }, { callId: 'target-1' });
  assert.equal(started.accepted, true);
  const rejected = await call(world, 'robot_stop', { taskId: 'sim-task-does-not-exist' });
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.reason, 'task_not_found');
  assert.equal(await until(() => events.some(event => event.meta?.taskId === started.taskId && event.meta.transition === 'completed')), true);
  assert.equal(events.some(event => event.meta?.taskId === started.taskId && event.meta.transition === 'stopped'), false);
});

test('the tool surface is exactly the two intent tools with narrow schemas', async t => {
  const { world } = await fixture(t, createSimAdapter());
  const names = world.tools().map(tool => tool.name);
  assert.deepEqual(names.filter(name => name.startsWith('robot_')), ['robot_play_motion', 'robot_stop']);
  for (const forbidden of ['robot_move_head', 'robot_status', 'task_status', 'task_cancel']) {
    assert.equal(names.includes(forbidden), false, forbidden);
  }
  const play = await call(world, 'robot_play_motion', { name: 'look_left_and_center', yaw: 10 });
  assert.equal(play.reason, 'invalid_arguments');
  const empty = await call(world, 'robot_play_motion', {});
  assert.equal(empty.reason, 'invalid_arguments');
  const enumValues = world.tools().find(tool => tool.name === 'robot_play_motion').parameters.properties.name.enum;
  assert.deepEqual(enumValues, ['look_left_and_center']);
  assert.match(world.tools().find(tool => tool.name === 'robot_play_motion').description, /sim-robot.*模拟/);
  assert.match(world.tools().find(tool => tool.name === 'robot_stop').description, /不能控制真机/);
  assert.match(world.envPromptVars()['absolute-solver.tools'], /sim-robot.*模拟/);
  const stop = await call(world, 'robot_stop', { taskId: 'bad id !!' });
  assert.equal(stop.reason, 'invalid_arguments');
});

test('a slow semantic consumer only fills the bounded queue; sim timers still complete', async t => {
  const sim = createSimAdapter({ durationMs: 30 });
  const seen = [];
  sim.subscribe(event => seen.push(event));
  const world = new AbsoluteSolverWorld(
    { cfg: { directoryUrl: '', eventLogPath: '', port: 0, robotEventQueueCapacity: 1, robotEventIntervalMs: 100 } },
    { adapters: [sim] },
  );
  t.after(() => world.stop());
  await world.start({ pushEvent: () => new Promise(() => {}) });
  const results = [];
  for (let index = 0; index < 6; index++) {
    results.push(await call(world, 'robot_play_motion', { name: 'look_left_and_center' }, { callId: `slow-${index}` }));
  }
  assert.equal(results.every(result => result.accepted === true), true, 'dispatch never waits for the consumer');
  assert.equal(await until(() => seen.filter(event => event.transition === 'completed').length === 6), true, 'sim timers finish independently of Cortico');
  await delay(120);
  const stats = world.semanticQueue.stats();
  assert.ok(stats.pending <= stats.capacity);
  assert.ok(stats.dropped > 0);
  assert.equal(stats.inFlight, true);
});

test('adapter events are filtered down to whitelisted semantic transitions', async () => {
  const delivered = [];
  const registry = new DeviceAdapterRegistry({ emit: event => delivered.push(event) });
  const adapter = {
    describe: () => ({ deviceId: 'noise-device', deviceType: 'sensor', simulated: true, actions: [{ name: 'stop' }] }),
    dispatch: async () => ({ accepted: true, taskId: 'n-1', simulated: true }),
    subscribe(emit) { this.emit = emit; return () => { this.emit = null; }; },
    async close() {},
  };
  await registry.register(adapter);
  adapter.emit({ transition: 'raw-frame', taskId: 'n-1', text: 'servo array 0.1 0.2', frames: new Array(500).fill(0) });
  adapter.emit({ transition: 'started', taskId: 'bad id !!', text: 'x'.repeat(500) });
  adapter.emit({ transition: 'stopped', taskId: 'n-1', callId: 'c-1', announcement: 'done' });
  await registry.stop();
  assert.equal(delivered.length, 2);
  assert.equal(delivered[0].meta.transition, 'started');
  assert.equal(delivered[0].meta.taskId, null);
  assert.equal(delivered[0].text.length, 240);
  assert.equal(JSON.stringify(delivered[0]).includes('servo array'), false);
  assert.equal(delivered[1].meta.transition, 'stopped');
  assert.equal(delivered[1].meta.taskId, 'n-1');
  assert.equal(delivered[1].meta.callId, 'c-1');
  assert.equal(delivered[1].meta.channel, 'robot.semantic');
});

function kissFetch({ startState = 'running', states = ['running', 'completed'], capabilityReasons = [null], mismatchStatus = false } = {}) {
  const calls = [];
  const deployment = { runtime_identity: 'robotd@abc', profile_sha256: 'a'.repeat(64), onnx_sha256: 'b'.repeat(64) };
  let statusIndex = 0;
  let capabilityIndex = 0;
  const beatsFor = state => ['running', 'completed'].includes(state)
    ? [{ beat_id: 'b1', motion: { state: state === 'completed' ? 'settled' : 'running',
      task_id: 'motion-1', dispatched_ms: 5, arrived_ms: state === 'completed' ? 80 : null,
      settled_ms: state === 'completed' ? 120 : null } }]
    : [];
  const receipt = (body, extra = {}) => ({
    request_id: body.score?.request_id ?? body.request_id ?? 'tool-call',
    turn_id: body.score?.turn_id ?? body.turn_id ?? 'tool-call',
    deployment, physical: true, score_id: 'score-1', ...extra,
  });
  const fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ path, body });
    if (path === '/api/performance/capability') {
      const reason = capabilityReasons[Math.min(capabilityIndex++, capabilityReasons.length - 1)];
      return respond({ profile: { id: 'site-1' }, physical_execution: true, deployment, reason });
    }
    if (path === '/api/performance' && body?.action === 'start') {
      return respond(receipt(body, { state: startState, beats: beatsFor(startState) }));
    }
    if (path === '/api/performance' && body?.action === 'status') {
      const state = states[Math.min(statusIndex++, states.length - 1)];
      return respond(receipt({ request_id: mismatchStatus ? 'wrong-call' : 'tool-call', turn_id: 'turn-1' }, { state, beats: beatsFor(state) }));
    }
    if (path === '/api/performance' && body?.action === 'cancel') {
      return respond({ request_id: 'tool-call', turn_id: 'turn-1', deployment, physical: true, score_id: 'score-1', state: 'cancelled' });
    }
    throw new Error(`unexpected KISS path ${path}`);
  };
  return { fetch, calls };
}

function respond(value, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => value };
}

function kissAdapter(fake, options = {}) {
  return createKissAdapter({
    consoleUrl: 'http://127.0.0.1:8090', token: 'secret', profileId: 'site-1', physical: true,
    fetch: fake.fetch, requestTimeoutMs: 200, pollMs: 100, ...options,
  });
}

test('KISS dispatch returns after native acceptance and a private poll emits the terminal event', async () => {
  const fake = kissFetch();
  const adapter = kissAdapter(fake);
  const events = [];
  const unsubscribe = adapter.subscribe(event => events.push(event));
  try {
    await adapter.start();
    assert.equal(adapter.describe().actions.some(action => action.name === 'stop'), true);
    assert.equal(typeof adapter.execute, 'undefined');
    assert.equal(typeof adapter.status, 'undefined');
    assert.equal(typeof adapter.cancel, 'undefined');

    const startedAt = Date.now();
    const result = await adapter.dispatch('play_motion', { name: 'look_left_and_center' }, { callId: 'tool-call', turnId: 'turn-1' });
    assert.equal(result.accepted, true);
    assert.equal(result.taskId, 'score-1');
    assert.equal(result.simulated, false);
    assert.ok(Date.now() - startedAt < 900, 'dispatch does not wait for the native terminal state');
    assert.equal(events.map(event => event.transition).join(','), 'started');
    assert.equal(fake.calls.some(callRow => callRow.body?.action === 'status'), false);

    assert.equal(await until(() => events.some(event => event.transition === 'completed')), true);
    assert.deepEqual([...new Set(events.map(event => event.transition))], ['started', 'completed']);
    assert.equal(events.every(event => event.simulated === false), true);
    assert.equal(JSON.stringify(events).includes('settled_ms'), false, 'raw receipt stays inside the adapter');
  } finally {
    unsubscribe();
    await adapter.close();
  }
});

test('KISS private polling never overlaps status requests', async () => {
  const deployment = { runtime_identity: 'robotd@abc', profile_sha256: 'a'.repeat(64), onnx_sha256: 'b'.repeat(64) };
  let active = 0;
  let maxActive = 0;
  const fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    if (path === '/api/performance/capability') {
      return respond({ profile: { id: 'site-1' }, physical_execution: true, deployment });
    }
    if (path === '/api/performance' && body?.action === 'start') {
      return respond({ request_id: body.score.request_id, turn_id: body.score.turn_id, deployment, physical: true, score_id: 'score-1', state: 'running', beats: [] });
    }
    if (path === '/api/performance' && body?.action === 'status') {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 150));
      active -= 1;
      return respond({ request_id: 'tool-call', turn_id: 'turn-1', deployment, physical: true, score_id: 'score-1', state: 'running', beats: [] });
    }
    throw new Error(`unexpected KISS path ${path}`);
  };
  const adapter = kissAdapter({ fetch });
  try {
    await adapter.start();
    const result = await adapter.dispatch('play_motion', { name: 'look_left_and_center' }, { callId: 'tool-call', turnId: 'turn-1' });
    assert.equal(result.accepted, true);
    await new Promise(resolve => setTimeout(resolve, 450));
    assert.equal(maxActive, 1);
  } finally {
    await adapter.close();
  }
});

test('KISS stop requests native cancel and never cancels on close', async () => {
  const fake = kissFetch({ startState: 'running', states: ['running'] });
  const adapter = kissAdapter(fake);
  const events = [];
  adapter.subscribe(event => events.push(event));
  await adapter.start();
  const started = await adapter.dispatch('play_motion', { name: 'look_left_and_center' }, { callId: 'tool-call', turnId: 'turn-1' });
  assert.equal(started.accepted, true);
  const stopped = await adapter.dispatch('stop', { taskId: started.taskId });
  assert.equal(stopped.accepted, true);
  assert.equal(fake.calls.filter(row => row.body?.action === 'cancel').length, 1);
  await adapter.close();
  assert.equal(fake.calls.filter(row => row.body?.action === 'cancel').length, 1, 'close does not issue a cancel');
});

test('KISS preparation is only acceptance; started waits for a native motion receipt', async () => {
  const fake = kissFetch({ startState: 'preparing', states: ['preparing', 'running', 'completed'] });
  const adapter = kissAdapter(fake);
  const events = [];
  adapter.subscribe(event => events.push(event));
  try {
    await adapter.start();
    assert.equal((await adapter.dispatch('play_motion', { name: 'look_left_and_center' }, { callId: 'tool-call', turnId: 'turn-1' })).accepted, true);
    assert.deepEqual(events, []);
    assert.equal(await until(() => events.some(event => event.transition === 'completed')), true);
    assert.deepEqual(events.map(event => event.transition), ['started', 'completed']);
  } finally { await adapter.close(); }
});

test('KISS preparation failure never claims the motion started', async () => {
  const fake = kissFetch({ startState: 'preparing', states: ['failed'] });
  const adapter = kissAdapter(fake);
  const events = [];
  adapter.subscribe(event => events.push(event));
  try {
    await adapter.start();
    await adapter.dispatch('play_motion', { name: 'look_left_and_center' }, { callId: 'tool-call', turnId: 'turn-1' });
    assert.equal(await until(() => events.length > 0), true);
    assert.deepEqual(events.map(event => event.transition), ['failed']);
  } finally { await adapter.close(); }
});

for (const state of ['stop_unconfirmed', 'audio_stop_unconfirmed']) {
  test(`KISS ${state} emits abnormal once and stops watching that task`, async () => {
    const fake = kissFetch({ states: [state] });
    const adapter = kissAdapter(fake);
    const events = [];
    adapter.subscribe(event => events.push(event));
    try {
      await adapter.start();
      await adapter.dispatch('play_motion', { name: 'look_left_and_center' }, { callId: 'tool-call', turnId: 'turn-1' });
      assert.equal(await until(() => events.some(event => event.transition === 'abnormal')), true);
      const requests = fake.calls.filter(row => row.body?.action === 'status').length;
      await delay(220);
      assert.equal(fake.calls.filter(row => row.body?.action === 'status').length, requests);
      assert.deepEqual(events.map(event => event.transition), ['started', 'abnormal']);
    } finally { await adapter.close(); }
  });
}

test('KISS checks transient startup readiness on the next intent without a retrying start', async () => {
  const fake = kissFetch({ capabilityReasons: ['feedback_missing', null] });
  const adapter = kissAdapter(fake);
  try {
    await adapter.start();
    assert.equal(adapter.describe().unavailableReason, 'feedback_missing');
    const result = await adapter.dispatch('play_motion', { name: 'look_left_and_center' }, { callId: 'tool-call', turnId: 'turn-1' });
    assert.equal(result.accepted, true);
    assert.equal(fake.calls.filter(row => row.body?.action === 'start').length, 1);
  } finally { await adapter.close(); }
});

test('KISS mismatched task correlation cannot complete the task or poll forever', async () => {
  const fake = kissFetch({ states: ['completed'], mismatchStatus: true });
  const adapter = kissAdapter(fake);
  const events = [];
  adapter.subscribe(event => events.push(event));
  try {
    await adapter.start();
    await adapter.dispatch('play_motion', { name: 'look_left_and_center' }, { callId: 'tool-call', turnId: 'turn-1' });
    assert.equal(await until(() => events.some(event => event.transition === 'abnormal')), true);
    assert.deepEqual(events.map(event => event.transition), ['started', 'abnormal']);
    assert.equal(fake.calls.filter(row => row.body?.action === 'status').length, 3);
  } finally { await adapter.close(); }
});
