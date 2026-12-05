import { randomUUID } from 'node:crypto';

const wait = ms => ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve();

/** In-memory host adapter for repeatable local acceptance tests. */
export function createSimAdapter({
  deviceId = 'sim-device',
  delayMs = 0,
  taskDurationMs = 0,
  failure = null,
  cancelUnconfirmed = false,
  disconnected = false,
} = {}) {
  const adapterSessionId = randomUUID();
  const tasks = new Map();
  let stopped = false;

  const ensureConnected = operation => {
    if (stopped) throw new Error('adapter_stopped');
    if (disconnected || failure === operation) throw new Error('adapter_disconnected');
  };
  const receipt = (request, values) => ({
    deviceId: request.deviceId,
    requestId: request.requestId,
    correlationId: request.correlationId,
    simulated: true,
    physical: false,
    ...values,
  });

  return {
    async describe() {
      ensureConnected('describe');
      await wait(delayMs);
      return {
        deviceId,
        deviceType: 'simulator',
        adapterVersion: '0.1.0',
        simulated: true,
        capabilities: [
          { id: 'play_motion', supported: true, available: true, modes: ['shadow'], parameters: { name: ['look_left_and_center'] } },
          { id: 'move_head', supported: true, available: true, modes: ['shadow'], parameters: { yaw: 'number', pitch: 'number', durationMs: 'number' } },
          { id: 'status', supported: true, available: true, modes: ['read'], parameters: {} },
        ],
        freshness: { state: 'simulated', ageMs: 0 },
        evidence: { source: 'sim-adapter', adapterSessionId },
      };
    },

    async invoke(request) {
      ensureConnected('invoke');
      await wait(delayMs);
      if (!['play_motion', 'move_head', 'status'].includes(request.capability)) {
        return receipt(request, { ok: false, state: 'rejected', terminal: true, confirmed: false, reason: 'unsupported_action' });
      }
      if (taskDurationMs > 0 && request.capability !== 'status') {
        const taskId = randomUUID();
        tasks.set(taskId, { request: { ...request }, startedAt: Date.now() });
        return receipt(request, { taskId, ok: false, state: 'running', terminal: false, confirmed: false,
          evidence: { source: 'sim-adapter', startedAt: new Date().toISOString() } });
      }
      return receipt(request, {
        ok: true,
        state: 'completed',
        terminal: true,
        confirmed: true,
        evidence: { source: 'sim-adapter', action: request.capability, args: request.args, settled: true },
      });
    },

    async status({ taskId, ...request }) {
      ensureConnected('status');
      await wait(delayMs);
      const task = tasks.get(taskId);
      if (!task) return receipt(request, { taskId, ok: false, state: 'unknown', terminal: false, confirmed: false, reason: 'task_not_found' });
      if (Date.now() - task.startedAt < taskDurationMs) {
        return receipt(request, { taskId, ok: false, state: 'running', terminal: false, confirmed: false,
          evidence: { source: 'sim-adapter', elapsedMs: Date.now() - task.startedAt } });
      }
      tasks.delete(taskId);
      return receipt(request, { taskId, ok: true, state: 'completed', terminal: true, confirmed: true,
        evidence: { source: 'sim-adapter', settled: true } });
    },

    async cancel({ taskId, ...request }) {
      ensureConnected('cancel');
      await wait(delayMs);
      if (cancelUnconfirmed) {
        return receipt(request, { taskId, ok: false, state: 'cancel_pending', terminal: false, confirmed: false,
          reason: 'cancel_unconfirmed' });
      }
      tasks.delete(taskId);
      return receipt(request, { taskId, ok: false, state: 'cancelled', terminal: true, confirmed: true,
        evidence: { source: 'sim-adapter', cancellationConfirmed: true } });
    },

    async stop() {
      stopped = true;
      tasks.clear();
    },
  };
}

export default createSimAdapter;
