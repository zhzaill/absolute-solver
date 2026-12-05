import test from 'node:test';
import assert from 'node:assert/strict';
import { DeviceRequestBroker } from '../src/devices.js';
import { createSimAdapter } from './fixtures/sim-adapter.mjs';
import { createSlowAdapter } from './fixtures/slow-adapter.mjs';

test('sim adapter fixture loads and describes deterministic simulated actions', async () => {
  const adapter = createSimAdapter();
  const broker = new DeviceRequestBroker({ resolveAdapter: () => adapter });
  try {
    const descriptor = await broker.describe('sim-device');
    assert.equal(descriptor.simulated, true);
    assert.deepEqual(descriptor.capabilities.map(item => item.id), ['play_motion', 'move_head', 'status']);
    const result = await broker.invoke({ deviceId: 'sim-device', capability: 'play_motion', requestId: 'sim-call', mode: 'shadow', args: { name: 'look_left_and_center' } });
    assert.equal(result.state, 'completed');
    assert.equal(result.simulated, true);
    assert.equal(result.physical, false);
  } finally {
    broker.close();
    await adapter.stop();
  }
});

test('slow adapter fixture returns an original task that can be cancelled', async () => {
  const adapter = createSlowAdapter();
  const broker = new DeviceRequestBroker({ resolveAdapter: () => adapter });
  try {
    const request = { deviceId: 'slow-sim-device', capability: 'play_motion', requestId: 'slow-call', mode: 'shadow', args: { name: 'look_left_and_center' } };
    const started = await broker.invoke(request);
    assert.equal(started.state, 'running');
    assert.ok(started.taskId);
    const cancelled = await broker.cancel({ deviceId: request.deviceId, requestId: request.requestId });
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(cancelled.taskId, started.taskId);
  } finally {
    broker.close();
    await adapter.stop();
  }
});

test('sim adapter failure injection preserves unknown instead of inventing success', async () => {
  const adapter = createSimAdapter({ failure: 'invoke' });
  const broker = new DeviceRequestBroker({ resolveAdapter: () => adapter });
  try {
    const result = await broker.invoke({ deviceId: 'sim-device', capability: 'play_motion', requestId: 'failed-call', mode: 'shadow', args: {} });
    assert.equal(result.state, 'unknown');
    assert.equal(result.reason, 'adapter_disconnected');
  } finally {
    broker.close();
    await adapter.stop();
  }
});

test('sim adapter can report that cancellation is not confirmed', async () => {
  const adapter = createSimAdapter({ taskDurationMs: 5000, cancelUnconfirmed: true });
  const broker = new DeviceRequestBroker({ resolveAdapter: () => adapter });
  try {
    const request = { deviceId: 'sim-device', capability: 'play_motion', requestId: 'cancel-call', mode: 'shadow', args: {} };
    const started = await broker.invoke(request);
    const cancelled = await broker.cancel({ deviceId: request.deviceId, requestId: request.requestId });
    assert.equal(started.state, 'running');
    assert.equal(cancelled.state, 'cancel_pending');
    assert.equal(cancelled.confirmed, false);
  } finally {
    broker.close();
    await adapter.stop();
  }
});
