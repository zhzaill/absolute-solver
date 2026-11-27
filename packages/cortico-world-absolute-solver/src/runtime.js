/**
 * World-owned WebSocket transport and Coo hooks over the portable DeviceHub.
 * Profiles only inject firmware dialect/identity. No protocol mechanism is copied here.
 * Device input goes through host.pushEvent; output/phase hooks never await network I/O.
 */
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { DeviceHub, ApprovalStore } from 'absolute-solver-core';
import { DEVICE_CONFIG_GROUP, DEVICE_DEFAULTS, DEVICE_LIMITS, validateDeviceConfig } from './runtime-config.js';
import { resolveProfile } from './profiles/index.js';
import { AsrAdapter } from './asr.js';
import { TtsAdapter } from './tts.js';

const ENV_PROMPT_FILE = fileURLToPath(new URL('./RUNTIME_PROMPT.md', import.meta.url));
const ROUND_TEXT_LIMIT = 200_000;
const NOOP_LOG = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  return Number.isInteger(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

async function closeServer(server) {
  if (!server) return;
  await new Promise((resolve) => {
    let done = false;
    let timer;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      // Closing the hub asks peers to close gracefully; terminate any peer that never replies.
      for (const socket of server.clients || []) {
        try { socket.terminate?.(); } catch { /* peer already closed */ }
      }
      finish();
    }, 1500);
    timer.unref?.();
    try { server.close(finish); } catch { finish(); }
  });
}

export class DeviceWorldRuntime {
  constructor(cfg = {}, ctx = {}, deps = {}, options = {}) {
    this.cfg = cfg && typeof cfg === 'object' ? cfg : {};
    this.ctx = ctx && typeof ctx === 'object' ? ctx : {};
    this.deps = deps && typeof deps === 'object' ? deps : {};
    this.id = options.id || 'absolute-solver';
    this.label = options.label || 'Absolute Solver';
    this.defaults = { ...DEVICE_DEFAULTS, ...options.defaults };
    this.configGroup = options.configGroup || DEVICE_CONFIG_GROUP;
    this.toolPrefix = String(options.toolPrefix || 'solver').replace(/_+$/, '');
    this.promptFile = options.promptFile || ENV_PROMPT_FILE;
    this.profile = typeof options.profile === 'string'
      ? resolveProfile(options.profile)
      : options.profile || resolveProfile(this.value('profile'));
    this.host = null;
    this.hub = null;
    this.server = null;
    this.serverState = 'offline';
    this.serverPort = null;
    this.lastError = null;
    this.roundText = '';
    this.roundTextOverflow = false;
    this.eventLogPath = '';
    this.factChain = Promise.resolve();
  }

  async start(host) {
    if (this.server || this.hub) throw new Error(`${this.label} 中控已经启动`);
    validateDeviceConfig({ ...this.defaults, ...this.cfg, profile: this.profile.id });
    this.host = host;
    this.lastError = null;
    const log = host?.log || NOOP_LOG;
    const bind = String(this.value('bind'));
    const port = Number(this.value('port'));
    const token = String(this.value('token') || '');
    const maxFrameBytes = Number(this.value('maxFrameBytes'));
    this.eventLogPath = this.resolveDataPath(String(this.value('eventLogPath') || ''));
    const approvalsPath = this.resolveDataPath(`${this.id}-approvals.json`);
    const approvals = this.deps.createApprovals?.(approvalsPath) || new ApprovalStore(approvalsPath);
    const asrOptions = {
      url: String(this.value('asrUrl') || ''),
      model: String(this.value('asrModel') || ''),
      token: this.secret(String(this.value('asrTokenSecret') || '')),
    };
    const ttsOptions = {
      url: String(this.value('ttsUrl') || ''),
      model: String(this.value('ttsModel') || ''),
      voice: String(this.value('ttsVoice') || ''),
      token: this.secret(String(this.value('ttsTokenSecret') || '')),
    };
    const asr = this.deps.createAsr?.(asrOptions) || new AsrAdapter(asrOptions);
    const tts = this.deps.createTts?.(ttsOptions) || new TtsAdapter(ttsOptions);
    const settings = { maxFrameBytes, token };
    for (const [key, [min, max]] of Object.entries(DEVICE_LIMITS)) {
      if (key === 'port' || key === 'maxFrameBytes') continue;
      Object.defineProperty(settings, key, {
        enumerable: true,
        get: () => clampInt(this.value(key), this.defaults[key], min, max),
      });
    }

    try {
      this.hub = new DeviceHub({
        settings,
        serverName: this.profile.serverName,
        helloDefaults: this.profile.helloDefaults,
        log, asr, tts, approvals,
        pushUserMessage: (input) => this.pushUserMessage(input),
        fact: (type, data) => this.fact(type, data),
      });
      this.hub.setServerInfo({ state: 'starting', bind, port });
      const createServer = this.deps.createServer || ((options) => new WebSocketServer(options));
      const server = createServer({
        host: bind, port,
        maxPayload: Math.max(64 * 1024, maxFrameBytes * 4),
        clientTracking: true,
      });
      this.server = server;
      this.serverState = 'starting';
      server.on('connection', (socket, request) => this.hub?.attach(socket, request));
      server.on('error', (error) => {
        this.lastError = error instanceof Error ? error.message : String(error);
        log.error?.(`${this.label} WebSocket 服务错误`, { err: error });
      });
      await new Promise((resolve, reject) => {
        const onListening = () => {
          server.removeListener?.('error', onError);
          resolve();
        };
        const onError = (error) => {
          server.removeListener?.('listening', onListening);
          reject(error);
        };
        server.once('listening', onListening);
        server.once('error', onError);
      });
      this.serverPort = server.address?.()?.port ?? port;
      this.serverState = 'online';
      this.hub.setServerInfo({ state: 'online', bind, port: this.serverPort });
      log.info?.(`${this.label} 中控已监听`, {
        bind, port: this.serverPort, maxFrameBytes, token: token ? 'set' : 'absent',
      });
      this.fact('server.listen', { bind, port: this.serverPort, maxFrameBytes, profile: this.profile.id });
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      await this.stop();
      throw error;
    }
  }

