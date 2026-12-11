/**
 * World-owned WebSocket transport and Coo hooks over the portable DeviceHub.
 * Profiles only inject firmware dialect/identity. No protocol mechanism is copied here.
 * Device input goes through host.pushEvent; output/phase hooks never await network I/O.
 */
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { DeviceHub } from 'absolute-solver-core';
import { DEVICE_CONFIG_GROUP, DEVICE_DEFAULTS, DEVICE_LIMITS, validateDeviceConfig } from './runtime-config.js';
import { resolveProfile } from './profiles/index.js';
import { AsrAdapter } from './asr.js';
import { TtsAdapter } from './tts.js';

const ENV_PROMPT_FILE = fileURLToPath(new URL('./RUNTIME_PROMPT.md', import.meta.url));
const ROUND_TEXT_LIMIT = 200_000;
const NOOP_LOG = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

export function clampInt(value, fallback, min, max) {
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
        log, asr, tts,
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
        [`${this.id}.tools`]: `设备离线时 ${this.toolName('notify')} 明确失败。机器人工具只返回 accepted；开始、完成、失败只从 absolute-solver.robot-event 获知。`,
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
      [`${this.id}.tools`]: `${this.toolName('notify')} 把通知推到发起设备并等 notice_ack；${this.toolName('speak')} 下行 TTS 并等 playback_ack。${this.value('ttsAuto') === true ? '自动朗读已开启，不要再调用 speak 重复播放正文。' : ''} 机器人工具只返回 accepted；开始、完成、失败只从 absolute-solver.robot-event 获知。`,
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
        name: this.toolName('devices'),
        tags: ['read'],
        description: '读取中控连接事实：在线设备、发起设备、录音放音状态和最近阶段。机器人结果只从 absolute-solver.robot-event 获知，这里没有任务状态查询。',
        parameters: { type: 'object', additionalProperties: false, properties: {} },
        handler: async () => JSON.stringify(this.hub?.state() ?? {
          state: this.serverState,
          devices: [],
          ready: 0,
          asr: { enabled: false },
          tts: { enabled: false },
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
   * Persona text streams immediately. Optional auto speech keeps one bounded
   * round buffer and synthesizes it once at round end through the existing
   * `TtsAdapter.synthesize()`; machine announcements never travel through here.
   */
  outputTap() {
    if (!this.hub || !this.hub.originSession()) return undefined;
    let roundText = '';
    const autoSpeech = () => this.value('ttsAuto') === true && this.hub?.tts?.enabled === true;
    return {
      onEvent: (event) => {
        if (event?.type !== 'response.output_text.delta' && event?.type !== 'response.refusal.delta') return;
        const text = typeof event.delta === 'string' ? event.delta : '';
        if (!text) return;
        this.hub?.streamDelta(text, event.type === 'response.refusal.delta' ? { refusal: true } : {});
        if (!autoSpeech()) return;
        if (roundText.length < ROUND_TEXT_LIMIT) roundText += text.slice(0, ROUND_TEXT_LIMIT - roundText.length);
      },
      externalizes: (event) => (
        event?.type === 'response.output_text.delta'
        || event?.type === 'response.refusal.delta'
        || (event?.type === 'response.output_item.added' && event.item?.type === 'function_call')
      ),
      onRoundEnd: () => {
        this.hub?.streamRoundEnd();
        const text = roundText;
        roundText = '';
        if (!autoSpeech() || !text.trim()) return;
        void this.hub.speak(text).then((result) => {
          if (!result?.ok) this.fact('persona.speech_failed', { reason: result?.error ?? 'unknown' });
        }).catch((error) => {
          this.fact('persona.speech_failed', { reason: error instanceof Error ? error.message : 'unknown' });
        });
      },
      onAbort: (reason) => {
        roundText = '';
        this.hub?.streamAbort(reason);
      },
    };
  }

  onRunPhase(phase) {
    this.hub?.streamPhase(phase);
  }

  /**
   * Read-only view of what the hub sees. It is assembled from the hub's own snapshot, so the
   * panel costs a copy and never inserts itself between a device and the persona.
   */
  monitorSnapshot() {
    const state = this.hub?.state() ?? {};
    const devices = Array.isArray(state.devices) ? state.devices : [];
    return {
      at: new Date().toISOString(),
      transport: {
        state: state.state ?? this.serverState,
        bind: state.bind ?? this.value('bind'),
        port: state.port ?? this.serverPort,
        maxFrameBytes: state.maxFrameBytes ?? this.value('maxFrameBytes'),
      },
      devices: devices.map((device) => ({
        deviceId: device.deviceId ?? null,
        kind: device.kind ?? device.deviceKind ?? null,
        state: device.state ?? null,
        ready: device.ready === true,
        simulated: device.simulated === true,
        caps: Array.isArray(device.caps) ? device.caps : [],
      })),
      ready: state.ready ?? 0,
      recording: state.recording ?? 0,
      speakerBusy: state.speakerBusy === true,
      conversationActive: state.conversationActive === true,
      asr: state.asr ?? { enabled: false },
      tts: state.tts ?? { enabled: false },
      phase: state.lastPhase ?? null,
      pending: {
        notices: Array.isArray(state.pendingNotices) ? state.pendingNotices.length : 0,
        playbacks: Array.isArray(state.pendingPlaybacks) ? state.pendingPlaybacks.length : 0,
      },
    };
  }

  invokeMonitor(panel, method) {
    if (panel !== 'monitor') throw new Error('unknown_panel');
    if (method !== 'snapshot') throw new Error('unknown_method');
    return this.monitorSnapshot();
  }

  streamMonitor(panel, socket) {
    if (panel !== 'monitor') { socket.close('unknown_panel'); return; }
    const push = () => {
      try { socket.send(JSON.stringify(this.monitorSnapshot())); } catch { /* the socket is gone */ }
    };
    push();
    const timer = setInterval(push, 1000);
    timer.unref?.();
    socket.onClose(() => clearInterval(timer));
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
      asr: { enabled: false },
      tts: { enabled: false },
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
      ],
      panels: [
        {
          id: 'monitor',
          title: isEn ? 'Link monitor' : '链路监控',
          description: isEn
            ? 'Read-only facts about devices, events and transport. It never sits in the forwarding path.'
            : '设备、事件与传输的实时事实。只读，不进入转发路径。',
          getMethods: ['snapshot'],
        },
      ],
      invoke: (panel, method) => this.invokeMonitor(panel, method),
      stream: (panel, socket) => this.streamMonitor(panel, socket),
      promptDocs: [
        {
          key: `worlds.${this.id}.${this.id === 'cardputer' ? 'envPrompt' : 'devicePrompt'}`,
          title: isEn ? `${this.id === 'cardputer' ? 'Cardputer' : this.label} link` : `${this.label} · 通信契约`,
          description: isEn
            ? 'How device messages arrive and how notices return to the device.'
            : '设备消息怎么进来，通知怎么回到设备。',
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
