import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { DeviceHub, PROTOCOL_VERSION, buildTextFrames } from '../src/index.js';

/** In-memory socket peer. Every frame still traverses DeviceSession's real receive chain. */
export class SimulatedDevice extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    this.bufferedAmount = 0;
    this.frames = [];
    this.simulated = true;
    this.physical = false;
  }

  send(raw, callback) {
    this.frames.push(Buffer.isBuffer(raw) ? Buffer.from(raw) : JSON.parse(raw));
    callback?.();
  }

  ping() {
    this.emit('pong');
  }

  close(code, reason) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closeCode = code;
    this.closeReason = reason;
    this.emit('close');
  }

  terminate() {
    this.close(1006, 'terminated');
  }

  async receive(frame) {
    assert.equal(this.readyState, 1, 'simulated peer is open');
    this.emit('message', Buffer.from(JSON.stringify(frame)), false);
    await this.session.chain;
  }

  last(type) {
    return this.frames.findLast((frame) => frame.type === type || frame.t === type);
  }
}

/** Contract evidence only: no listener, hardware, model, ASR, TTS or environment configuration. */
export async function runConformance({ log = () => {} } = {}) {
  const checks = [];
  const evidence = { simulated: true, physical: false };
  const record = (step, data = {}) => {
    checks.push({ name: step, ok: true });
    log({ step, ...data, ...evidence });
  };
  let deliveries = 0;
  const device = new SimulatedDevice();
  const hub = new DeviceHub({
    pushUserMessage: async () => ({ cursor: ++deliveries }),
  });
  device.session = hub.attach(device);
  try {
    await device.receive({
      type: 'hello', v: PROTOCOL_VERSION, deviceId: 'simulated-device',
      deviceKind: 'simulated', fw: 'conformance-1', simulated: true,
      maxFrameBytes: 1024, caps: ['text', 'confirm', 'display'],
    });
    assert.equal(device.session.state, 'ready');
    assert.equal(device.session.snapshot().simulated, true);
    assert.equal(device.last('welcome').v, PROTOCOL_VERSION);
    record('hello', { server: device.last('welcome').server });

    const message = { type: 'message', id: 'message1', text: '你好，基座 👋' };
    await device.receive(message);
    const ack = device.last('ack');
    assert.equal(ack.ok, true);
    assert.equal(ack.cursor, 1);
    await device.receive(message);
    assert.equal(deliveries, 1);
    assert.deepEqual(device.last('ack'), ack);
    record('message', { ack, duplicateDeliveries: 0 });

    const reply = '你好，陌生消费者 👋\n'.repeat(120);
    assert.equal(hub.streamDelta(reply), 1);
    const deltas = device.frames.filter((frame) => frame.t === 'delta');
    assert.ok(deltas.length > 1);
    assert.equal(deltas.map((frame) => frame.text).join(''), reply);
    assert.ok(deltas.every((frame) => Buffer.byteLength(JSON.stringify(frame)) <= 1024));
    // Escaped text has a different JSON budget from plain UTF-8 bytes.
    const escaped = '\n\t"\\中文😀'.repeat(100);
    const encoded = buildTextFrames({ t: 'delta' }, 'text', escaped, 256);
    assert.equal(encoded.map((frame) => JSON.parse(frame).text).join(''), escaped);
    assert.ok(encoded.every((frame) => Buffer.byteLength(frame) <= 256));
    record('delta', { frames: deltas.length, reconstructed: true });

    const action = {
      tool: 'write.demo', args: { value: 'confirmed' }, target: 'simulated-memory',
      risk: 'write', summary: '更新假设备内存中的演示值',
    };
    const waiting = hub.requestConfirm({ action });
    const prompt = device.last('confirm');
    assert.ok(prompt, 'approval prompt was sent');
    assert.deepEqual(prompt.options.map((option) => option.key), ['1', '2']);
    await device.receive({ type: 'confirm', id: 'confirm1', requestId: prompt.requestId, choice: 1 });
    const approval = await waiting;
    assert.equal(approval.decision, 'allow_once');
    assert.equal(hub.consumeApproval(approval).ok, true);
    const replay = hub.consumeApproval(approval);
    assert.equal(replay.ok, false);
    assert.equal(replay.error, 'nonce_replayed');
    record('confirm', { digest: approval.digest, consumed: true, replayRejected: true });

    const result = hub.notify({ id: 'receipt1', title: '演示', text: '审批已消费；此条通知由假设备确认显示。' });
    const notice = device.last('notice');
    assert.equal(notice.id, 'receipt1');
    await device.receive({ type: 'notice_ack', id: notice.id, displayedAt: Date.now() });
    const delivered = await result;
    assert.equal(delivered.sent, 1);
    assert.equal(delivered.acked, 1);
    assert.equal(delivered.timedOut, 0);
    const receipt = { kind: 'notice_ack', level: 'L2-simulated', ...delivered, ...evidence };
    record('receipt', { receipt });

    hub.streamRoundEnd();
    assert.ok(device.last('round_end'));
    return { ok: true, ...evidence, checks, receipt, physicalAcceptance: 'not_run' };
  } finally {
    hub.close();
  }
}