  async stop() {
    const server = this.server;
    const hub = this.hub;
    this.server = null;
    this.hub = null;
    this.serverState = 'offline';
    this.roundText = '';
    this.roundTextOverflow = false;
    try { hub?.close(); } catch (error) {
      this.host?.log?.warn?.(`关闭 ${this.label} 中控时出错`, { err: error });
    }
    await closeServer(server);
    if (server) this.fact('server.close', { port: this.serverPort });
    await this.factChain;
  }

  // ── Core 契约 ───────────────────────────────────────────────────────

  envPromptVars() {
    const state = this.hub?.state();
    if (!state) {
      return {
        [`${this.id}.status`]: '中控尚未启动。',
        [`${this.id}.devices`]: '没有在线设备。',
        [`${this.id}.audio`]: '上行 ASR 与下行 TTS 都未启用。',
        [`${this.id}.tools`]: `设备离线时 ${this.toolName('notify')} 不会伪造成功，${this.toolName('confirm')} 直接返回拒绝。`,
      };
    }
    const devices = state.devices.filter((device) => device.state === 'ready');
    const clients = devices.length
      ? devices.map((device) => `${device.deviceId} (${device.deviceKind}, fw ${device.fw})`).join('；')
      : '没有已就绪设备。';
    return {
      [`${this.id}.status`]: `WebSocket ${state.state} · ${state.bind}:${state.port} · 单帧上限 ${state.maxFrameBytes} B`,
      [`${this.id}.devices`]: `${devices.length} 台就绪：${clients}`,
      [`${this.id}.audio`]: state.asr.enabled
        ? (state.tts.enabled ? '上行 ASR 与下行 TTS 已配置；录音与放音互斥，先结束录音再放音。' : '上行 ASR 已配置；下行 TTS 未配置。')
        : (state.tts.enabled ? '下行 TTS 已配置；上行 ASR 未配置。' : '上行 ASR 与下行 TTS 都未配置。'),
      [`${this.id}.tools`]: `${this.toolName('notify')} 把通知推到发起设备并等 notice_ack；${this.toolName('confirm')} 绑定动作摘要并返回 digest/nonce，高风险只允许同意一次；${this.toolName('speak')} 下行 TTS 并等 playback_ack。`,
    };
  }

