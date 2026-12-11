/** Device transport configuration owned by the installable World, not the engine. */
import os from 'node:os';
import { DEFAULT_SETTINGS } from 'absolute-solver-core';
import { validateHttpBase } from './endpoint.js';
import { resolveProfile } from './profiles/index.js';
import { validateAdapterModules } from './adapters.js';

export const DEVICE_DEFAULTS = {
  ...DEFAULT_SETTINGS,
  enabled: false,
  profile: 'web',
  bind: '127.0.0.1',
  port: 7789,
  asrUrl: '',
  asrModel: '',
  asrTokenSecret: 'SOLVER_ASR_TOKEN',
  ttsUrl: '',
  ttsModel: '',
  ttsVoice: '',
  ttsTokenSecret: 'SOLVER_TTS_TOKEN',
  ttsAuto: false,
  eventLogPath: 'absolute-solver-events.jsonl',
  adapterModules: [],
  robotAdapter: 'sim',
  kissConsoleUrl: 'http://127.0.0.1:8090',
  kissTokenSecret: 'MICRODUCK_PERFORMANCE_TOKEN',
  kissProfileId: '',
  kissPhysical: false,
  // 设备自己的投影界面：求解器不画它，只把位子留出来并给出门牌。
  // 例：xuegeros 的 http://127.0.0.1:18112/3d 或 MicroDuck 的 KISS 8090。
  projectionUrl: '',
  projectionLabel: '',
  // 求解器自己持有板端连接时用（robotAdapter: 'microduck'）：一条 SSH 会话，无插件在中间。
  microduckHost: '',
  microduckUser: 'radxa',
  microduckPort: 22,
  microduckHostKey: '',
  microduckPlink: 'plink',
  microduckPasswordSecret: 'MICRODUCK_SSH_PASSWORD',
  robotEventQueueCapacity: 64,
  robotEventIntervalMs: 100,
  robotAnnouncementQueueCapacity: 8,
};

export const DEVICE_LIMITS = Object.freeze({
  port: [0, 65535],
  maxFrameBytes: [256, 4096],
  helloTimeoutMs: [1000, 60000],
  heartbeatMs: [5000, 120000],
  heartbeatMaxMissed: [1, 10],
  idempotencyTtlMs: [60000, 7 * 24 * 60 * 60 * 1000],
  maxClients: [1, 64],
  noticeAckTimeoutMs: [500, 60000],
  playbackAckTimeoutMs: [1000, 120000],
  audioMaxSeconds: [1, 600],
  audioIdleTimeoutMs: [500, 30000],
  robotEventQueueCapacity: [1, 256],
  robotEventIntervalMs: [100, 1000],
  robotAnnouncementQueueCapacity: [1, 64],
});

export function isLoopback(bind) {
  return ['127.0.0.1', '::1', 'localhost'].includes(String(bind || ''));
}

export function validateDeviceConfig(cfg = {}) {
  const values = { ...DEVICE_DEFAULTS, ...cfg };
  resolveProfile(values.profile);
  validateAdapterModules(values.adapterModules);
  if (!['sim', 'kiss', 'microduck'].includes(values.robotAdapter)) throw new Error('invalid robotAdapter');
  if (typeof values.kissPhysical !== 'boolean') throw new Error('invalid kissPhysical');
  if (values.robotAdapter === 'microduck' && !String(values.microduckHost || '').trim()) {
    throw new Error('robotAdapter 为 microduck 时必须配置 microduckHost');
  }
  validateHttpBase(String(values.kissConsoleUrl || ''), 'KISS 地址');
  if (!String(values.bind || '').trim()) throw new Error('Absolute Solver 监听地址不能为空');
  if (!String(values.token || '') && !isLoopback(values.bind)) {
    throw new Error('Absolute Solver token 为空；绑定非回环地址时必须配置 token');
  }
  for (const [key, [min, max]] of Object.entries(DEVICE_LIMITS)) {
    const value = Number(values[key]);
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new Error(`Absolute Solver ${key} 必须是 ${min}-${max} 的整数`);
    }
  }
  validateHttpBase(String(values.asrUrl || ''), 'ASR 地址');
  validateHttpBase(String(values.ttsUrl || ''), 'TTS 地址');
}

export function bindOptions(language = 'zh') {
  const isEn = String(language).startsWith('en');
  const rows = new Map([
    ['127.0.0.1', isEn ? 'Loopback only' : '仅本机'],
    ['0.0.0.0', isEn ? 'All interfaces (token required)' : '全部网卡（必须配置 token）'],
  ]);
  for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if (address.family !== 'IPv4' || address.internal) continue;
      rows.set(address.address, `${address.address} · ${name}`);
    }
  }
  return [...rows].map(([value, label]) => ({ value, label }));
}

