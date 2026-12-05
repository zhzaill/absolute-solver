import { deviceRequestAction } from 'absolute-solver-core/devices';

const id = { type: 'string', minLength: 1, maxLength: 128 };
const invocation = { deviceId: id, capability: id, requestId: id,
  mode: { type: 'string', enum: ['read', 'shadow', 'physical'] },
  args: { type: 'object' } };
const reference = { deviceId: id, requestId: id };
const condition = {
  type: 'object', additionalProperties: false, properties: {
    path: { type: 'string', pattern: '^facts(?:\\.[A-Za-z0-9_-]+){1,12}$' },
    op: { type: 'string', enum: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'exists'] },
    value: {},
  }, required: ['path', 'op'],
};
const goal = {
  type: 'object', additionalProperties: false, properties: {
    goalId: id, conditions: { type: 'array', minItems: 1, maxItems: 32, items: condition },
  }, required: ['conditions'],
};
const parameters = (properties, required = Object.keys(properties)) => ({
  type: 'object', additionalProperties: false, properties, required,
});
const json = handler => async args => JSON.stringify(await handler(args || {}));

/** All host adapter calls go through the portable broker, never directly to a driver. */
export function adapterTools(world) {
  const tool = (suffix, description, properties, handler, required, tags = ['read']) => ({
    name: `solver_device_${suffix}`, description, tags,
    parameters: parameters(properties, required), handler: json(handler),
  });
  return [
    tool('query', '查询已注册主机适配器的能力、后端可用原因、数据新鲜度、执行模式和证据来源。支持不等于当前可执行。',
      { deviceId: id }, ({ deviceId }) => world.adapterRegistry.broker.describe(deviceId)),
    tool('observe', '以只读能力采集结构化观察，返回版本、时间、设备会话、序号、新鲜度、来源和原始事实。重复 requestId 返回原观察，不会刷新其时间；过期或缺少会话依据的观察不能判定目标。',
      { deviceId: id, capability: id, requestId: id, args: { type: 'object' } },
      args => world.adapterRegistry.observe({ ...args, mode: 'read' }), ['deviceId', 'capability', 'requestId']),
    tool('invoke', '调用显式声明的设备能力。requestId 重试不会重复执行；影子请求不能升级真机。physical 必须有匹配的一次性审批及设备自身租约和前置条件。缺回执保持 unknown；执行终态不自动代表用户目标达成，goalOutcome 由独立观察判定。',
      { ...invocation, approval: { type: 'object', properties: { digest: id, nonce: id, expiresAt: id }, required: ['digest', 'nonce', 'expiresAt'], additionalProperties: false } },
      args => world.adapterRegistry.result('invoke', args), ['deviceId', 'capability', 'requestId', 'mode'], ['act']),
    tool('status', '按原设备和 requestId 查询任务；保留原 taskId、执行终态、未知原因和模拟标记。goalOutcome 未经独立观察评估时保持 unknown。',
      reference, args => world.adapterRegistry.result('status', args)),
    tool('evaluate', '用明确的 facts 路径和比较条件评估用户目标。只接受同设备、同适配器会话且新鲜的独立只读观察；目标未满足返回 not_achieved，证据不足返回 unknown。该结果不改写执行回执 ok/terminal。',
      { ...reference, observationId: id, goal, maxAgeMs: { type: 'integer', minimum: 1, maximum: 60000 } },
      args => world.adapterRegistry.broker.evaluateGoal(args), ['deviceId', 'requestId', 'observationId', 'goal']),
    tool('cancel', '取消原请求，受理取消不等于停稳；以原任务终态与执行证据为准。',
      reference, args => world.adapterRegistry.result('cancel', args), undefined, ['act']),
    tool('confirm', '请求审批一个确定的 physical 设备请求；只生成一次性许可，不执行。许可绑定设备、能力、参数和 requestId，不能用于影子升级或替换设备。',
      invocation, async args => {
        if (args.mode !== 'physical') throw new Error('physical request required');
        if (!world.hub) return { decision: 'deny', reason: 'hub_offline' };
        return world.hub.requestConfirm({ action: deviceRequestAction(args), allowRemember: false });
      }, ['deviceId', 'capability', 'requestId', 'mode'], ['act']),
  ];
}
