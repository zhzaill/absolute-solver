const parameters = (properties = {}, required = []) => ({ type: 'object', additionalProperties: false, properties, required });
const rejected = reason => ({ ok: false, accepted: false, state: 'rejected', reason });
const validObject = (args, keys) => args && typeof args === 'object' && !Array.isArray(args) && Object.keys(args).every(key => keys.includes(key));
const taskIdSchema = { type: 'string', pattern: '^[A-Za-z0-9._:@/-]{1,128}$', maxLength: 128 };
const validTask = args => validObject(args, ['taskId']) && (args.taskId === undefined || typeof args.taskId === 'string' && /^[A-Za-z0-9._:@/-]{1,128}$/.test(args.taskId));
const actionFor = (world, name) => world.adapterRegistry.descriptor()?.actions.find(action => action.name === name);

function motionNames(action) {
  const values = action?.parameters?.name;
  return (Array.isArray(values) ? values : values?.enum ?? []).filter(value => typeof value === 'string' && value.length > 0 && value.length <= 128);
}

async function dispatch(world, action, args, context = {}) {
  try {
    return await world.adapterRegistry.dispatch(action, args, {
      callId: context.callId ?? context.toolCallId,
      turnId: context.turnId,
    });
  } catch {
    return rejected('invalid_arguments');
  }
}

/**
 * Robot tools are intent-only. A successful call proves the native system
 * accepted the request; `started/completed/failed/...` only arrive through
 * `absolute-solver.robot-event`. Schemas are generated from the active adapter.
 */
export function robotTools(world) {
  const descriptor = world.adapterRegistry.descriptor();
  const motion = actionFor(world, 'play_motion');
  const names = descriptor ? motionNames(motion) : ['look_left_and_center'];
  const body = descriptor
    ? `当前设备 ${descriptor.deviceId}，${descriptor.simulated ? '模拟动作，不能控制真机' : '真机接口'}。${descriptor.unavailableReason ? `当前不可用：${descriptor.unavailableReason}。` : ''}`
    : '当前没有注册身体设备。';
  const tools = [];
  if (names.length) tools.push({
    name: 'robot_play_motion', tags: ['act'],
    description: `${body}让该设备执行一个命名动作。返回 accepted 仅表示原生系统已受理；开始、完成、失败只从 absolute-solver.robot-event 获知。不要轮询状态，也不要重复发送同一动作。`,
    parameters: parameters({ name: { type: 'string', enum: names } }, ['name']),
    handler: async (args, context) => JSON.stringify(
      !validObject(args, ['name']) || typeof args.name !== 'string' || args.name.length === 0 || args.name.length > 128
        ? rejected('invalid_arguments')
        : !names.includes(args.name)
          ? rejected('unsupported_action')
          : await dispatch(world, 'play_motion', { name: args.name }, context)),
  });
  tools.push({
    name: 'robot_stop', tags: ['act'],
    description: `${body}请求该设备的原生系统停止当前动作。返回 accepted 仅表示停止请求已受理；停止是否完成只从 absolute-solver.robot-event 获知。这不是适配器断连，也不得用来查询状态。`,
    parameters: parameters({ taskId: taskIdSchema }),
    handler: async (args = {}, context) => JSON.stringify(
      !validTask(args)
        ? rejected('invalid_arguments')
        : await dispatch(world, 'stop', args.taskId === undefined ? {} : { taskId: args.taskId }, context)),
  });
  return tools;
}
