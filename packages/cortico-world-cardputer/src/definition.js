/** WorldDefinition：装配层按这个构造 CardputerWorld。 */

import os from 'node:os';

import { DEFAULTS, ID, LABEL } from './config.js';
import { CardputerWorld } from './world.js';
import { validateHttpBase } from './endpoint.js';

function isLoopback(bind) {
  return ['127.0.0.1', '::1', 'localhost'].includes(String(bind || ''));
}

function bindOptions(language) {
  const isEn = String(language || '').startsWith('en');
  const rows = new Map([
    ['0.0.0.0', isEn ? 'All interfaces' : '全部网卡'],
    ['127.0.0.1', isEn ? 'Loopback only' : '仅本机'],
  ]);
  const interfaces = os.networkInterfaces();
  for (const [name, addresses] of Object.entries(interfaces)) {
    for (const address of addresses || []) {
      if (address.family !== 'IPv4' || address.internal) continue;
      rows.set(address.address, `${address.address} · ${name}`);
    }
  }
  return [...rows].map(([value, label]) => ({ value, label }));
}

export const CARDPUTER = {
  id: ID,
  label: LABEL,

  defaults: () => structuredClone(DEFAULTS),

  preflight: (ctx) => {
    const cfg = ctx?.cfg ?? {};
    const bind = String(cfg.bind ?? DEFAULTS.bind);
    const port = Number(cfg.port ?? DEFAULTS.port);
    const token = String(cfg.token ?? '');
    const maxFrameBytes = Number(cfg.maxFrameBytes ?? DEFAULTS.maxFrameBytes);

    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error('Cardputer 端口必须是 0-65535 的整数');
    }
    if (!token && !isLoopback(bind)) {
      throw new Error('Cardputer token 为空；绑定非回环地址时必须配置 token');
    }
    if (!Number.isInteger(maxFrameBytes) || maxFrameBytes < 256 || maxFrameBytes > 4096) {
      throw new Error('Cardputer 单帧上限必须是 256-4096 的整数');
    }
    for (const [key, min, max] of [
      ['helloTimeoutMs', 1000, 60000],
      ['heartbeatMs', 5000, 120000],
      ['heartbeatMaxMissed', 1, 10],
      ['idempotencyTtlMs', 60000, 7 * 24 * 60 * 60 * 1000],
      ['maxClients', 1, 64],
      ['confirmTimeoutMs', 1000, 600000],
      ['audioMaxSeconds', 1, 600],
      ['audioIdleTimeoutMs', 500, 30000],
    ]) {
      const value = Number(cfg[key] ?? DEFAULTS[key]);
      if (!Number.isInteger(value) || value < min || value > max) {
        throw new Error(`Cardputer ${key} 必须是 ${min}-${max} 的整数`);
      }
    }
    validateHttpBase(String(cfg.asrUrl || ''), 'ASR 地址');
    validateHttpBase(String(cfg.ttsUrl || ''), 'TTS 地址');
  },

  configOptions: (kind, language) => (kind === 'cardputer.bind' ? bindOptions(language) : []),

  describe: {
    tools: [
      {
        name: 'cp_notify',
        summary: '把通知推到发起设备并等 L2 回执',
        tags: ['act'],
        description:
          '把一条通知推到发起设备的屏幕，并等待设备 notice_ack。默认只发发起设备；broadcast 只用于明确非敏感的公开状态。返回真实 sent/acked/timedOut，不把“发出”写成“已显示”。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            text: { type: 'string', description: '通知正文；完整 UTF-8，桥不截断、不替换。' },
            title: { type: 'string', description: '可选标题；太长时会并入正文而不是被截断。' },
            level: { type: 'string', enum: ['info', 'warn', 'error'], description: '显示级别，默认 info。' },
            broadcast: { type: 'boolean', description: '仅用于非敏感公开状态；默认 false，只发发起设备。' },
            speak: { type: 'boolean', description: '同时把正文念到设备扬声器；需要配置 TTS，并等待 playback_ack。' },
          },
          required: ['text'],
        },
      },
      {
        name: 'cp_confirm',
        summary: '让掌机审批一个绑定动作摘要的请求',
        tags: ['act'],
        description:
          '请求发起设备审批一个规范化动作。返回 decision、digest、nonce；执行端必须在产生副作用前 consumeApproval，且执行内容必须与 action 摘要一致。高风险动作只给 1=同意一次 / 2=拒绝，禁止本会话/永久。没有设备、超时或断开都按拒绝返回。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: {
              type: 'object',
              additionalProperties: false,
              properties: {
                tool: { type: 'string', description: '工具名，例如 shell.exec。' },
                args: { type: 'object', description: '规范化后的工具参数；执行时必须完全一致。' },
                target: { type: 'string', description: '执行目标，例如 host-166。' },
                risk: { type: 'string', enum: ['read', 'write', 'destructive', 'deploy', 'motion', 'network', 'credential', 'publish'], description: '风险级别；除 read 外都按高风险处理。' },
                summary: { type: 'string', maxLength: 200, description: '设备屏上显示的一句话动作摘要（1-200 字符）。' },
              },
              required: ['tool', 'args', 'target', 'risk', 'summary'],
            },
            allowRemember: { type: 'boolean', description: '低风险 read 动作是否允许本会话/永久；默认 true，但高风险强制 false。' },
            timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000, description: '等待设备的毫秒数；省略用配置值。' },
          },
          required: ['action'],
        },
      },
      {
        name: 'cp_speak',
        summary: '把文本念到掌机并等播放回执',
        tags: ['act'],
        description:
          '把一段文本合成为 PCM16/16 kHz/mono，通过发起设备扬声器播放，并等待 playback_ack。没有配置 TTS、录音中或扬声器忙时明确失败，不抢占；没有回执按失败返回。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            text: { type: 'string', description: '要朗读的文本；桥不截断。' },
          },
          required: ['text'],
        },
      },
      {
        name: 'cp_devices',
        summary: '读取掌机连接、发起设备与 L2 等待事实',
        tags: ['read'],
        description:
          '读取中控连接事实：在线设备、发起设备、能力、录音放音状态、最近阶段、待确认/待 L2 回执。不返回 token。',
        parameters: { type: 'object', additionalProperties: false, properties: {} },
      },
    ],
    events: [
      {
        type: 'cardputer.message',
        description: {
          zh: '设备键盘或 ASR 产生的一条用户消息。默认用 interrupt 立即投递；设备声明 mode=queue 时用 piggyback，只入队、随下一批投递。',
          en: 'A user message typed or transcribed on the device. Delivered with interrupt by default; with piggyback when the device sends mode=queue (enqueue only, delivered with the next batch).',
        },
        trigger: 'interrupt',
      },
    ],
  },

  create: (ctx) => new CardputerWorld(ctx?.cfg, ctx),
};

export default CARDPUTER;
