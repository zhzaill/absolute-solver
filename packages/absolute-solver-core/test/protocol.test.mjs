import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTextFrames, CLOSE, decodeUtf8, parseFrame, PROTOCOL_VERSION,
  validateDeviceMessage, validateHello,
} from '../src/protocol.js';

const hello = { type: 'hello', v: PROTOCOL_VERSION, deviceId: 'portable', fw: 'test' };

test('untrusted frames reject malformed UTF-8, JSON, unknown fields and oversized payloads', () => {
  assert.throws(() => decodeUtf8(Buffer.from([0xc3, 0x28])));
  for (const raw of [Buffer.from([0xc3, 0x28]), '{', '[]', '{}', '{"type":"unknown"}',
    JSON.stringify({ type: 'message', id: 'm1', text: 'hello', surprise: true })]) {
    assert.equal(parseFrame(raw).ok, false);
  }
  assert.equal(parseFrame(Buffer.alloc(4097)).close, CLOSE.oversize);
});

test('future hello versions are diagnosed before fields introduced by that version', () => {
  const message = { type: 'hello', v: PROTOCOL_VERSION + 1, futureField: true };
  const parsed = parseFrame(JSON.stringify(message));
  const result = parsed.ok ? validateHello(parsed.value) : parsed;
  assert.equal(result.code, 'protocol_version');
  assert.equal(result.close, CLOSE.protocolVersion);
});

test('a generic consumer gets minimal defaults and simulated must be a boolean', () => {
  const result = validateHello(hello);
  assert.equal(result.ok, true);
  assert.equal(result.value.deviceKind, 'generic');
  assert.deepEqual(result.value.caps, ['text']);
  assert.equal(validateHello({ ...hello, simulated: 'true' }).ok, false);
  assert.equal(validateHello({ ...hello, simulated: true }).value.simulated, true);
});

test('hello validates authentication, caps and negotiated byte budget', () => {
  assert.equal(validateHello({ ...hello, token: 'wrong' }, { expectedToken: 'secret' }).close, CLOSE.auth);
  assert.equal(validateHello({ ...hello, token: 'secret' }, { expectedToken: 'secret' }).ok, true);
  assert.equal(validateHello({ ...hello, caps: ['text', 'text'] }).ok, false);
  assert.equal(validateHello({ ...hello, caps: ['audio'] }).ok, false);
  assert.equal(validateHello({ ...hello, maxFrameBytes: 255 }).ok, false);
  assert.equal(validateHello({ ...hello, maxFrameBytes: 1024 }, { maxFrameBytes: 512 }).value.maxFrameBytes, 512);
});

test('JSON escaping, Chinese and emoji reconstruct exactly within each frame budget', () => {
  const text = '中文🧠👩‍🚀\\\"\n\t'.repeat(400);
  for (const budget of [256, 512, 4096]) {
    const frames = buildTextFrames({ t: 'delta', mode: 'reply' }, 'text', text, budget);
    assert.ok(frames.length > 1);
    assert.ok(frames.every((frame) => Buffer.byteLength(frame, 'utf8') <= budget));
    assert.equal(frames.map((frame) => JSON.parse(frame).text).join(''), text);
    assert.deepEqual(frames.map((frame) => JSON.parse(frame).part), frames.map((_, i) => i + 1));
    assert.ok(frames.every((frame) => JSON.parse(frame).total === frames.length));
  }
});

test('audio and receipts require declared capabilities and the PCM16 contract', () => {
  const audio = { type: 'audio_start', id: 'a1', sampleRate: 16000, channels: 1, format: 'pcm16' };
  assert.equal(validateDeviceMessage(audio, { caps: ['text'] }).ok, false);
  assert.equal(validateDeviceMessage(audio, { caps: ['text', 'audio'] }).ok, true);
  assert.equal(validateDeviceMessage({ ...audio, sampleRate: 48000 }).ok, false);
  assert.equal(validateDeviceMessage({ type: 'notice_ack', id: 'n1', displayedAt: 0 }, { caps: ['text'] }).ok, false);
  assert.equal(validateDeviceMessage({ type: 'playback_ack', id: 'a1', startedAt: 4, finishedAt: 3, bytes: 2 }).ok, false);
});