const properties = {
  robotAdapter: { type: 'string', enum: ['sim', 'kiss', 'microduck'], title: '机器人适配器', 'x-hot': false },
  projectionUrl: {
    type: 'string', title: '设备投影地址',
    description: '设备自己提供的、故意允许被嵌入的界面（如 MicroDuck 的 8091 或 xuegeros 的 /3d）。'
      + '不要填官方 KISS 页面：它对所有响应统一发 X-Frame-Options: DENY 与 frame-ancestors none，照填必定白屏且不报错。'
      + '求解器只留位子，不重画。',
    'x-hot': false,
  },
  projectionLabel: { type: 'string', title: '投影标签', description: '面板上显示的名字，如 XUEGEROS · 3D', 'x-hot': false },
  kissConsoleUrl: { type: 'string', title: 'KISS 地址', 'x-hot': false },
  kissTokenSecret: { type: 'string', title: 'KISS 密钥名称', 'x-hot': false },
  kissProfileId: { type: 'string', title: 'KISS 现场 profile ID', 'x-hot': false },
  kissPhysical: { type: 'boolean', title: 'KISS 真机执行', 'x-hot': false },
  profile: { type: 'string', title: '设备 profile', description: 'web/cardputer 或主机显式注册的 profile。profile 只描述方言；新设备类型可直接用 web，缺省能力只有 text。', 'x-hot': false },
  adapterModules: { type: 'array', title: '主机设备适配器', description: '可信本机模块：module、exportName、options。不会由设备消息动态加载；修改需重启。', maxItems: 16, items: { type: 'object', additionalProperties: false, properties: { module: { type: 'string' }, exportName: { type: 'string' }, options: { type: 'object' } }, required: ['module'] }, 'x-hot': false },
  bind: { type: 'string', title: '监听地址', description: '默认仅本机；绑定局域网地址必须配置 token。', 'x-options': 'absolute-solver.bind', 'x-hot': false },
  token: { type: 'string', title: '设备 token', description: '设备 hello 帧中的共享 token；非回环监听必须填写。', 'x-hot': false },
  asrUrl: { type: 'string', title: 'ASR 地址', description: '兼容的 HTTP 根地址；空值关闭上行语音。', 'x-hot': false },
  asrModel: { type: 'string', title: 'ASR 模型', 'x-hot': false },
  asrTokenSecret: { type: 'string', title: 'ASR 密钥名称', description: '从 Coo secret 读取，不填写凭据本身。', 'x-hot': false },
  ttsUrl: { type: 'string', title: 'TTS 地址', description: '兼容的 HTTP 根地址；空值关闭下行语音。', 'x-hot': false },
  ttsModel: { type: 'string', title: 'TTS 模型', 'x-hot': false },
  ttsVoice: { type: 'string', title: 'TTS 音色', 'x-hot': false },
  ttsTokenSecret: { type: 'string', title: 'TTS 密钥名称', description: '从 Coo secret 读取，不填写凭据本身。', 'x-hot': false },
  ttsAuto: { type: 'boolean', title: '整轮输出自动朗读', description: '默认关闭；也可按需调用 solver_speak。', 'x-hot': true },
  eventLogPath: { type: 'string', title: '事件日志文件', description: '相对路径按 World dataDir 解析；留空关闭日志。不记录 token 或全文。', 'x-hot': false },
};
const titles = {
  port: '监听端口', maxFrameBytes: '单帧上限 · 字节', helloTimeoutMs: 'hello 超时 · ms',
  heartbeatMs: '心跳间隔 · ms', heartbeatMaxMissed: '允许漏接心跳次数',
  idempotencyTtlMs: '消息幂等窗口 · ms', maxClients: '最大连接数',
  noticeAckTimeoutMs: '通知回执等待 · ms',
  playbackAckTimeoutMs: '播放回执等待 · ms',
  audioMaxSeconds: '单次录音上限 · 秒', audioIdleTimeoutMs: '录音空闲超时 · ms',
  robotEventQueueCapacity: '机器事件队列容量', robotEventIntervalMs: '机器事件投递间隔 · ms',
  robotAnnouncementQueueCapacity: '机器播报队列容量',
};
const restartKeys = new Set(['port', 'maxFrameBytes']);
for (const [key, [minimum, maximum]] of Object.entries(DEVICE_LIMITS)) {
  properties[key] = { type: 'integer', title: titles[key], minimum, maximum, 'x-hot': !restartKeys.has(key) };
}

export const DEVICE_CONFIG_GROUP = {
  id: 'world:absolute-solver',
  owner: 'world:absolute-solver',
  schema: {
    type: 'object',
    title: 'Absolute Solver',
    description: 'World 持有设备连接、Coo 事件接线与机器人语义事件；profile 只决定设备方言。',
    properties: Object.fromEntries(Object.entries(properties).map(([key, schema]) => [`worlds.absolute-solver.${key}`, schema])),
  },
};
