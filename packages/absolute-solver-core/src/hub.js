/**
 * 多条设备连接的中控。
 *
 * 这一层不依赖 Cortico：它只认连接、消息、音频和事实。World 负责把它接到
 * `WorldHost.pushEvent` / `outputTap` / `onRunPhase`。MicroDuck 或别的设备只要
 * 说同一套线协议，就能共用这里，不需要另写一套状态机。
 *
 * 受众（2026-11-27 正典）：
 *   O1 delta / phase / notice / TTS 默认只发给发起本轮对话的设备。
 *   O2 只有显式 broadcast 且非敏感的 notice 才允许发给所有 display 设备。
 *   O3 在线不等于有人；前台设备的 L2 回执才算送达。
 *
 * L2 证据：
 *   L1 notice → 设备 notice_ack
 *   L2 TTS → 设备 playback_ack
 *   机器人动作结果由 World 转发原生语义事件，不进入设备回执通路。
 *
 * 音频不变量：
 *   U1 录音窗口打开时拒绝放音；放音期间拒绝 audio_start。
 *   U2 TTS 超过 audioMaxSeconds 的字节预算时拒绝，不截断后播放。
 *   U3 ASR 失败原样报给设备，不编造转写文本。
 */

import { randomUUID } from 'node:crypto';
import { AUDIO_BYTES_PER_SECOND, CLOSE, MAX_FRAME_BYTES, MIN_FRAME_BYTES, SERVER_NAME } from './protocol.js';
import { durationMsForPcm } from './audio.js';
import { DeviceSession } from './session.js';
import { DEFAULT_SETTINGS } from './settings.js';

const CLEANUP_MS = 10 * 60 * 1000;

function randomId() {
  return randomUUID().replace(/-/g, '').slice(0, 16);
}

