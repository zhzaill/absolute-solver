import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createSimAdapter } from './fixtures/sim-adapter.mjs';

test('portable sim fixture returns accepted and reports transitions only through its subscription', async () => {
  const adapter = createSimAdapter({ taskDurationMs: 5 });
  const events = [];
  const unsubscribe = adapter.subscribe(event => events.push(event));
  try {
    const result = await adapter.dispatch('play_motion', { name: 'look_left_and_center' }, { callId: 'sim-call' });
    assert.equal(result.accepted, true);
    assert.ok(result.taskId);
    assert.equal(events.length, 0, 'acceptance is not a result');
    await delay(30);
    assert.deepEqual(events.map(event => event.transition), ['started', 'completed']);
    assert.equal(events[0].callId, 'sim-call');
    assert.equal(events.every(event => event.simulated === true), true);
    unsubscribe();
    assert.equal((await adapter.dispatch('play_motion', { name: 'unsupported' }, {})).accepted, false);
  } finally {
    await adapter.close();
  }
});

test('sim fixture rejection and transport failure stay explicit', async () => {
  const rejecting = createSimAdapter({ failure: 'reject' });
  assert.deepEqual(await rejecting.dispatch('play_motion', { name: 'look_left_and_center' }, {}), { accepted: false, reason: 'sim_rejected' });
  await rejecting.close();
  const broken = createSimAdapter({ failure: 'invoke' });
  await assert.rejects(broken.dispatch('play_motion', { name: 'look_left_and_center' }, {}), /adapter_disconnected/);
  await broken.close();
});

test('stop is an accepted intent and its fact arrives only through the event stream', async () => {
  const adapter = createSimAdapter({ taskDurationMs: 5000 });
  const events = [];
  adapter.subscribe(event => events.push(event));
  try {
    const started = await adapter.dispatch('play_motion', { name: 'look_left_and_center' }, { callId: 'stop-call' });
    assert.equal(started.accepted, true);
    assert.equal(events.some(event => event.transition === 'stopped'), false);
    const stopped = await adapter.dispatch('stop', { taskId: started.taskId }, {});
    assert.equal(stopped.accepted, true);
    assert.equal(stopped.taskId, started.taskId);
    assert.equal(events.at(-1).transition, 'stopped');
    assert.equal(events.at(-1).taskId, started.taskId);
  } finally {
    await adapter.close();
  }
});
