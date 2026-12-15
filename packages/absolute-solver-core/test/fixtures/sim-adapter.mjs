/** Portable offline contract fixture. Production simulation belongs to World. */
export function createSimAdapter({ deviceId = 'sim-device', taskDurationMs = 0, failure } = {}) {
  const subscribers = new Set();
  const tasks = new Map();
  let counter = 0;
  const emit = payload => {
    for (const subscriber of [...subscribers]) {
      try { subscriber(payload); } catch { /* a consumer error never stops the machine loop */ }
    }
  };
  return {
    describe: () => ({
      deviceId, deviceType: 'simulator', simulated: true,
      actions: [
        { name: 'play_motion', parameters: { name: ['look_left_and_center'] } },
        { name: 'stop' },
      ],
    }),
    async dispatch(action, args, ctx = {}) {
      if (failure === 'invoke') throw new Error('adapter_disconnected');
      if (failure === 'reject') return { accepted: false, reason: 'sim_rejected' };
      if (action === 'play_motion') {
        if (args?.name !== 'look_left_and_center') return { accepted: false, reason: 'unsupported_action' };
        const taskId = `sim-task-${++counter}`;
        const task = { taskId, timer: null, terminal: false };
        tasks.set(taskId, task);
        if (failure !== 'timeout') {
          const started = setTimeout(() => emit({ transition: 'started', taskId, callId: ctx.callId, simulated: true, text: 'look_left_and_center started' }), 0);
          started.unref?.();
          task.timer = setTimeout(() => {
            if (task.terminal) return;
            task.terminal = true;
            tasks.delete(taskId);
            emit({ transition: 'completed', taskId, callId: ctx.callId, simulated: true, text: 'look_left_and_center completed' });
          }, taskDurationMs);
          task.timer.unref?.();
        }
        return { accepted: true, taskId, simulated: true };
      }
      if (action === 'stop') {
        const taskId = args?.taskId ?? [...tasks.keys()][0] ?? null;
        const task = taskId ? tasks.get(taskId) : null;
        if (task) {
          clearTimeout(task.timer);
          task.terminal = true;
          tasks.delete(task.taskId);
          emit({ transition: 'stopped', taskId: task.taskId, callId: ctx.callId, simulated: true, text: `${task.taskId} stopped` });
        }
        return { accepted: true, taskId, simulated: true };
      }
      return { accepted: false, reason: 'unsupported_action' };
    },
    subscribe(emitEvent) {
      subscribers.add(emitEvent);
      return () => subscribers.delete(emitEvent);
    },
    async close() {
      for (const task of tasks.values()) clearTimeout(task.timer);
      tasks.clear();
      subscribers.clear();
    },
  };
}
export default createSimAdapter;