export class DeviceHub {
  constructor({
    settings = {},
    serverName = SERVER_NAME,
    helloDefaults = {},
    log,
    asr = { enabled: false },
    tts = { enabled: false },
    pushUserMessage = async () => { throw new Error('message_handler_unavailable'); },
    fact,
  } = {}) {
    // Keep consumers' live getters (timeouts can change while a world is running).
    this.settings = Object.defineProperties({ ...DEFAULT_SETTINGS }, Object.getOwnPropertyDescriptors(settings));
    if (!Number.isInteger(this.settings.maxFrameBytes)
        || this.settings.maxFrameBytes < MIN_FRAME_BYTES
        || this.settings.maxFrameBytes > MAX_FRAME_BYTES) {
      throw new Error(`maxFrameBytes must be an integer from ${MIN_FRAME_BYTES} to ${MAX_FRAME_BYTES}`);
    }
    this.serverName = serverName;
    this.helloDefaults = { deviceKind: 'generic', caps: ['text'], ...helloDefaults };
    this.logger = log;
    this.asr = asr;
    this.tts = tts;
    this.pushUserMessage = pushUserMessage;
    this.factSink = fact || (() => {});

    this.sessions = new Set();
    this.acks = new Map();
    this.pendingNotices = new Map();
    this.pendingPlaybacks = new Map();
    this.pendingAsr = new Map();
    this.originDeviceId = null;
    this.originConnection = null;
    this.conversationActive = false;
    this.lastPhase = null;
    this.lastPhaseKey = '';
    this.speakerBusy = false;
    this.speakerTimer = null;
    this.serverInfo = { state: 'offline', bind: '', port: null };
    this.closed = false;

    this.cleanupTimer = setInterval(() => this.#cleanup(), CLEANUP_MS);
    this.cleanupTimer.unref?.();
  }

  // ── 连接 ────────────────────────────────────────────────────────────

  attach(socket, request) {
    if (this.closed) {
      try {
        socket.send(JSON.stringify({ type: 'error', code: 'shutdown', message: '中控正在关闭' }));
      } catch {
        // socket may already be gone
      }
      socket.close(CLOSE.goingAway, 'shutdown');
      return null;
    }
    if (this.sessions.size >= this.settings.maxClients) {
      try {
        socket.send(JSON.stringify({
          type: 'error',
          code: 'busy',
          message: `连接数已满（${this.settings.maxClients}）`,
        }));
      } catch {
        // ignore
      }
      socket.close(CLOSE.busy, 'busy');
      return null;
    }

    const remoteAddress = request?.socket?.remoteAddress || '';
    const session = new DeviceSession(this, socket, { remoteAddress });
    this.sessions.add(session);
    this.fact('device.open', { remote: remoteAddress });
    return session;
  }

  register(session) {
    // 复制一份再遍历：close() 会从 sessions 里删除当前连接，直接遍历 Set 容易跳过邻居。
    for (const other of [...this.sessions]) {
      if (other === session) continue;
      if (other.state === 'ready' && other.deviceId === session.deviceId) {
        other.close(CLOSE.replaced, 'replaced');
        this.log('info', '同一设备重新连接，旧连接关闭', { deviceId: session.deviceId });
      }
    }
    this.log('info', '设备已就绪', {
      deviceId: session.deviceId,
      deviceKind: session.deviceKind,
      remote: session.remoteAddress,
    });
    return !this.closed;
  }

  unregister(session) {
    this.sessions.delete(session);
  }

  sessionClosed(session) {
    this.cancelAsr(session);
    for (const [noticeId, pending] of [...this.pendingNotices.entries()]) {
      if (!pending.targets.delete(session)) continue;
      pending.acked.delete(session);
      if (pending.targets.size === 0) pending.finish();
      this.log('info', '通知 L2 等待中的设备已断开', { noticeId, deviceId: session.deviceId });
    }
    for (const [playbackId, pending] of [...this.pendingPlaybacks.entries()]) {
      if (pending.session !== session) continue;
      pending.finish({ ok: false, error: 'device_offline' });
      this.log('info', '播放 L2 等待中的设备已断开', { playbackId, deviceId: session.deviceId });
    }
  }

  readySessions() {
    return [...this.sessions].filter((session) => session.state === 'ready');
  }

  get readyCount() {
    return this.readySessions().length;
  }

  setServerInfo(info) {
    this.serverInfo = { ...this.serverInfo, ...info };
  }

  setOrigin(session) {
    if (!session?.deviceId) return false;
    if (this.conversationActive && this.originConnection !== session) return false;
    this.originDeviceId = session.deviceId;
    this.originConnection = session;
    return true;
  }

  originSession() {
    if (!this.originDeviceId) return null;
    // A reconnect must not inherit an in-flight round belonging to an old connection.
    if (this.conversationActive) {
      return this.originConnection?.state === 'ready' && this.sessions.has(this.originConnection)
        ? this.originConnection : null;
    }
    return this.readySessions().find((session) => session.deviceId === this.originDeviceId) || null;
  }

  isOrigin(session) {
    return this.originSession() === session;
  }

  claimConversation(session) {
    if (!this.setOrigin(session)) return false;
    this.conversationActive = true;
    return true;
  }

  releaseConversation() {
    this.conversationActive = false;
  }

  // ── 模型输出与阶段 ──────────────────────────────────────────────────

  streamDelta(text, extra = {}) {
    if (typeof text !== 'string' || text === '') return 0;
    const target = this.originSession();
    if (!target) return 0;
    return target.sendDelta(text, extra) > 0 ? 1 : 0;
  }

  streamPhase(phase) {
    const normalized = {
      state: phase.state,
      ...(phase.round === undefined ? {} : { round: phase.round }),
      running: Array.isArray(phase.running) ? phase.running : [],
      ...(phase.retryAt ? { retryAt: phase.retryAt } : {}),
      enteredAt: phase.enteredAt || new Date().toISOString(),
    };
    const key = JSON.stringify(normalized);
    this.lastPhase = normalized;
    if (key === this.lastPhaseKey) {
      if (normalized.state === 'idle') this.releaseConversation();
      return 0;
    }
    this.lastPhaseKey = key;
    const target = this.originSession();
    const sent = target?.sendPhase(normalized) ? 1 : 0;
    // A model round can end with tool calls; only the run's idle phase releases routing.
    if (normalized.state === 'idle') this.releaseConversation();
    return sent;
  }

  streamRoundEnd() {
    this.originSession()?.sendRoundEnd();
  }

  streamAbort(reason) {
    this.originSession()?.sendAbort(reason);
  }

  // ── 设备消息 ────────────────────────────────────────────────────────

  async handleUserMessage(session, message) {
    const wasActive = this.conversationActive;
    if (!this.claimConversation(session)) return { ok: false, error: 'conversation_busy' };
    let envelope;
    try {
      envelope = await this.pushUserMessage({
        text: message.text,
        mode: message.mode,
        deviceId: session.deviceId,
        deviceKind: session.deviceKind,
        msgId: message.id,
        via: 'text',
      });
    } catch (error) {
      if (!wasActive) this.releaseConversation();
      throw error;
    }
    this.fact('device.message', {
      deviceId: session.deviceId,
      deviceKind: session.deviceKind,
      msgId: message.id,
      mode: message.mode,
      chars: [...message.text].length,
      bytes: Buffer.byteLength(message.text, 'utf8'),
      cursor: envelope?.cursor ?? null,
    });
    return { ok: true, cursor: envelope?.cursor };
  }


  // ── 通知（L2） ──────────────────────────────────────────────────────

  /**
   * 发通知并等 notice_ack。默认只发发起设备；broadcast 仅用于非敏感公开状态。
   * 返回真实 sent/acked/timedOut，不把“发出”写成“已显示”。
   */
  notify({ id, title = '', text = '', level = 'info', broadcast = false, timeoutMs } = {}) {
    if (typeof text !== 'string' || text.length === 0) {
      return Promise.resolve({ noticeId: null, sent: 0, acked: 0, timedOut: 0, devices: [] });
    }
    const targets = broadcast
      ? this.readySessions().filter((session) => session.caps.has('display'))
      : [this.originSession()].filter((session) => session?.caps.has('display'));
    if (targets.length === 0) {
      return Promise.resolve({ noticeId: id || null, sent: 0, acked: 0, timedOut: 0, devices: [] });
    }

    const noticeId = id || randomId();
    const pending = {
      targets: new Set(targets),
      sent: new Set(),
      acked: new Set(),
      finish: null,
    };
    const budget = Math.max(500, Math.min(Number(timeoutMs) || this.settings.noticeAckTimeoutMs, 60_000));
    const timer = setTimeout(() => pending.finish(), budget);
    timer.unref?.();

    return new Promise((resolve) => {
      pending.finish = () => {
        if (!this.pendingNotices.has(noticeId)) return;
        this.pendingNotices.delete(noticeId);
        clearTimeout(timer);
        const sentSessions = [...pending.sent];
        const devices = sentSessions.map((session) => ({
          deviceId: session.deviceId,
          acked: pending.acked.has(session),
          simulated: session.simulated,
        }));
        const result = {
          noticeId,
          broadcast,
          sent: sentSessions.length,
          acked: pending.acked.size,
          timedOut: sentSessions.length - pending.acked.size,
          devices,
        };
        this.fact('notice.result', {
          noticeId,
          broadcast,
          sent: result.sent,
          acked: result.acked,
          timedOut: result.timedOut,
          devices: result.devices,
        });
        resolve(result);
      };

      this.pendingNotices.set(noticeId, pending);
      for (const session of targets) {
        const frame = session.sendNotice({ id: noticeId, title, text, level });
        if (frame.frames > 0) pending.sent.add(session);
        else pending.targets.delete(session);
      }
      if (pending.sent.size === 0 || pending.targets.size === 0) pending.finish();
    });
  }

  handleNoticeAck(session, message) {
    const pending = this.pendingNotices.get(message.id);
    if (!pending) return;
    if (!pending.targets.has(session)) return;
    pending.acked.add(session);
    this.fact('notice.ack', {
      noticeId: message.id,
      deviceId: session.deviceId,
      simulated: session.simulated,
      displayedAt: message.displayedAt,
    });
    if (pending.acked.size >= pending.targets.size) pending.finish();
  }

  // ── 语音（L2） ──────────────────────────────────────────────────────

  /**
   * 语音下行。目标只取发起设备；发送后等待 playback_ack，超时按未确认失败。
   * speakerBusy 在有效播放完成回执后立即释放；缺回执只等待发送起算的剩余保护期。
   */
  async speak(text, { target = this.originSession(), signal, pcm } = {}) {
    if (pcm === undefined && !this.tts.enabled) return { ok: false, error: 'tts_unavailable' };
    if (this.closed) return { ok: false, error: 'shutdown' };
    if (signal?.aborted) return { ok: false, error: 'aborted' };
    if (this.speakerBusy) return { ok: false, error: 'speaker_busy' };
    if (this.readySessions().some((session) => session.recording)) return { ok: false, error: 'audio_busy' };
    if (!target || target.closed || !target.caps.has('audio')) return { ok: false, error: 'device_offline' };

    const tts = this.tts;
    const source = pcm !== undefined ? (async function* () { yield pcm; })()
      : (async function* () { yield await tts.synthesize(String(text || ''), { signal }); })();
    this.speakerBusy = true;
    let totalBytes = 0;
    const playbacks = [];
    let guardUntil = 0;
    try {
      for await (const segment of source) {
        if (this.closed || target.closed) throw new Error(this.closed ? 'shutdown' : 'device_offline');
        if (signal?.aborted) throw new Error('aborted');
        if (!Buffer.isBuffer(segment) || !segment.length || segment.length % 2) throw new Error('invalid_pcm');
        totalBytes += segment.length;
        const maxBytes = this.settings.audioMaxSeconds * AUDIO_BYTES_PER_SECOND;
        if (totalBytes > maxBytes) throw new Error(`tts_too_long: ${totalBytes} B > ${maxBytes} B`);
        const playbackId = randomId();
        const durationMs = durationMsForPcm(segment.length);
        const ackBudget = Math.max(this.settings.playbackAckTimeoutMs, durationMs + 3000);
        const ack = await this.#waitPlayback(target, playbackId, segment, ackBudget, signal);
        guardUntil = ack.ok ? 0 : ack.guardUntil || 0;
        if (!ack.ok) {
          this.fact('audio.down_failed', { deviceId: target.deviceId, simulated: target.simulated, playbackId, error: ack.error });
          return { ok: false, error: ack.error, playbackId, deviceId: target.deviceId, simulated: target.simulated, playbacks };
        }
        const result = { playbackId, bytes: segment.length, durationMs, acked: true };
        playbacks.push(result);
        this.fact('audio.down', { ...result, deviceId: target.deviceId, simulated: target.simulated });
      }
      if (!playbacks.length) throw new Error('empty_audio');
      return { ok: true, acked: true, playbackId: playbacks.at(-1).playbackId, bytes: totalBytes,
        durationMs: durationMsForPcm(totalBytes), deviceId: target.deviceId, simulated: target.simulated, playbacks };
    } catch (error) {
      const message = signal?.aborted ? 'aborted' : error instanceof Error ? error.message : String(error);
      this.log('warn', 'TTS 或播放失败', { err: error });
      this.fact('audio.down_failed', { deviceId: target.deviceId, simulated: target.simulated, error: message });
      return { ok: false, error: message, deviceId: target.deviceId, simulated: target.simulated, playbacks };
    } finally {
      clearTimeout(this.speakerTimer);
      // 有效完成回执立即释放；失败只等发送起算的剩余保护期。
      const remainingMs = Math.max(0, guardUntil - Date.now());
      this.speakerBusy = remainingMs > 0 && !this.closed && !target.closed;
      if (this.speakerBusy) {
        this.speakerTimer = setTimeout(() => { this.speakerBusy = false; }, remainingMs);
        this.speakerTimer.unref?.();
      }
    }
  }

  #waitPlayback(target, playbackId, pcm, timeoutMs, signal) {
    return new Promise((resolve) => {
      const controller = new AbortController();
      const pending = { session: target, bytes: pcm.length, finish: null };
      let guardUntil = Date.now() + durationMsForPcm(pcm.length) + 500;
      const abort = () => pending.finish({ ok: false, error: 'aborted' });
      const timer = setTimeout(() => pending.finish({ ok: false, error: 'playback_ack_timeout' }), timeoutMs);
      timer.unref?.();
      pending.finish = (result) => {
        if (!this.pendingPlaybacks.delete(playbackId)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        controller.abort();
        resolve({ ...result, guardUntil: result.ok ? 0 : guardUntil });
      };
      this.pendingPlaybacks.set(playbackId, pending);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      target.sendAudio(pcm, { id: playbackId, signal: controller.signal }).then((sent) => {
        if (sent.ok) guardUntil = Date.now() + durationMsForPcm(pcm.length) + 500;
        else pending.finish(sent);
      }).catch((error) => {
        pending.finish({ ok: false, error: error instanceof Error ? error.message : String(error) });
      });
    });
  }

  handlePlaybackAck(session, message) {
    const pending = this.pendingPlaybacks.get(message.id);
    if (!pending || pending.session !== session) return;
    if (message.bytes !== pending.bytes) {
      this.fact('audio.playback_mismatch', {
        playbackId: message.id,
        deviceId: session.deviceId,
        simulated: session.simulated,
        expected: pending.bytes,
        actual: message.bytes,
      });
      pending.finish({ ok: false, error: 'playback_ack_bytes_mismatch' });
      return;
    }
    this.fact('audio.playback_ack', {
      playbackId: message.id,
      deviceId: session.deviceId,
      simulated: session.simulated,
      startedAt: message.startedAt,
      finishedAt: message.finishedAt,
      bytes: message.bytes,
    });
    pending.finish({ ok: true });
  }

  // ── 上行音频 ────────────────────────────────────────────────────────

  startAudio(session, message) {
    if (this.conversationActive && this.originConnection !== session) return { ok: false, error: 'conversation_busy' };
    const result = session.beginRecording();
    if (!result.ok) return { ok: false, error: result.error };
    this.cancelAsr(session);
    this.fact('audio.start', { deviceId: session.deviceId, id: message.id || null, simulated: session.simulated });
    return { ok: true };
  }

  appendAudio(session, buffer) { return session.appendRecording(buffer); }

  endAudio(session, message) {
    const recording = session.takeRecording();
    if (!recording || recording.bytes === 0) return { ok: false, error: 'no audio received' };
    this.cancelAsr(session);
    const job = { controller: new AbortController(), startedAt: performance.now() };
    this.pendingAsr.set(session, job);
    this.fact('audio.end', {
      deviceId: session.deviceId, id: message.id || null, bytes: recording.bytes,
      durationMs: durationMsForPcm(recording.bytes), simulated: session.simulated,
    });
    void this.#finishAsr(session, recording, job);
    return { ok: true };
  }

  cancelAsr(session) {
    const job = this.pendingAsr.get(session);
    if (!job) return false;
    this.pendingAsr.delete(session);
    job.controller.abort();
    return true;
  }

  cancelAudio(session, message) {
    const recordingCancelled = session.cancelRecording();
    const asrCancelled = this.cancelAsr(session);
    this.fact('audio.cancel', { deviceId: session.deviceId, id: message.id || null, cancelled: recordingCancelled || asrCancelled });
    return { ok: true };
  }

  async #finishAsr(session, recording, job) {
    let claimed = false;
    const wasActive = this.conversationActive;
    const current = () => !this.closed && !session.closed && this.sessions.has(session)
      && this.pendingAsr.get(session) === job && !job.controller.signal.aborted;
    try {
      const text = await this.asr.transcribe(recording.pcm, { signal: job.controller.signal });
      if (!current()) return;
      if (!this.claimConversation(session)) throw new Error('conversation_busy');
      claimed = true;
      session.sendTranscript(text);
      const envelope = await this.pushUserMessage({
        text, mode: 'interrupt', deviceId: session.deviceId, deviceKind: session.deviceKind, msgId: null, via: 'asr',
      });
      this.fact('audio.transcript', {
        deviceId: session.deviceId, bytes: recording.bytes, chars: [...text].length,
        cursor: envelope?.cursor ?? null, recognitionMs: performance.now() - job.startedAt, simulated: session.simulated,
      });
    } catch (error) {
      if (claimed && !wasActive) this.releaseConversation();
      if (!current()) return;
      const message = error instanceof Error ? error.message : String(error);
      session.send({ type: 'error', code: 'asr_failed', message });
      this.log('warn', 'ASR 转写失败', { err: error, deviceId: session.deviceId });
      this.fact('audio.asr_failed', { deviceId: session.deviceId, error: message });
    } finally {
      if (this.pendingAsr.get(session) === job) this.pendingAsr.delete(session);
    }
  }

