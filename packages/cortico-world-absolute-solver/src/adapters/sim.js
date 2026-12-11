/**
 * Offline simulator: intent acceptance plus independent semantic transitions.
 *
 * `dispatch()` only proves the simulated native runtime accepted the intent.
 * Motion progresses on its own timers and reports started/completed/stopped by
 * calling subscribers; nothing here is a task table or a status API for core.
 */
export function createSimAdapter({ deviceId = 'sim-robot', durationMs = 40, failure = '' } = {}) {
  const subscribers = new Set();
  const tasks = new Map();
  let sequence = 0;
  let stopped = false;

  const emit = payload => {
    for (const subscriber of [...subscribers]) {
      try { subscriber(payload); } catch { /* a consumer error never stops the machine loop */ }
    }
  };

  return {
    deviceId,
    deviceType: 'simulator',
    simulated: true,

    async start() { stopped = false; },

    describe() {
      return {
        deviceId,
        deviceType: 'simulator',
        simulated: true,
        actions: [
          { name: 'play_motion', parameters: { name: ['look_left_and_center'] } },
          { name: 'stop' },
        ],
      };
    },

    async dispatch(action, args = {}, ctx = {}) {
      if (stopped) return { accepted: false, reason: 'adapter_stopped' };
      if (failure === 'reject') return { accepted: false, reason: 'sim_rejected' };
      if (action === 'stop') {
        const target = typeof args.taskId === 'string' ? tasks.get(args.taskId) : null;
        if (typeof args.taskId === 'string' && !target) return { accepted: false, reason: 'task_not_found' };
        const victims = target ? [target] : [...tasks.values()];
        for (const task of victims) {
          clearTimeout(task.timer);
          task.terminal = true;
          tasks.delete(task.taskId);
          emit({
            transition: 'stopped', taskId: task.taskId, callId: task.callId,
            simulated: true, text: `${task.name} stopped`,
            announcement: `${task.name} 已停止`,
          });
        }
        return { accepted: true, simulated: true, taskId: target ? target.taskId : victims[0]?.taskId ?? null };
      }
      if (action !== 'play_motion' || args.name !== 'look_left_and_center') {
        return { accepted: false, reason: 'unsupported_action' };
      }
      const taskId = `sim-task-${++sequence}`;
      const task = { taskId, name: args.name, callId: ctx.callId ?? null, timer: null, terminal: false };
      tasks.set(taskId, task);
      emit({
        transition: 'started', taskId, callId: task.callId, simulated: true,
        text: `${task.name} started`,
        announcement: `开始执行 ${task.name}`,
      });
      if (failure !== 'timeout') {
        task.timer = setTimeout(() => {
          if (task.terminal) return;
          task.terminal = true;
          tasks.delete(taskId);
          emit({
            transition: 'completed', taskId, callId: task.callId, simulated: true,
            text: `${task.name} completed`,
            announcement: `${task.name} 已完成`,
          });
        }, durationMs);
        task.timer.unref?.();
      }
      return { accepted: true, taskId, simulated: true };
    },

    subscribe(subscriber) {
      subscribers.add(subscriber);
      return () => subscribers.delete(subscriber);
    },

    async close() {
      for (const task of tasks.values()) clearTimeout(task.timer);
      tasks.clear();
      subscribers.clear();
    },
  };
}

export const createDeviceAdapter = createSimAdapter;
