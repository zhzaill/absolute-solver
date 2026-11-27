/**
 * 配置段 `worlds.cardputer.*`。
 *
 * 这里只有「通信中控」自己的事实：监听地址、准入 token、线协议预算、可选的
 * ASR/TTS 端点。设备身份、消息内容、模型输出都不落配置。
 *
 * 纪律：所有可调项都在这里，代码里不散落常量；每一项都要在 DEFAULTS 里有值，
 * 否则 WebUI 能写回却没人读。
 */

import {
  DEFAULT_HEARTBEAT_MAX_MISSED,
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_HELLO_TIMEOUT_MS,
  DEFAULT_IDEMPOTENCY_TTL_MS,
  DEFAULT_MAX_FRAME_BYTES,
} from './protocol.js';

export const ID = 'cardputer';
export const LABEL = 'Cardputer 掌机';

export const DEFAULTS = {
  enabled: false,

  // 监听面。port 0 只给测试/临时实例用；正式配置是 7789。
  bind: '0.0.0.0',
  port: 7789,

  // 设备 hello 里携带的共享 token。绑定非回环地址时必须非空。
  token: '',

  // 线协议预算。单帧上限按需求固定为 4096 B；这里只是给它一个可读的配置位。
  maxFrameBytes: DEFAULT_MAX_FRAME_BYTES,
  helloTimeoutMs: DEFAULT_HELLO_TIMEOUT_MS,
  heartbeatMs: DEFAULT_HEARTBEAT_MS,
  heartbeatMaxMissed: DEFAULT_HEARTBEAT_MAX_MISSED,
  idempotencyTtlMs: DEFAULT_IDEMPOTENCY_TTL_MS,
  maxClients: 8,

  // 审批：设备 1=同意一次 2=拒绝 3=本会话 4=永久。
  confirmTimeoutMs: 60_000,
  // L2 回执等待窗口。
  noticeAckTimeoutMs: 5_000,
  playbackAckTimeoutMs: 15_000,
  actionResultTimeoutMs: 10_000,

  // 音频（二期）。空 URL 表示这一路没接。
  asrUrl: '',
  asrModel: '',
  asrTokenSecret: 'CARDPUTER_ASR_TOKEN',
  ttsUrl: '',
  ttsModel: '',
  ttsVoice: '',
  ttsTokenSecret: 'CARDPUTER_TTS_TOKEN',
  ttsAuto: false,
  audioMaxSeconds: 120,
  audioIdleTimeoutMs: 5_000,

  // 审计事实。相对路径按 World 的 dataDir 解析。
  eventLogPath: 'cardputer-events.jsonl',
};