  // ── 查询与关闭 ──────────────────────────────────────────────────────

  state() {
    const devices = [...this.sessions].map((session) => ({
      ...session.snapshot(),
      state: session.state,
    }));
    return {
      ...this.serverInfo,
      protocolVersion: 1,
      maxFrameBytes: this.settings.maxFrameBytes,
      devices,
      ready: this.readyCount,
      originDeviceId: this.originDeviceId,
      conversationActive: this.conversationActive,
      recording: devices.filter((device) => device.recording).length,
      speakerBusy: this.speakerBusy,
      pendingNotices: [...this.pendingNotices.keys()],
      pendingPlaybacks: [...this.pendingPlaybacks.keys()],
      asr: { enabled: this.asr.enabled },
      tts: { enabled: this.tts.enabled },
      lastPhase: this.lastPhase,
    };
  }

  disconnect(deviceId) {
    let count = 0;
    for (const session of [...this.sessions]) {
      if (session.deviceId === deviceId) {
        session.close(CLOSE.goingAway, 'disconnected_by_operator');
        count += 1;
      }
    }
    return count;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.releaseConversation();
    clearInterval(this.cleanupTimer);
    clearTimeout(this.speakerTimer);
    for (const pending of [...this.pendingNotices.values()]) pending.finish();
    for (const pending of [...this.pendingPlaybacks.values()]) pending.finish({ ok: false, error: 'shutdown' });
    for (const session of [...this.sessions]) session.close(CLOSE.goingAway, 'shutdown');
    this.sessions.clear();
    this.acks.clear();
  }

  // ── 幂等缓存与清理 ──────────────────────────────────────────────────

  getCachedAck(key) {
    const entry = this.acks.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.acks.delete(key);
      return null;
    }
    return entry.ack;
  }

  cacheAck(key, ack) {
    this.acks.set(key, { ack, expiresAt: Date.now() + this.settings.idempotencyTtlMs });
  }

  #cleanup() {
    const now = Date.now();
    for (const [key, entry] of this.acks) {
      if (entry.expiresAt <= now) this.acks.delete(key);
    }
  }

  // ── 日志 ────────────────────────────────────────────────────────────

  log(level, message, data) {
    try {
      this.logger?.[level]?.(message, data);
    } catch {
      // logging must never take the hub down
    }
  }

  fact(type, data = {}) {
    try {
      this.factSink(type, data);
    } catch {
      // audit must never take the hub down
    }
  }
}
