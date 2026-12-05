/**
 * 多条设备连接的中控。
 *
 * 这一层不依赖 Cortico：它只认连接、消息、审批、音频和事实。World 负责把它接到
 * `WorldHost.pushEvent` / `outputTap` / `onRunPhase`。MicroDuck 或别的设备只要
 * 说同一套线协议，就能共用这里，不需要另写一套状态机。
 *
 * 受众（2026-11-27 正典）：
 *   O1 delta / phase / confirm / notice / TTS 默认只发给发起本轮对话的设备。
 *   O2 只有显式 broadcast 且非敏感的 notice 才允许发给所有 display 设备。
 *   O3 在线不等于有人；前台设备的 L2 回执才算送达。
 *
 * 审批（2026-11-27 正典）：
 *   A1 审批绑定规范化动作摘要（tool+args+target+risk+summary），不绑定自由 key。
 *   A2 每次请求生成 nonce/expiresAt；执行端必须 consumeApproval 后才能产生副作用。
 *   A3 只有 read 类动作允许“本会话/永久”；高风险动作每次确认，禁止永久。
 *   A4 同一 digest+nonce 只能消费一次；批准后的重放必须拒绝。
 *
 * L2 证据：
 *   L1 notice → 设备 notice_ack
 *   L2 TTS → 设备 playback_ack
 *   L3 工具执行 → 执行端结果 + action_result（设备侧）或回读（主机侧）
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
import { ApprovalStore } from './approvals.js';
import { DEFAULT_SETTINGS } from './settings.js';
import { isHighRiskAction, newNonce, normalizeAction, shortDigest } from './action.js';

const DECISIONS = {
  1: 'allow_once',
  2: 'deny',
  3: 'allow_session',
  4: 'allow_always',
};

const CLEANUP_MS = 10 * 60 * 1000;

function randomId() {
  return randomUUID().replace(/-/g, '').slice(0, 16);
}

function grantKey(digest, nonce) {
  return `${digest}\u0000${nonce}`;
}

export class DeviceHub {
  constructor({
    settings = {},
    serverName = SERVER_NAME,
    helloDefaults = {},
    log,
    asr = { enabled: false },
    tts = { enabled: false },
    approvals = new ApprovalStore(),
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
    this.approvals = approvals;
    this.pushUserMessage = pushUserMessage;
    this.factSink = fact || (() => {});

    this.sessions = new Set();
    this.acks = new Map();
    this.pendingConfirms = new Map();
    this.pendingNotices = new Map();
    this.pendingPlaybacks = new Map();
    this.pendingActions = new Map();
    this.actionResults = new Map();
    this.grants = new Map();
    this.usedNonces = new Map();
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
    for (const [requestId, pending] of [...this.pendingConfirms.entries()]) {
      if (!pending.sessions.delete(session)) continue;
      if (pending.sessions.size === 0) pending.finish(null, null, 'device_offline');
      this.log('info', '审批等待中的设备已断开', { requestId, deviceId: session.deviceId });
    }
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
    for (const [correlationId, pending] of [...this.pendingActions.entries()]) {
      if (pending.session !== session) continue;
      pending.finish({ ok: false, error: 'device_offline' });
      this.log('info', '动作结果等待中的设备已断开', { correlationId, deviceId: session.deviceId });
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

  handleConfirm(session, message) {
    const pending = this.pendingConfirms.get(message.requestId);
    if (!pending) return { ok: false, error: 'request no longer pending' };
    if (!pending.sessions.has(session)) return { ok: false, error: 'not_origin' };
    if ((message.choice === 3 || message.choice === 4) && !pending.allowRemember) {
      return { ok: false, error: 'choice_not_allowed' };
    }
    const accepted = pending.finish(message.choice, session);
    if (!accepted) return { ok: false, error: 'request no longer pending' };
    this.fact('device.confirm', {
      deviceId: session.deviceId,
      requestId: message.requestId,
      choice: message.choice,
    });
    return { ok: true };
  }

  // ── 审批 ────────────────────────────────────────────────────────────

  /**
   * 发起一次审批。目标是发起设备；没有发起设备就拒绝。
   * action 必须是 {tool,args,target,risk,summary}；高风险动作只给 1/2 两个选项。
   */
  requestConfirm({ action, timeoutMs, allowRemember = true }) {
    let normalized;
    try {
      normalized = normalizeAction(action);
    } catch (error) {
      return Promise.resolve({ decision: 'deny', reason: 'invalid_action', error: error instanceof Error ? error.message : String(error) });
    }
    const { action: cleanAction, digest } = normalized;
    const highRisk = isHighRiskAction(cleanAction);
    const canRemember = allowRemember === true && !highRisk;
    const nonce = newNonce();
    const budget = Math.max(1000, Math.min(Number(timeoutMs) || this.settings.confirmTimeoutMs, 600_000));
    const expiresAt = new Date(Date.now() + budget).toISOString();

    if (canRemember) {
      const remembered = this.approvals.lookup(digest);
      if (remembered === 'always') {
        this.grants.set(grantKey(digest, nonce), { digest, nonce, expiresAt, scope: 'always' });
        return Promise.resolve({
          decision: 'allow_always',
          remembered: true,
          digest,
          nonce,
          expiresAt,
          action: cleanAction,
        });
      }
      if (remembered === 'session') {
        this.grants.set(grantKey(digest, nonce), { digest, nonce, expiresAt, scope: 'session' });
        return Promise.resolve({
          decision: 'allow_session',
          remembered: true,
          digest,
          nonce,
          expiresAt,
          action: cleanAction,
        });
      }
    }

    const target = this.originSession();
    if (!target || !target.caps.has('confirm')) {
      return Promise.resolve({ decision: 'deny', reason: 'device_offline', digest, nonce, expiresAt, action: cleanAction });
    }

    const requestId = randomId();
    const text = `${cleanAction.summary}\n目标：${cleanAction.target}\n摘要：${shortDigest(digest)}`;
    const options = [
      { key: '1', label: '同意一次', value: 'allow_once' },
      { key: '2', label: '拒绝', value: 'deny' },
      ...(canRemember ? [
        { key: '3', label: '本会话', value: 'allow_session' },
        { key: '4', label: '永久', value: 'allow_always' },
      ] : []),
    ];

    return new Promise((resolve) => {
      const pending = {
        sessions: new Set([target]),
        digest,
        nonce,
        action: cleanAction,
        allowRemember: canRemember,
        finish: null,
      };
      const timer = setTimeout(() => pending.finish(null, null, 'timeout'), budget);
      timer.unref?.();

      pending.finish = (choice, session, reason) => {
        if (!this.pendingConfirms.has(requestId)) return false;
        this.pendingConfirms.delete(requestId);
        clearTimeout(timer);

        let result;
        if (typeof choice === 'number' && DECISIONS[choice]) {
          result = {
            decision: DECISIONS[choice],
            digest,
            nonce,
            expiresAt,
            action: cleanAction,
          };
          if (choice === 1) {
            this.grants.set(grantKey(digest, nonce), {
              expiresAt,
              digest,
              nonce,
              requestId,
              scope: 'once',
              deviceId: session?.deviceId || target.deviceId,
            });
          } else if (choice === 3) {
            this.grants.set(grantKey(digest, nonce), { digest, nonce, expiresAt, requestId, scope: 'session' });
            try {
              this.approvals.remember(digest, 'session');
            } catch (error) {
              this.log('warn', '记下本会话审批失败', { err: error, digest });
            }
          } else if (choice === 4) {
            this.grants.set(grantKey(digest, nonce), { digest, nonce, expiresAt, requestId, scope: 'always' });
            try {
              this.approvals.remember(digest, 'always');
            } catch (error) {
              this.log('warn', '记下永久审批失败', { err: error, digest });
              result = { ...result, persisted: false, error: 'approval_persist_failed' };
            }
          }
        } else {
          result = { decision: 'deny', reason: reason || 'timeout', digest, nonce, expiresAt, action: cleanAction };
        }

        this.fact('approval.result', {
          requestId,
          digest,
          nonce,
          decision: result.decision,
          reason: result.reason || null,
          deviceId: session?.deviceId || null,
          risk: cleanAction.risk,
        });
        resolve({ ...result, requestId });
        return true;
      };

      this.pendingConfirms.set(requestId, pending);
      const sent = target.sendConfirm({
        requestId,
        action: cleanAction,
        digest,
        nonce,
        text,
        expiresAt,
        options,
      });
      if (sent === 0) pending.finish(null, null, 'device_offline');
      this.fact('approval.prompt', {
        requestId,
        digest,
        nonce,
        risk: cleanAction.risk,
        chars: [...text].length,
        devices: sent > 0 ? 1 : 0,
        expiresAt,
      });
    });
  }

  /**
   * 执行端在产生副作用前必须调用。返回 {ok, scope} 或失败。
   * action 必须与批准摘要一致；nonce 只能消费一次。
   */
  consumeApproval({ action, digest, nonce, expiresAt }) {
    if (typeof digest !== 'string' || typeof nonce !== 'string' || !digest || !nonce) {
      return { ok: false, error: 'digest_and_nonce_required' };
    }
    if (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now()) {
      return { ok: false, error: 'expired' };
    }
    let normalized;
    try {
      normalized = normalizeAction(action);
    } catch (error) {
      return { ok: false, error: 'invalid_action', detail: error instanceof Error ? error.message : String(error) };
    }
    if (normalized.digest !== digest) {
      return { ok: false, error: 'digest_mismatch' };
    }
    const key = grantKey(digest, nonce);
    if (this.usedNonces.has(key)) {
      this.fact('approval.replay_rejected', { digest, nonce });
      return { ok: false, error: 'nonce_replayed' };
    }

    const issued = this.grants.get(key);
    if (issued) {
      if (Date.parse(issued.expiresAt) <= Date.now()) {
        this.grants.delete(key);
        return { ok: false, error: 'expired' };
      }
      if (expiresAt !== issued.expiresAt) return { ok: false, error: 'expiry_mismatch' };
      if (issued.scope !== 'once') {
        if (isHighRiskAction(normalized.action)) return { ok: false, error: 'high_risk_requires_once' };
        if (!this.approvals.lookup(digest)) return { ok: false, error: 'not_approved' };
      }
      this.grants.delete(key);
      this.#markUsed(key);
      this.fact('approval.consume', { digest, nonce, scope: issued.scope });
      return { ok: true, scope: issued.scope, digest, nonce };
    }

    return { ok: false, error: 'not_approved' };
  }

  #markUsed(key) {
    this.usedNonces.set(key, Date.now() + this.settings.idempotencyTtlMs);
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
   * speakerBusy 从合成开始保持到“确认播放完成 + 500 ms”。
   */
  async speak(text) {
    if (!this.tts.enabled) return { ok: false, error: 'tts_unavailable' };
    if (this.speakerBusy) return { ok: false, error: 'speaker_busy' };
    if (this.readySessions().some((session) => session.recording)) {
      return { ok: false, error: 'audio_busy' };
    }
    const target = this.originSession();
    if (!target || !target.caps.has('audio')) return { ok: false, error: 'device_offline' };

    this.speakerBusy = true;
    try {
      const pcm = await this.tts.synthesize(String(text || ''));
      const maxBytes = this.settings.audioMaxSeconds * AUDIO_BYTES_PER_SECOND;
      if (pcm.length > maxBytes) {
        this.speakerBusy = false;
        return { ok: false, error: `tts_too_long: ${pcm.length} B > ${maxBytes} B`, deviceId: target.deviceId, simulated: target.simulated };
      }

      const playbackId = randomId();
      const durationMs = durationMsForPcm(pcm.length);
      const ackBudget = Math.max(this.settings.playbackAckTimeoutMs, durationMs + 3000);
      const ack = await this.#waitPlayback(target, playbackId, pcm, ackBudget);
      if (!ack.ok) {
        // 没有回执不代表设备没在放；按估算时长继续占用扬声器，避免下一句叠上去。
        clearTimeout(this.speakerTimer);
        this.speakerTimer = setTimeout(() => {
          this.speakerBusy = false;
        }, durationMs + 500);
        this.speakerTimer.unref?.();
        this.fact('audio.down_failed', { deviceId: target.deviceId, simulated: target.simulated, playbackId, error: ack.error });
        return { ok: false, error: ack.error, playbackId, deviceId: target.deviceId, simulated: target.simulated };
      }

      clearTimeout(this.speakerTimer);
      this.speakerTimer = setTimeout(() => {
        this.speakerBusy = false;
      }, durationMs + 500);
      this.speakerTimer.unref?.();
      this.fact('audio.down', {
        deviceId: target.deviceId,
        playbackId,
        bytes: pcm.length,
        durationMs,
        acked: true,
        simulated: target.simulated,
      });
      return { ok: true, acked: true, playbackId, bytes: pcm.length, durationMs, deviceId: target.deviceId, simulated: target.simulated };
    } catch (error) {
      this.speakerBusy = false;
      const message = error instanceof Error ? error.message : String(error);
      this.log('warn', 'TTS 合成失败', { err: error });
      this.fact('audio.down_failed', { deviceId: target.deviceId, simulated: target.simulated, error: message });
      return { ok: false, error: message, deviceId: target.deviceId, simulated: target.simulated };
    }
  }

  #waitPlayback(target, playbackId, pcm, timeoutMs) {
    return new Promise((resolve) => {
      const pending = {
        session: target,
        bytes: pcm.length,
        finish: null,
      };
      const timer = setTimeout(() => pending.finish({ ok: false, error: 'playback_ack_timeout' }), timeoutMs);
      timer.unref?.();

      pending.finish = (result) => {
        if (!this.pendingPlaybacks.has(playbackId)) return;
        this.pendingPlaybacks.delete(playbackId);
        clearTimeout(timer);
        resolve(result);
      };
      this.pendingPlaybacks.set(playbackId, pending);

      target.sendAudio(pcm, { id: playbackId }).then((sent) => {
        if (!sent.ok) pending.finish(sent);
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

  // ── 动作结果（L2） ──────────────────────────────────────────────────

  /**
   * 设备侧动作结果。World 目前没有设备动作工具；这个入口给下一批的
   * 设备动作/执行回读使用。结果保留到幂等窗口结束。
   */
  handleActionResult(session, message) {
    if (session.state !== 'ready' || !this.sessions.has(session)) return;
    const pending = this.pendingActions.get(message.correlationId);
    if (pending && pending.session !== session) return;
    const cacheKey = `${session.deviceId}\u0000${message.correlationId}`;
    const cached = this.actionResults.get(cacheKey);
    if (cached && cached.session === session && cached.expiresAt > Date.now()) return;
    const result = {
      correlationId: message.correlationId,
      deviceId: session.deviceId,
      simulated: session.simulated,
      ok: message.ok,
      readback: message.readback,
      detail: message.detail,
      at: new Date().toISOString(),
    };
    this.actionResults.set(cacheKey, {
      session,
      result,
      expiresAt: Date.now() + this.settings.idempotencyTtlMs,
    });
    if (pending && pending.session === session) {
      pending.finish(result);
    }
    this.fact('action.result', {
      correlationId: message.correlationId,
      deviceId: session.deviceId,
      simulated: session.simulated,
      ok: message.ok,
    });
  }

  awaitActionResult(correlationId, timeoutMs) {
    const session = this.originSession();
    if (!session) return Promise.resolve({ ok: false, error: 'device_offline' });
    const existing = this.actionResults.get(`${session.deviceId}\u0000${correlationId}`);
    if (existing && existing.session === session && existing.expiresAt > Date.now()) return Promise.resolve(existing.result);
    const inFlight = this.pendingActions.get(correlationId);
    if (inFlight) {
      if (inFlight.session !== session) return Promise.resolve({ ok: false, error: 'correlation_id_busy' });
      return inFlight.promise;
    }
    const budget = Math.max(500, Math.min(Number(timeoutMs) || this.settings.actionResultTimeoutMs, 120_000));
    const promise = new Promise((resolve) => {
      const pending = {
        session,
        finish: null,
      };
      const timer = setTimeout(() => pending.finish({
        ok: false,
        error: 'action_result_timeout',
        deviceId: session.deviceId,
        simulated: session.simulated,
      }), budget);
      timer.unref?.();
      pending.finish = (result) => {
        if (!this.pendingActions.has(correlationId)) return;
        this.pendingActions.delete(correlationId);
        clearTimeout(timer);
        resolve(result);
      };
      this.pendingActions.set(correlationId, pending);
    });
    this.pendingActions.get(correlationId).promise = promise;
    return promise;
  }

  // ── 上行音频 ────────────────────────────────────────────────────────

  startAudio(session, message) {
    if (this.conversationActive && this.originConnection !== session) return { ok: false, error: 'conversation_busy' };
    const result = session.beginRecording();
    if (!result.ok) return { ok: false, error: result.error };
    this.fact('audio.start', { deviceId: session.deviceId, id: message.id || null });
    return { ok: true };
  }

  appendAudio(session, buffer) {
    return session.appendRecording(buffer);
  }

  endAudio(session, message) {
    const recording = session.takeRecording();
    if (!recording) return { ok: false, error: 'no audio received' };
    if (recording.bytes === 0) return { ok: false, error: 'no audio received' };
    this.fact('audio.end', {
      deviceId: session.deviceId,
      id: message.id || null,
      bytes: recording.bytes,
      durationMs: durationMsForPcm(recording.bytes),
    });
    void this.#finishAsr(session, recording);
    return { ok: true };
  }

  cancelAudio(session, message) {
    const cancelled = session.cancelRecording();
    this.fact('audio.cancel', { deviceId: session.deviceId, id: message.id || null, cancelled });
    return { ok: true };
  }

  async #finishAsr(session, recording) {
    let claimed = false;
    const wasActive = this.conversationActive;
    try {
      const text = await this.asr.transcribe(recording.pcm);
      if (session.state !== 'ready') throw new Error('device_offline');
      if (!this.claimConversation(session)) throw new Error('conversation_busy');
      claimed = true;
      session.sendTranscript(text);
      const envelope = await this.pushUserMessage({
        text,
        mode: 'interrupt',
        deviceId: session.deviceId,
        deviceKind: session.deviceKind,
        msgId: null,
        via: 'asr',
      });
      this.fact('audio.transcript', {
        deviceId: session.deviceId,
        bytes: recording.bytes,
        chars: [...text].length,
        cursor: envelope?.cursor ?? null,
      });
    } catch (error) {
      if (claimed && !wasActive) this.releaseConversation();
      const message = error instanceof Error ? error.message : String(error);
      session.send({ type: 'error', code: 'asr_failed', message });
      this.log('warn', 'ASR 转写失败', { err: error, deviceId: session.deviceId });
      this.fact('audio.asr_failed', { deviceId: session.deviceId, error: message });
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
      pendingConfirms: [...this.pendingConfirms.keys()],
      pendingNotices: [...this.pendingNotices.keys()],
      pendingPlaybacks: [...this.pendingPlaybacks.keys()],
      pendingActions: [...this.pendingActions.keys()],
      asr: { enabled: this.asr.enabled },
      tts: { enabled: this.tts.enabled },
      lastPhase: this.lastPhase,
      approvals: this.approvals.list(),
      approvalsError: this.approvals.lastError,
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
    for (const pending of [...this.pendingConfirms.values()]) pending.finish(null, null, 'shutdown');
    for (const pending of [...this.pendingNotices.values()]) pending.finish();
    for (const pending of [...this.pendingPlaybacks.values()]) pending.finish({ ok: false, error: 'shutdown' });
    for (const pending of [...this.pendingActions.values()]) pending.finish({ ok: false, error: 'shutdown' });
    for (const session of [...this.sessions]) session.close(CLOSE.goingAway, 'shutdown');
    this.sessions.clear();
    this.acks.clear();
    this.grants.clear();
    this.usedNonces.clear();
    this.actionResults.clear();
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
    for (const [key, entry] of this.grants) {
      if (Date.parse(entry.expiresAt) <= now) this.grants.delete(key);
    }
    for (const [key, expiresAt] of this.usedNonces) {
      if (expiresAt <= now) this.usedNonces.delete(key);
    }
    for (const [key, entry] of this.actionResults) {
      if (entry.expiresAt <= now) this.actionResults.delete(key);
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
