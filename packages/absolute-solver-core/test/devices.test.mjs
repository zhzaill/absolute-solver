import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { BoundedSemanticEventQueue, normalizeDeviceDescriptor } from '../src/index.js';

const descriptor = {
  deviceId: 'sim-robot',
  deviceType: 'simulator',
  simulated: true,
  actions: [
    { name: 'play_motion', parameters: { name: ['look_left_and_center'] } },
    { name: 'stop' },
  ],
};

test('intent descriptors accept named actions and reject executor or joint fields', () => {
  const normalized = normalizeDeviceDescriptor(descriptor);
  assert.equal(normalized.deviceId, 'sim-robot');
  assert.deepEqual(normalized.actions[0].parameters.name, ['look_left_and_center']);
  assert.deepEqual(normalized.actions[1], { name: 'stop' });
  for (const action of [
    { name: 'move_head', executor: 'head' },
    { name: 'move_head', readOnly: true },
    { name: 'move_head', parameters: { yaw: { minimum: -90, maximum: 90 } } },
    { name: 'move_head', parameters: { name: ['x'], mode: 'physical' } },
  ]) {
    assert.throws(() => normalizeDeviceDescriptor({ ...descriptor, actions: [action] }));
  }
  for (const invalid of [
    null, {}, { ...descriptor, deviceId: '' },
    { ...descriptor, actions: [{ name: 'stop' }, { name: 'stop' }] },
    { ...descriptor, actions: [{ name: 'play_motion', parameters: { name: [] } }] },
  ]) assert.throws(() => normalizeDeviceDescriptor(invalid));
});

test('bounded queue drops the oldest item and reports it without blocking the producer', () => {
  const dropped = [];
  const queue = new BoundedSemanticEventQueue({
    capacity: 4,
    intervalMs: 100,
    deliver: async () => new Promise(() => {}),
    onDrop: stats => dropped.push(stats),
  });
  for (let i = 0; i < 100; i++) assert.equal(queue.offer({ i }), true);
  const stats = queue.stats();
  assert.equal(stats.pending, 4);
  assert.equal(stats.dropped, 96);
  assert.deepEqual(queue.items.map(item => item.i), [96, 97, 98, 99]);
  assert.equal(dropped.length, 96);
  assert.equal(dropped.at(-1).reason, 'overflow');
  queue.close();
});

test('queue delivers at most once per configured interval', async () => {
  const delivered = [];
  const queue = new BoundedSemanticEventQueue({ capacity: 8, intervalMs: 100, deliver: async event => { delivered.push({ at: Date.now(), event }); } });
  for (let i = 0; i < 3; i++) queue.offer(i);
  await delay(160);
  assert.equal(delivered.length, 1, 'only one event inside the first interval');
  await delay(260);
  assert.equal(delivered.length, 3);
  for (let i = 1; i < delivered.length; i++) assert.ok(delivered[i].at - delivered[i - 1].at >= 90);
  queue.close();
});

test('a slow consumer keeps a single in-flight delivery and never back-pressures offer', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  let releases = null;
  const queue = new BoundedSemanticEventQueue({
    capacity: 2,
    intervalMs: 100,
    deliver: async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => { releases = resolve; });
      inFlight -= 1;
    },
  });
  queue.offer('a');
  await delay(120);
  queue.offer('b'); queue.offer('c'); queue.offer('d');
  await delay(120);
  assert.equal(maxInFlight, 1);
  assert.equal(queue.stats().inFlight, true);
  assert.equal(queue.stats().pending, 2);
  assert.ok(queue.stats().dropped >= 1);
  releases?.();
  await delay(120);
  releases?.();
  queue.close();
});

test('closing discards pending items, stops the timer and never back-fills', async () => {
  let delivered = 0;
  const queue = new BoundedSemanticEventQueue({ capacity: 8, intervalMs: 100, deliver: async () => { delivered += 1; } });
  queue.offer(1); queue.offer(2); queue.offer(3);
  queue.close();
  assert.equal(queue.stats().closed, true);
  assert.equal(queue.offer(4), false);
  assert.ok(queue.stats().dropped >= 4);
  await delay(150);
  assert.equal(delivered, 0);
});

test('queue bounds reject invalid configuration instead of silently clamping', () => {
  for (const options of [
    { capacity: 0 }, { capacity: 257 }, { intervalMs: 99 }, { intervalMs: 1001 },
    { deliver: 'not-a-function' }, { onDrop: 'not-a-function' },
  ]) assert.throws(() => new BoundedSemanticEventQueue(options));
});
