/**
 * 一条设备连接。每一帧都按到达顺序处理：文本和二进制共用同一条 promise 链，
 * 这样录音帧不会跑到 audio_start 前面，连续消息也不会因为 pushEvent 的异步而乱序。
 *
 * 连接状态机只有三态：
 *
 *   awaiting_hello ──合法 hello──> ready ──close/fail──> closed
 *          │
 *          └──10 s 内没有 hello / 首帧不是 hello / 版本或 token 错──> closed
 *
 * 不变量：
 *   S1 只有 ready 状态才处理业务帧；hello 之前的所有非 hello 帧都以 4402 关闭。
 *   S2 每条连接有自己的处理链；hub 的全局状态不依赖帧到达的并发顺序。
 *   S3 任何关闭都会 unregister 并唤醒待决审批；不会留下“看不见的监听者”。
 *   S4 出站文本只经 buildTextFrames，绝不直接截断字符串。
 *   S5 录音窗口与放音互斥由 hub 的 speakerBusy + session.recording 共同保证。
 *
 * 这里只管连接、握手、心跳、帧预算和音频窗口；业务动作交给 hub。
 */

import {
  AUDIO_BYTES_PER_SECOND,
  AUDIO_CHUNK_BYTES,
  CLOSE,
  PROTOCOL_VERSION,
  SERVER_NAME,
  buildTextFrames,
  isMessageId,
  parseFrame,
  utf8Bytes,
  validateDeviceMessage,
  validateHello,
} from './protocol.js';
import { chunkPcm } from './audio.js';

const OPEN = 1;

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data.map((item) => Buffer.from(item)));
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return Buffer.from(String(data), 'utf8');
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeReason(value) {
  return String(value || 'closed').slice(0, 120);
}

export class DeviceSession {
  constructor(hub, socket, { remoteAddress = '' } = {}) {
    this.hub = hub;
    this.socket = socket;
    this.remoteAddress = remoteAddress;
    this.state = 'awaiting_hello';
    this.closed = false;

    this.deviceId = null;
    this.deviceKind = null;
    this.fw = null;
    this.simulated = false;
    this.maxFrameBytes = hub.settings.maxFrameBytes;
    this.caps = new Set(hub.helloDefaults?.caps || ['text']);
    this.connectedAt = Date.now();
    this.lastSeen = Date.now();
    this.helloTimer = null;
    this.heartbeatTimer = null;
    this.missedPongs = 0;
    this.recording = null;
    this.chain = Promise.resolve();

    this.helloTimer = setTimeout(() => {
      this.fail('hello_timeout', `连接后 ${hub.settings.helloTimeoutMs} ms 内没有收到合法 hello`, CLOSE.helloTimeout);
    }, hub.settings.helloTimeoutMs);
    this.helloTimer.unref?.();

    socket.on('message', (data, isBinary) => {
      this.lastSeen = Date.now();
      const buffer = toBuffer(data);
      this.chain = this.chain
        .then(() => (isBinary ? this.handleBinary(buffer) : this.handleText(buffer)))
        .catch((error) => {
          this.hub.log('error', '设备帧处理失败', { err: error, deviceId: this.deviceId || null });
          this.fail('internal', '中控处理帧失败', null);
        });
    });
    socket.on('pong', () => {
      this.missedPongs = 0;
    });
    socket.on('close', () => {
      this.handleClose();
    });
    socket.on('error', (error) => {
      this.hub.log('warn', '设备连接错误', { err: error, deviceId: this.deviceId || null });
    });
  }

  // ── 发送 ────────────────────────────────────────────────────────────

  send(frame) {
    if (this.closed || this.socket.readyState !== OPEN) return false;
    let text;
    try {
      text = typeof frame === 'string' ? frame : JSON.stringify(frame);
    } catch (error) {
      this.hub.log('warn', '无法序列化下行帧', { err: error, deviceId: this.deviceId || null });
      return false;
    }
    if (utf8Bytes(text) > this.maxFrameBytes) {
      this.hub.log('warn', '下行帧超过单帧上限，已丢弃', {
        bytes: utf8Bytes(text),
        max: this.maxFrameBytes,
        deviceId: this.deviceId || null,
      });
      return false;
    }
    try {
      this.socket.send(text, (error) => {
        if (error) this.hub.log('warn', '下行帧发送失败', { err: error, deviceId: this.deviceId || null });
      });
      return true;
    } catch (error) {
      this.hub.log('warn', '下行帧发送异常', { err: error, deviceId: this.deviceId || null });
      return false;
    }
  }