  tools() {
    const tools = [
      {
        name: this.toolName('notify'),
        tags: ['act'],
        description: '把一条通知推到发起设备的屏幕，并等待设备 notice_ack。默认只发发起设备；broadcast 只用于明确非敏感的公开状态。返回真实 sent/acked/timedOut，不把“发出”写成“已显示”。',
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
        handler: async (args) => {
          const text = String(args.text || '');
          if (!text) throw new Error('text 不能为空');
          const hub = this.hub;
          if (!hub) throw new Error(`${this.label} 中控尚未启动`);
          const result = await hub.notify({
            title: String(args.title || ''),
            text,
            level: ['info', 'warn', 'error'].includes(args.level) ? args.level : 'info',
            broadcast: args.broadcast === true,
          });
          let speech = null;
          if (args.speak === true) {
            speech = hub.tts.enabled ? await hub.speak(text) : { ok: false, error: 'tts_unavailable' };
          }
          return JSON.stringify({ ...result, speech });
        },
      },
      {
        name: this.toolName('confirm'),
        tags: ['act'],
        barrierAfter: true,
        description: '请求发起设备审批一个规范化动作。返回 decision、digest、nonce；执行端必须在产生副作用前 consumeApproval，且执行内容必须与 action 摘要一致。高风险动作只给 1=同意一次 / 2=拒绝，禁止本会话/永久。没有设备、超时或断开都按拒绝返回。',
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
        handler: async (args) => {
          const hub = this.hub;
          if (!hub) return JSON.stringify({ decision: 'deny', reason: 'hub_offline' });
          const result = await hub.requestConfirm({
            action: args.action,
            allowRemember: args.allowRemember !== false,
            timeoutMs: args.timeoutMs,
          });
          return JSON.stringify(result);
        },
      },
      {
        name: this.toolName('devices'),
        tags: ['read'],
        description: '读取中控连接事实：在线设备、发起设备、能力、录音放音状态、最近阶段、待确认/待 L2 回执。不返回 token。',
        parameters: { type: 'object', additionalProperties: false, properties: {} },
        handler: async () => JSON.stringify(this.hub?.state() ?? {
          state: this.serverState,
          devices: [],
          ready: 0,
          asr: { enabled: false },
          tts: { enabled: false },
          approvals: [],
        }),
      },
      {
        name: this.toolName('speak'),
        tags: ['act'],
        description: '把一段文本合成为 PCM16/16 kHz/mono，通过发起设备扬声器播放，并等待 playback_ack。没有配置 TTS、录音中或扬声器忙时明确失败，不抢占；没有回执按失败返回。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            text: { type: 'string', description: '要朗读的文本；桥不截断。' },
          },
          required: ['text'],
        },
        handler: async (args) => {
          const text = String(args.text || '');
          if (!text) throw new Error('text 不能为空');
          if (!this.hub?.tts?.enabled) throw new Error('TTS 未配置');
          const result = await this.hub.speak(text);
          if (!result.ok) throw new Error(result.error);
          return JSON.stringify(result);
        },
      },
    ];
    return tools;
  }

  /**
   * 主 session 的输出旁路。Core 每批投递时现取；没有 ready 设备就返回 undefined，
   * 下游不会为一条空管道做工作。
   *
   * `roundText` 只为 ttsAuto 服务：累积本轮正文，onRoundEnd 时整段合成。它不参与
   * delta 下屏——下屏是逐增量转发的，不等待整轮。超过 200k 字符后停止累积并标记
   * overflow；本轮 ttsAuto 会跳过，不朗读半句。这不会截断设备已经收到的 delta。
   */
  outputTap() {
    if (!this.hub || !this.hub.originSession()) {
      // 没有发起设备时不往外发；不把上一轮的正文当本轮朗读。
      this.roundText = '';
      this.roundTextOverflow = false;
      return undefined;
    }
    return {
      onEvent: (event) => {
        if (event?.type === 'response.output_text.delta' || event?.type === 'response.refusal.delta') {
          const text = typeof event.delta === 'string' ? event.delta : '';
          if (!text) return;
          const refusal = event.type === 'response.refusal.delta';
          this.hub?.streamDelta(text, refusal ? { refusal: true } : {});
          if (this.roundText.length < ROUND_TEXT_LIMIT) {
            this.roundText += text;
            if (this.roundText.length >= ROUND_TEXT_LIMIT) this.roundTextOverflow = true;
          } else {
            this.roundTextOverflow = true;
          }
        }
      },
      externalizes: (event) => (
        event?.type === 'response.output_text.delta'
        || event?.type === 'response.refusal.delta'
        || (event?.type === 'response.output_item.added' && event.item?.type === 'function_call')
      ),
      onRoundEnd: () => {
        this.hub?.streamRoundEnd();
        const text = this.roundText;
        const overflow = this.roundTextOverflow;
        this.roundText = '';
        this.roundTextOverflow = false;
        if (!overflow && this.value('ttsAuto') === true && text.trim() && this.hub?.tts?.enabled) {
          void this.hub.speak(text);
        }
      },
      onAbort: (reason) => {
        this.hub?.streamAbort(reason);
        this.roundText = '';
        this.roundTextOverflow = false;
      },
    };
  }

  onRunPhase(phase) {
    this.hub?.streamPhase(phase);
  }

  webUi(language = 'zh') {
    const isEn = String(language).startsWith('en');
    const state = this.hub?.state() ?? {
      state: this.serverState,
      bind: String(this.value('bind') || this.defaults.bind),
      port: this.serverPort,
      maxFrameBytes: this.value('maxFrameBytes'),
      devices: [],
      ready: 0,
      recording: 0,
      speakerBusy: false,
      pendingConfirms: [],
      asr: { enabled: false },
      tts: { enabled: false },
      approvals: [],
      lastPhase: null,
    };
    return {
      label: isEn && this.id === 'cardputer' ? 'Cardputer' : this.label,
      config: [this.configGroup],
      lamps: [
        {
          label: isEn ? 'Socket' : '服务端',
          state: state.state === 'online' ? 'online' : this.lastError ? 'error' : 'offline',
          hint: this.lastError || `${state.bind}:${state.port ?? '—'}`,
        },
        {
          label: isEn ? 'Devices' : '设备',
          state: state.ready > 0 ? 'online' : state.devices.length > 0 ? 'loading' : 'offline',
          hint: `${state.ready}/${state.devices.length}`,
        },
        {
          label: 'ASR',
          state: state.asr.enabled ? 'online' : 'offline',
          hint: state.asr.enabled ? (isEn ? 'configured' : '已配置') : (isEn ? 'not configured' : '未配置'),
        },
        {
          label: 'TTS',
          state: state.tts.enabled ? 'online' : 'offline',
          hint: state.tts.enabled ? (isEn ? 'configured' : '已配置') : (isEn ? 'not configured' : '未配置'),
        },
      ],
      badges: [
        { label: isEn ? 'Port' : '端口', value: state.port ?? '—', tone: 'plain' },
        { label: isEn ? 'Frame' : '单帧', value: `${state.maxFrameBytes} B`, tone: 'plain' },
        { label: isEn ? 'Pending' : '待审批', value: state.pendingConfirms.length, tone: state.pendingConfirms.length ? 'on' : 'plain' },
      ],
      promptDocs: [
        {
          key: `worlds.${this.id}.${this.id === 'cardputer' ? 'envPrompt' : 'devicePrompt'}`,
          title: isEn ? `${this.id === 'cardputer' ? 'Cardputer' : this.label} link` : `${this.label} · 通信契约`,
          description: isEn
            ? 'How device messages arrive and how to push notices and approvals back.'
            : '设备消息怎么进来，通知与审批怎么回到设备。',
          path: this.promptFile,
          role: 'envPrompt',
          vars: [
            { name: `${this.id}.${this.id === 'absolute-solver' ? 'transport' : 'status'}`, description: isEn ? 'Socket state and frame budget' : '服务端状态与单帧预算' },
            { name: `${this.id}.devices`, description: isEn ? 'Ready devices' : '已就绪设备' },
            { name: `${this.id}.audio`, description: isEn ? 'ASR/TTS availability' : 'ASR/TTS 可用性' },
            { name: `${this.id}.tools`, description: isEn ? 'How to use the tools' : '工具使用规则' },
          ],
        },
      ],
    };
  }

  // ── 内部 ────────────────────────────────────────────────────────────

  toolName(name) {
    return `${this.toolPrefix}_${name}`;
  }

  value(key) {
    const value = this.cfg?.[key];
    return value === undefined || value === null ? this.defaults[key] : value;
  }

  secret(name) {
    if (!name) return '';
    try {
      return String(this.ctx.secret?.(name) || '');
    } catch {
      return '';
    }
  }

  resolveDataPath(name) {
    if (!name) return '';
    return isAbsolute(name) ? name : join(this.ctx.dataDir || process.cwd(), name);
  }

  async pushUserMessage({ text, mode, deviceId, deviceKind, msgId, via }) {
    const envelope = await this.host.pushEvent({
      type: `${this.id}.message`,
      ts: new Date().toISOString(),
      source: this.id,
      origin: 'internal',
      text,
      senderKey: this.profile.senderKeyFor(deviceKind),
      meta: {
        deviceId,
        deviceKind,
        msgId: msgId ?? null,
        via,
      },
    }, { trigger: mode === 'queue' ? 'piggyback' : 'interrupt' });
    return envelope;
  }

  fact(type, data = {}) {
    if (!this.eventLogPath) return;
    const eventLogPath = this.eventLogPath;
    const line = JSON.stringify({
      at: new Date().toISOString(),
      type,
      ...data,
    });
    // 串行写：审计事实的先后顺序不能被并发 appendFile 打乱。
    this.factChain = this.factChain
      .then(() => mkdir(dirname(eventLogPath), { recursive: true }))
      .then(() => appendFile(eventLogPath, `${line}\n`, 'utf8'))
      .catch((error) => {
        this.host?.log?.warn?.(`${this.label} 事件日志写入失败`, { err: error });
      });
  }
}