export const CONFIG_GROUP = {
  id: 'world:cardputer',
  owner: 'world:cardputer',
  schema: {
    type: 'object',
    title: 'Cardputer 掌机',
    description:
      '一条 WebSocket 中控：设备消息进 Core，模型增量、运行阶段、通知与审批回设备。改监听地址、端口或 token 需要重启这个 World。',
    properties: {
      'worlds.cardputer.bind': {
        type: 'string',
        title: '监听地址',
        description: '设备从局域网连入时选具体网卡地址；只在本机联调时选 127.0.0.1。',
        'x-options': 'cardputer.bind',
        'x-hot': false,
      },
      'worlds.cardputer.port': {
        type: 'integer',
        title: '监听端口',
        description: '默认 7789。端口 0 只用于测试，正式部署不要填。',
        minimum: 0,
        maximum: 65535,
        'x-hot': false,
      },
      'worlds.cardputer.token': {
        type: 'string',
        title: '设备 token',
        description:
          '设备 hello 帧里的共享 token。绑定非回环地址时必须填写；留空只允许 127.0.0.1。',
        'x-hot': false,
      },
      'worlds.cardputer.maxFrameBytes': {
        type: 'integer',
        title: '单帧上限 · 字节',
        description: '线协议硬上限，需求为 4096。设备可以在 hello 里声明更小的接收上限；桥只拆帧，不截断、不替换文本。',
        minimum: 256,
        maximum: 4096,
        'x-hot': false,
      },
      'worlds.cardputer.helloTimeoutMs': {
        type: 'integer',
        title: 'hello 超时 · ms',
        description: '连接后多久没收到合法 hello 就关闭。默认 10000。',
        minimum: 1000,
        maximum: 60000,
        'x-hot': false,
      },
      'worlds.cardputer.heartbeatMs': {
        type: 'integer',
        title: '心跳间隔 · ms',
        description: '服务端发 WebSocket ping 的间隔。默认 30000。',
        minimum: 5000,
        maximum: 120000,
        'x-hot': false,
      },
      'worlds.cardputer.heartbeatMaxMissed': {
        type: 'integer',
        title: '允许漏接心跳次数',
        description: '连续漏接这么多次 pong 就断开。默认 2。',
        minimum: 1,
        maximum: 10,
        'x-hot': false,
      },
      'worlds.cardputer.idempotencyTtlMs': {
        type: 'integer',
        title: '消息 id 幂等窗口 · ms',
        description: '重复 id 在窗口内返回原 ack，不重复投递。默认 24 小时。',
        minimum: 60000,
        maximum: 7 * 24 * 60 * 60 * 1000,
        'x-hot': true,
      },
      'worlds.cardputer.maxClients': {
        type: 'integer',
        title: '最大连接数',
        description: '同时连入的设备上限，含尚未完成 hello 的连接。',
        minimum: 1,
        maximum: 64,
        'x-hot': false,
      },
      'worlds.cardputer.confirmTimeoutMs': {
        type: 'integer',
        title: '审批等待 · ms',
        description: '设备不回复审批时，cp_confirm 按拒绝返回。',
        minimum: 1000,
        maximum: 600000,
        'x-hot': true,
      },
      'worlds.cardputer.noticeAckTimeoutMs': {
        type: 'integer',
        title: '通知回执等待 · ms',
        description: 'cp_notify 等设备 notice_ack 的窗口；超时按未确认返回，不伪造 L2。',
        minimum: 500,
        maximum: 60000,
        'x-hot': true,
      },
      'worlds.cardputer.playbackAckTimeoutMs': {
        type: 'integer',
        title: '播放回执等待 · ms',
        description: 'TTS 等设备 playback_ack 的窗口；超时按未确认失败。',
        minimum: 1000,
        maximum: 120000,
        'x-hot': true,
      },
      'worlds.cardputer.actionResultTimeoutMs': {
        type: 'integer',
        title: '动作结果等待 · ms',
        description: '有副作用动作等 action_result 的窗口。',
        minimum: 500,
        maximum: 120000,
        'x-hot': true,
      },
      'worlds.cardputer.asrUrl': {
        type: 'string',
        title: 'ASR 地址',
        description: 'OpenAI 兼容根地址；桥会请求 /v1/audio/transcriptions。留空表示不接上行音频。',
        'x-hot': true,
      },
      'worlds.cardputer.asrModel': {
        type: 'string',
        title: 'ASR 模型',
        description: '传给 ASR 的 model 字段；留空由服务端决定。',
        'x-hot': true,
      },
      'worlds.cardputer.asrTokenSecret': {
        type: 'string',
        title: 'ASR 密钥名',
        description: '从 Cortico secret 读取的 Bearer token 名称；不是 token 本身。',
        'x-hot': true,
      },
      'worlds.cardputer.ttsUrl': {
        type: 'string',
        title: 'TTS 地址',
        description: 'OpenAI 兼容根地址；桥会请求 /v1/audio/speech，并要求返回 PCM16/16 kHz/mono 或同格式 WAV。留空表示不接下行音频。',
        'x-hot': true,
      },
      'worlds.cardputer.ttsModel': {
        type: 'string',
        title: 'TTS 模型',
        description: '传给 TTS 的 model 字段；留空由服务端决定。',
        'x-hot': true,
      },
      'worlds.cardputer.ttsVoice': {
        type: 'string',
        title: 'TTS 音色',
        description: '传给 TTS 的 voice 字段。',
        'x-hot': true,
      },
      'worlds.cardputer.ttsTokenSecret': {
        type: 'string',
        title: 'TTS 密钥名',
        description: '从 Cortico secret 读取的 Bearer token 名称；不是 token 本身。',
        'x-hot': true,
      },
      'worlds.cardputer.ttsAuto': {
        type: 'boolean',
        title: '整轮输出自动朗读',
        description: '一轮模型输出结束后，把正文合成 PCM 下行。默认关闭；也可由 cp_speak 工具按需触发。',
        'x-hot': true,
      },
      'worlds.cardputer.audioMaxSeconds': {
        type: 'integer',
        title: '单次录音上限 · 秒',
        description: '超过就丢弃并报错，不截断后假装成功。',
        minimum: 1,
        maximum: 600,
        'x-hot': true,
      },
      'worlds.cardputer.audioIdleTimeoutMs': {
        type: 'integer',
        title: '录音空闲超时 · ms',
        description: '开始录音后多久没有二进制帧就丢弃。',
        minimum: 500,
        maximum: 30000,
        'x-hot': true,
      },
      'worlds.cardputer.eventLogPath': {
        type: 'string',
        title: '事件日志文件',
        description: '相对路径按 World 的 dataDir 解析；记录连接、消息、审批和音频事实，不记录 token 或正文全文。',
        'x-hot': false,
      },
    },
  },
};