  /** 任意长文本都拆成 ≤ maxFrameBytes 的完整 UTF-8 帧；返回发出的帧数。 */
  sendText(base, textKey, text) {
    try {
      const frames = buildTextFrames(base, textKey, text, this.maxFrameBytes);
      let sent = 0;
      for (const frame of frames) {
        if (!this.send(frame)) break;
        sent += 1;
      }
      return sent;
    } catch (error) {
      this.hub.log('warn', '文本帧无法装入预算', { err: error, deviceId: this.deviceId || null });
      return 0;
    }
  }

  sendDelta(text, extra = {}) {
    if (!this.caps.has('text')) return 0;
    return this.sendText({ t: 'delta', ...extra }, 'text', text);
  }

  sendPhase(phase) {
    if (!this.caps.has('text')) return false;
    return this.send({
      t: 'phase',
      state: phase.state,
      ...(phase.round === undefined ? {} : { round: phase.round }),
      running: Array.isArray(phase.running) ? phase.running.slice(0, 16) : [],
      ...(phase.retryAt ? { retryAt: phase.retryAt } : {}),
      enteredAt: phase.enteredAt,
    });
  }

  sendRoundEnd() {
    return this.send({ t: 'round_end' });
  }

  sendAbort(reason) {
    return this.send({ t: 'abort', reason: String(reason || 'aborted') });
  }

  sendNotice({ id, title = '', text = '', level = 'info' }) {
    // `display` 是屏幕能力：只有声明它的设备才收 notice。
    // `text` 是所有设备都必有的基础能力，用于 delta/phase/confirm 正文。
    if (!this.caps.has('display') || !id) return { id: id || null, frames: 0 };
    const titleText = String(title || '');
    // 标题不截断：太长就并进正文，由 buildTextFrames 拆帧。
    const combined = utf8Bytes(titleText) > 64 ? `${titleText}\n${text}` : String(text || '');
    const base = {
      type: 'notice',
      id,
      ...(combined === String(text || '') && titleText ? { title: titleText } : {}),
      level,
    };
    return { id, frames: this.sendText(base, 'text', combined) };
  }

  sendConfirm({ requestId, action, digest, nonce, text, expiresAt, options }) {
    if (!this.caps.has('confirm')) return 0;
    const base = {
      type: 'confirm',
      requestId,
      action,
      digest,
      nonce,
      expiresAt,
      options,
    };
    return this.sendText(base, 'text', String(text || ''));
  }

  sendTranscript(text) {
    return this.sendText({ type: 'transcript_final' }, 'text', String(text || ''));
  }

  /**
   * 下行 PCM：audio_start → 100 ms 二进制块 → audio_end。
   * 100 ms/3200 B 的块远小于 4096 B 单帧上限；`bufferedAmount` 超过 128 KB 时
   * 让出 10 ms，避免慢设备把 Node 内存顶穿。发送过程中连接关闭或 signal 中止，
   * 返回失败而不是假装发完。
   */
  async sendAudio(pcm, { id, signal } = {}) {
    if (!this.caps.has('audio')) return { ok: false, error: 'device_has_no_audio' };
    if (!pcm || pcm.length === 0) return { ok: false, error: 'empty_audio' };
    if (this.closed) return { ok: false, error: 'session_closed' };

    const bytes = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
    this.send({
      type: 'audio_start',
      ...(id ? { id } : {}),
      sampleRate: 16_000,
      format: 'pcm16',
      channels: 1,
      bytes: bytes.length,
    });
    try {
      // 二进制帧也受设备的 maxFrameBytes 约束；取 100 ms 与设备上限的较小者，保持偶数。
      const binaryLimit = Math.max(2, Math.min(AUDIO_CHUNK_BYTES, this.maxFrameBytes - (this.maxFrameBytes % 2)));
      for (const chunk of chunkPcm(bytes, binaryLimit)) {
        if (this.closed || signal?.aborted) return { ok: false, error: 'aborted' };
        while (this.socket.bufferedAmount > 128 * 1024) {
          if (this.closed || signal?.aborted) return { ok: false, error: 'aborted' };
          await wait(10);
        }
        this.socket.send(chunk);
      }
      this.send({ type: 'audio_end', ...(id ? { id } : {}) });
      return { ok: true, bytes: bytes.length };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  // ── 接收 ────────────────────────────────────────────────────────────

  async handleText(buffer) {
    const parsed = parseFrame(buffer, this.hub.settings.maxFrameBytes);
    if (!parsed.ok) {
      if (this.state !== 'ready') {
        this.fail(parsed.code, parsed.message, parsed.close ?? CLOSE.badHello);
        return;
      }
      if (parsed.close) {
        this.send({ type: 'error', code: parsed.code, message: parsed.message });
        this.close(parsed.close, parsed.code);
        return;
      }
      this.send({ type: 'error', code: parsed.code, message: parsed.message });
      return;
    }

    const message = parsed.value;
    if (this.state !== 'ready') {
      if (message.type !== 'hello') {
        this.fail('bad_message', '首帧必须是 hello', CLOSE.badHello);
        return;
      }
      this.handleHello(message);
      return;
    }
    if (message.type === 'hello') {
      this.fail('bad_message', '重复 hello', null);
      return;
    }

    const checked = validateDeviceMessage(message, { caps: this.caps });
    if (!checked.ok) {
      if (isMessageId(message.id)) this.ack(message.id, false, checked.message);
      else this.send({ type: 'error', code: checked.code, message: checked.message });
      return;
    }

    const value = checked.value;
    if (message.type === 'ping') {
      this.send({ type: 'pong', ...(value.id ? { id: value.id } : {}) });
      return;
    }
    if (message.type === 'pong') return;

    if (message.type === 'message') {
      const key = this.cacheKey(value.id);
      const cached = this.hub.getCachedAck(key);
      if (cached) {
        this.send(cached);
        return;
      }
      let result;
      try {
        result = await this.hub.handleUserMessage(this, value);
      } catch (error) {
        this.hub.log('error', '用户消息投递失败', { err: error, deviceId: this.deviceId });
        result = { ok: false, error: 'push_failed' };
      }
      const extra = result.ok && Number.isInteger(result.cursor) ? { cursor: result.cursor } : undefined;
      const ack = this.ack(value.id, result.ok, result.error, extra);
      this.hub.cacheAck(key, ack);
      return;
    }

    if (message.type === 'confirm') {
      const key = this.cacheKey(value.id);
      const cached = this.hub.getCachedAck(key);
      if (cached) {
        this.send(cached);
        return;
      }
      const result = this.hub.handleConfirm(this, value);
      const ack = this.ack(value.id, result.ok, result.error);
      this.hub.cacheAck(key, ack);
      return;
    }

    if (message.type === 'audio_start') {
      const result = this.hub.startAudio(this, value);
      if (value.id) this.ack(value.id, result.ok, result.error);
      return;
    }
    if (message.type === 'audio_end') {
      const result = this.hub.endAudio(this, value);
      if (value.id) this.ack(value.id, result.ok, result.error);
      return;
    }
    if (message.type === 'audio_cancel') {
      const result = this.hub.cancelAudio(this, value);
      if (value.id) this.ack(value.id, result.ok, result.error);
      return;
    }
    if (message.type === 'notice_ack') {
      this.hub.handleNoticeAck(this, value);
      return;
    }
    if (message.type === 'playback_ack') {
      this.hub.handlePlaybackAck(this, value);
      return;
    }
    if (message.type === 'action_result') {
      this.hub.handleActionResult(this, value);
      return;
    }
  }

  async handleBinary(buffer) {
    this.lastSeen = Date.now();
    if (this.state !== 'ready') {
      this.send({ type: 'error', code: 'bad_audio', message: '尚未完成 hello' });
      return;
    }
    if (buffer.length > this.hub.settings.maxFrameBytes) {
      this.send({
        type: 'error',
        code: 'bad_message',
        message: `二进制帧 ${buffer.length} B 超过上限 ${this.hub.settings.maxFrameBytes} B`,
      });
      this.close(CLOSE.oversize, 'oversize');
      return;
    }
    const result = this.hub.appendAudio(this, buffer);
    if (!result.ok) {
      this.send({ type: 'error', code: result.code || 'bad_audio', message: result.message || '音频帧无效' });
      if (result.close) this.close(result.close, 'bad_audio');
    }
  }

  handleHello(message) {
    const result = validateHello(message, {
      ...this.hub.helloDefaults,
      expectedToken: this.hub.settings.token,
      maxFrameBytes: this.hub.settings.maxFrameBytes,
    });
    if (!result.ok) {
      this.send({ type: 'error', code: result.code, message: result.message });
      this.close(result.close ?? CLOSE.badHello, result.code);
      return;
    }

    clearTimeout(this.helloTimer);
    this.helloTimer = null;
    this.deviceId = result.value.deviceId;
    this.deviceKind = result.value.deviceKind;
    this.fw = result.value.fw;
    this.simulated = result.value.simulated;
    this.maxFrameBytes = result.value.maxFrameBytes;
    this.caps = new Set(result.value.caps);
    this.state = 'ready';

    if (!this.hub.register(this)) {
      this.fail('busy', '中控连接数已满', CLOSE.busy);
      return;
    }

    this.send({
      type: 'welcome',
      v: PROTOCOL_VERSION,
      server: this.hub.serverName || SERVER_NAME,
      deviceId: this.deviceId,
      maxFrameBytes: this.maxFrameBytes,
    });
    if (this.hub.isOrigin(this) && this.hub.lastPhase) this.sendPhase(this.hub.lastPhase);
    this.startHeartbeat();
    this.hub.fact('device.hello', {
      deviceId: this.deviceId,
      deviceKind: this.deviceKind,
      fw: this.fw,
      simulated: this.simulated,
      remote: this.remoteAddress,
      caps: [...this.caps],
    });
  }

  // ── 音频窗口 ────────────────────────────────────────────────────────

  beginRecording() {
    if (this.recording) return { ok: false, error: 'recording_already_open' };
    if (this.hub.speakerBusy) return { ok: false, error: 'speaker_busy' };
    if (!this.hub.asr.enabled) return { ok: false, error: 'asr_unavailable' };
    this.recording = {
      chunks: [],
      bytes: 0,
      timer: null,
    };
    this.#armIdleTimer();
    return { ok: true };
  }

  appendRecording(buffer) {
    if (!this.recording) return { ok: false, code: 'audio_not_started', message: '没有打开的录音窗口' };
    if (!buffer || buffer.length === 0) return { ok: false, code: 'bad_audio', message: '空音频帧' };
    if (buffer.length % 2 !== 0) return { ok: false, code: 'bad_audio', message: 'PCM16 字节数必须是偶数' };
    const maxBytes = this.hub.settings.audioMaxSeconds * AUDIO_BYTES_PER_SECOND;
    if (this.recording.bytes + buffer.length > maxBytes) {
      this.cancelRecording();
      return { ok: false, code: 'bad_audio', message: `audio_max_seconds=${this.hub.settings.audioMaxSeconds}` };
    }
    this.recording.chunks.push(Buffer.from(buffer));
    this.recording.bytes += buffer.length;
    this.#armIdleTimer();
    return { ok: true };
  }

  takeRecording() {
    if (!this.recording) return null;
    clearTimeout(this.recording.timer);
    const { chunks, bytes } = this.recording;
    this.recording = null;
    return { pcm: Buffer.concat(chunks, bytes), bytes };
  }

  cancelRecording() {
    if (!this.recording) return false;
    clearTimeout(this.recording.timer);
    this.recording = null;
    return true;
  }

  #armIdleTimer() {
    if (!this.recording) return;
    clearTimeout(this.recording.timer);
    this.recording.timer = setTimeout(() => {
      if (!this.recording) return;
      this.cancelRecording();
      this.send({
        type: 'error',
        code: 'bad_audio',
        message: `audio_idle_timeout_ms=${this.hub.settings.audioIdleTimeoutMs}`,
      });
    }, this.hub.settings.audioIdleTimeoutMs);
    this.recording.timer.unref?.();
  }

  // ── 心跳与关闭 ──────────────────────────────────────────────────────

  /**
   * 30 s 一跳，连续两次没有 pong 就断。
   * 检测延迟说明：第 1 跳发 ping 并记 missed=1；第 2 跳若仍无 pong，记 missed=2；
   * 第 3 跳看到 missed>=2 才关闭。也就是说“漏 2 次”会在约 90 s 时被确认，这是
   * WebSocket 心跳的固有延迟——第 2 跳时无法预知第 2 个 pong 是否还在路上。
   */
  startHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.missedPongs = 0;
    this.heartbeatTimer = setInterval(() => {
      if (this.closed) return;
      if (this.missedPongs >= this.hub.settings.heartbeatMaxMissed) {
        this.fail(
          'heartbeat_timeout',
          `连续 ${this.hub.settings.heartbeatMaxMissed} 次心跳没有 pong`,
          CLOSE.heartbeatTimeout,
        );
        return;
      }
      this.missedPongs += 1;
      try {
        this.socket.ping();
      } catch (error) {
        this.hub.log('warn', '心跳 ping 失败', { err: error, deviceId: this.deviceId });
        this.close(CLOSE.heartbeatTimeout, 'heartbeat_timeout');
      }
    }, this.hub.settings.heartbeatMs);
    this.heartbeatTimer.unref?.();
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  handleClose() {
    if (this.closed) return;
    this.closed = true;
    this.stopHeartbeat();
    clearTimeout(this.helloTimer);
    this.helloTimer = null;
    this.cancelRecording();
    this.hub.unregister(this);
    this.hub.sessionClosed(this);
    this.hub.fact('device.close', {
      deviceId: this.deviceId || null,
      remote: this.remoteAddress,
      lifetimeMs: Date.now() - this.connectedAt,
    });
  }

  /**
   * 关闭连接。先置 closed，防止 close 事件再次进来时重复 unregister/重复唤醒审批；
   * 再发 close 帧，1 s 后 terminate 兜底。reason 只用于 WS close，不发给设备屏幕。
   */
  close(code = CLOSE.normal, reason = 'closed') {
    if (this.closed) return;
    this.closed = true;
    this.stopHeartbeat();
    clearTimeout(this.helloTimer);
    this.helloTimer = null;
    this.cancelRecording();
    this.hub.unregister(this);
    this.hub.sessionClosed(this);
    try {
      this.socket.close(code, safeReason(reason));
    } catch {
      this.socket.terminate?.();
    }
    const timer = setTimeout(() => this.socket.terminate?.(), 1000);
    timer.unref?.();
    this.hub.fact('device.close', {
      deviceId: this.deviceId || null,
      remote: this.remoteAddress,
      code,
      reason: safeReason(reason),
      lifetimeMs: Date.now() - this.connectedAt,
    });
  }

  fail(code, message, closeCode, id) {
    if (isMessageId(id)) this.ack(id, false, message);
    else this.send({ type: 'error', code, message });
    if (closeCode) this.close(closeCode, code);
  }

  ack(id, ok, error, extra = undefined) {
    const frame = { type: 'ack', id, ok, ...(error ? { error: String(error) } : {}), ...(extra || {}) };
    this.send(frame);
    return frame;
  }

  cacheKey(id) {
    return `${this.deviceId}\u0000${id}`;
  }

  snapshot() {
    return {
      deviceId: this.deviceId,
      deviceKind: this.deviceKind,
      fw: this.fw,
      simulated: this.simulated,
      remoteAddress: this.remoteAddress,
      connectedAt: this.connectedAt,
      lastSeen: this.lastSeen,
      caps: [...this.caps],
      maxFrameBytes: this.maxFrameBytes,
      recording: Boolean(this.recording),
      recordingBytes: this.recording?.bytes || 0,
    };
  }
}
