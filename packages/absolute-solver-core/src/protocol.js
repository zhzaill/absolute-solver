/**
 * Absolute Solver 设备线协议 v1。消费者方言通过 hello 默认值注入。
 *
 * 方向约定：
 *   设备 → 中控：所有帧都是 JSON 文本，带 `type`。
 *   中控 → 设备：握手/控制帧带 `type`；模型流与运行阶段带 `t`（`delta` / `phase` /
 *   `round_end` / `abort`）。这样固件按方向各切一个字段即可。
 *
 * 硬规则（与需求一致）：
 *   - hello 必须是首帧，10 秒内到达；
 *   - 协议版本不匹配先发 error，再以 4400 关闭；
 *   - 带 id 的消息在 24 小时内幂等，重复 id 返回原 ack，不重复执行；
 *   - 心跳 30 秒一次，连续漏 2 次断开；
 *   - 单帧 ≤ 4096 字节；
 *   - 文本帧是完整 UTF-8（设备有 efontCN_16）：桥只按码点边界拆帧，不截断、不替换。
 *
 * 三条不变量（后续所有代码都不能破坏）：
 *   I1 出站文本：任何一帧的 UTF-8 字节数 ≤ maxFrameBytes；文本内容按码点顺序
 *      拼接后与原文逐码点相等。只能拆，不能删、不能替换成 '?' 或 U+FFFD。
 *   I2 入站帧：先量字节，再做严格 UTF-8 解码；非法 UTF-8/JSON/未知字段一律
 *      在进入业务层之前拒绝。
 *   I3 版本判定先于其它 hello 字段：未来版本的 hello 不应得到“字段缺失”的
 *      误导性错误。
 *
 * 这个模块不依赖 Cortico、不依赖 ws，可单独在 Node 里测试。
 */

import { createHash, timingSafeEqual } from 'node:crypto';

export const PROTOCOL_VERSION = 1;
export const SERVER_NAME = 'absolute-solver-core';

export const DEFAULT_MAX_FRAME_BYTES = 4096;
export const MIN_FRAME_BYTES = 256;
export const MAX_FRAME_BYTES = 4096;

export const DEFAULT_HELLO_TIMEOUT_MS = 10_000;
export const DEFAULT_HEARTBEAT_MS = 30_000;
export const DEFAULT_HEARTBEAT_MAX_MISSED = 2;
export const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export const AUDIO_SAMPLE_RATE = 16_000;
export const AUDIO_CHANNELS = 1;
export const AUDIO_BITS = 16;
export const AUDIO_FORMAT = 'pcm16';
export const AUDIO_BYTES_PER_SECOND = AUDIO_SAMPLE_RATE * AUDIO_CHANNELS * (AUDIO_BITS / 8);
export const AUDIO_CHUNK_BYTES = 3_200; // 100 ms

export const CLOSE = Object.freeze({
  normal: 1000,
  goingAway: 1001,
  busy: 1013,
  oversize: 1009,
  replaced: 4000,
  protocolVersion: 4400,
  auth: 4401,
  badHello: 4402,
  helloTimeout: 4408,
  heartbeatTimeout: 4409,
});

export const CAPS = Object.freeze(['text', 'audio', 'confirm', 'display']);

const DEVICE_TYPES = new Set([
  'hello',
  'message',
  'confirm',
  'ping',
  'pong',
  'audio_start',
  'audio_end',
  'audio_cancel',
  'notice_ack',
  'playback_ack',
  'action_result',
]);

const ALLOWED_FIELDS = {
  hello: new Set(['type', 'v', 'token', 'deviceId', 'deviceKind', 'fw', 'maxFrameBytes', 'caps', 'simulated']),
  message: new Set(['type', 'id', 'text', 'mode']),
  confirm: new Set(['type', 'id', 'requestId', 'choice']),
  ping: new Set(['type', 'id']),
  pong: new Set(['type', 'id']),
  audio_start: new Set(['type', 'id', 'sampleRate', 'format', 'channels']),
  audio_end: new Set(['type', 'id']),
  audio_cancel: new Set(['type', 'id']),
  notice_ack: new Set(['type', 'id', 'displayedAt']),
  playback_ack: new Set(['type', 'id', 'startedAt', 'finishedAt', 'bytes']),
  action_result: new Set(['type', 'correlationId', 'ok', 'readback', 'detail']),
};

const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const DEVICE_KIND_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MESSAGE_ID_RE = /^[A-Za-z0-9_-]{1,16}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

export function utf8Bytes(value) {
  return Buffer.byteLength(String(value), 'utf8');
}

/** 严格 UTF-8 解码；非法字节抛错，不做替换。 */
export function decodeUtf8(bytes) {
  return decoder.decode(bytes);
}

/**
 * 按 UTF-8 字节预算拆字符串，只在码点边界切。
 * 这是 I1 的唯一实现：`for...of` 按码点迭代，代理对不会被劈开；一个码点本身
 * 超过预算时直接抛错（而不是截断或替换）——那说明预算小到协议不可用。
 * 空串返回 ['']，调用方仍然能发一帧。
 */
export function splitUtf8(text, maxBytes) {
  const value = String(text);
  if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new Error('maxBytes 必须是正整数');
  if (value === '') return [''];

  const chunks = [];
  let current = '';
  let currentBytes = 0;

  for (const codePoint of value) {
    const bytes = utf8Bytes(codePoint);
    if (bytes > maxBytes) {
      throw new Error(`单个码点需要 ${bytes} 字节，超过预算 ${maxBytes}`);
    }
    if (current && currentBytes + bytes > maxBytes) {
      chunks.push(current);
      current = '';
      currentBytes = 0;
    }
    current += codePoint;
    currentBytes += bytes;
  }
  if (current) chunks.push(current);
  return chunks;
}

/** 长度恒定时间的 token 比较；两边先做 SHA-256，避免长度泄露。 */
export function tokensEqual(expected, given) {
  if (typeof expected !== 'string' || typeof given !== 'string') return false;
  const a = createHash('sha256').update(expected, 'utf8').digest();
  const b = createHash('sha256').update(given, 'utf8').digest();
  return timingSafeEqual(a, b);
}

export function isMessageId(value) {
  return typeof value === 'string' && MESSAGE_ID_RE.test(value);
}

export function isRequestId(value) {
  return typeof value === 'string' && REQUEST_ID_RE.test(value);
}

function unknownField(message, allowed) {
  for (const key of Object.keys(message)) {
    if (!allowed.has(key)) return key;
  }
  return null;
}

function bad(code, message, close) {
  return { ok: false, code, message, ...(close ? { close } : {}) };
}

function hasControlCharacters(value) {
  for (const codePoint of String(value)) {
    const code = codePoint.codePointAt(0);
    if (code < 0x20 && code !== 0x0a && code !== 0x09) return true;
    if (code === 0x7f) return true;
  }
  return false;
}

/**
 * 先解析外层，再做 hello 或普通消息的字段校验。
 * `maxFrameBytes` 是服务端接收上限；原始帧超过它直接判 1009。
 */
export function parseFrame(raw, maxFrameBytes = MAX_FRAME_BYTES) {
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (bytes.length > maxFrameBytes) {
    return bad('bad_message', `单帧 ${bytes.length} B 超过上限 ${maxFrameBytes} B`, CLOSE.oversize);
  }
  let text;
  try {
    text = decodeUtf8(bytes);
  } catch {
    return bad('bad_message', '文本帧不是合法 UTF-8', null);
  }
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return bad('bad_message', '文本帧不是合法 JSON', null);
  }
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return bad('bad_message', '帧必须是 JSON 对象', null);
  }
  if (typeof message.type !== 'string') {
    return bad('bad_message', '帧缺少字符串 type', null);
  }
  if (!DEVICE_TYPES.has(message.type)) {
    return bad('bad_message', `未知帧类型 ${message.type}`, null);
  }
  // hello has its own validator: protocol version must win over future fields.
  const extra = message.type === 'hello' ? null : unknownField(message, ALLOWED_FIELDS[message.type]);
  if (extra) {
    return bad('bad_message', `帧 ${message.type} 含未知字段 ${extra}`, null);
  }
  return { ok: true, value: message };
}

/**
 * hello 字段校验。版本在一切字段之前判，保证未来版本的 hello 不会得到误导性的字段错误。
 * 返回归一化后的设备档案。
 */
export function validateHello(message, {
  expectedToken = '', maxFrameBytes = MAX_FRAME_BYTES,
  deviceKind: defaultDeviceKind = 'generic', caps: defaultCaps = ['text'],
} = {}) {
  if (!message || message.type !== 'hello') {
    return bad('bad_message', '首帧必须是 hello', CLOSE.badHello);
  }

  if (!Number.isInteger(message.v)) {
    return bad('bad_message', 'hello.v 必须是整数', CLOSE.badHello);
  }
  if (message.v !== PROTOCOL_VERSION) {
    const direction = message.v < PROTOCOL_VERSION ? 'update firmware' : 'update server';
    return bad(
      'protocol_version',
      `${direction}: device protocol v=${message.v}, server v=${PROTOCOL_VERSION}`,
      CLOSE.protocolVersion,
    );
  }

  const extra = unknownField(message, ALLOWED_FIELDS.hello);
  if (extra) return bad('bad_message', `hello 含未知字段 ${extra}`, CLOSE.badHello);

  if (expectedToken) {
    if (typeof message.token !== 'string' || !tokensEqual(expectedToken, message.token)) {
      return bad('auth', '设备 token 不正确', CLOSE.auth);
    }
  } else if (message.token !== undefined && typeof message.token !== 'string') {
    return bad('bad_message', 'hello.token 必须是字符串', CLOSE.badHello);
  }

  if (typeof message.deviceId !== 'string' || !DEVICE_ID_RE.test(message.deviceId)) {
    return bad('bad_message', 'hello.deviceId 必须是 1-64 位 ASCII 标识', CLOSE.badHello);
  }

  const deviceKind = message.deviceKind === undefined ? defaultDeviceKind : message.deviceKind;
  if (typeof deviceKind !== 'string' || !DEVICE_KIND_RE.test(deviceKind)) {
    return bad('bad_message', 'hello.deviceKind 必须是 1-32 位小写标识', CLOSE.badHello);
  }

  if (typeof message.fw !== 'string' || message.fw.length < 1 || message.fw.length > 32) {
    return bad('bad_message', 'hello.fw 必须是 1-32 字符', CLOSE.badHello);
  }
  if (hasControlCharacters(message.fw)) {
    return bad('bad_message', 'hello.fw 不能含控制字符', CLOSE.badHello);
  }

  const declared = message.maxFrameBytes === undefined ? MAX_FRAME_BYTES : message.maxFrameBytes;
  if (!Number.isInteger(declared) || declared < MIN_FRAME_BYTES || declared > MAX_FRAME_BYTES) {
    return bad(
      'bad_message',
      `hello.maxFrameBytes 必须是 ${MIN_FRAME_BYTES}-${MAX_FRAME_BYTES} 的整数`,
      CLOSE.badHello,
    );
  }

  if (message.simulated !== undefined && typeof message.simulated !== 'boolean') {
    return bad('bad_message', 'hello.simulated 必须是布尔值', CLOSE.badHello);
  }

  let caps = [...defaultCaps];
  if (message.caps !== undefined) {
    if (!Array.isArray(message.caps) || message.caps.length > CAPS.length) {
      return bad('bad_message', 'hello.caps 必须是能力数组', CLOSE.badHello);
    }
    const seen = new Set();
    for (const cap of message.caps) {
      if (typeof cap !== 'string' || !CAPS.includes(cap)) {
        return bad('bad_message', `hello.caps 含未知能力 ${String(cap)}`, CLOSE.badHello);
      }
      if (seen.has(cap)) return bad('bad_message', `hello.caps 重复 ${cap}`, CLOSE.badHello);
      seen.add(cap);
    }
    caps = [...seen];
    if (!seen.has('text')) {
      return bad('bad_message', 'hello.caps 必须包含 text', CLOSE.badHello);
    }
  }

  return {
    ok: true,
    value: {
      deviceId: message.deviceId,
      deviceKind,
      fw: message.fw,
      maxFrameBytes: Math.min(maxFrameBytes, declared),
      caps,
      simulated: message.simulated === true,
    },
  };
}

/** 普通设备帧字段校验；返回归一化参数。 */
export function validateDeviceMessage(message, { caps = CAPS } = {}) {
  const hasCap = (cap) => (caps instanceof Set ? caps.has(cap) : Array.isArray(caps) ? caps.includes(cap) : CAPS.includes(cap));
  const type = message.type;
  if (type === 'message') {
    if (!isMessageId(message.id)) return bad('bad_message', 'message.id 必须是 1-16 位标识', null);
    if (typeof message.text !== 'string' || message.text.length === 0) {
      return bad('bad_message', 'message.text 必须是非空字符串', null);
    }
    const mode = message.mode === undefined ? 'interrupt' : message.mode;
    if (mode !== 'interrupt' && mode !== 'queue') {
      return bad('bad_message', 'message.mode 只能是 interrupt 或 queue', null);
    }
    return { ok: true, value: { id: message.id, text: message.text, mode } };
  }

  if (type === 'confirm') {
    if (!isMessageId(message.id)) return bad('bad_message', 'confirm.id 必须是 1-16 位标识', null);
    if (!isRequestId(message.requestId)) {
      return bad('bad_message', 'confirm.requestId 必须是 1-64 位标识', null);
    }
    if (!Number.isInteger(message.choice) || message.choice < 1 || message.choice > 4) {
      return bad('bad_message', 'confirm.choice 必须是 1-4', null);
    }
    if (!hasCap('confirm')) return bad('bad_message', '设备没有声明 confirm 能力', null);
    return { ok: true, value: { id: message.id, requestId: message.requestId, choice: message.choice } };
  }

  if (type === 'ping') {
    if (message.id !== undefined && !isMessageId(message.id)) {
      return bad('bad_message', 'ping.id 必须是 1-16 位标识', null);
    }
    return { ok: true, value: { id: message.id } };
  }

  if (type === 'pong') {
    if (message.id !== undefined && !isMessageId(message.id)) {
      return bad('bad_message', 'pong.id 必须是 1-16 位标识', null);
    }
    return { ok: true, value: {} };
  }

  if (type === 'audio_start') {
    if (message.id !== undefined && !isMessageId(message.id)) {
      return bad('bad_message', 'audio_start.id 必须是 1-16 位标识', null);
    }
    if (!hasCap('audio')) return bad('bad_message', '设备没有声明 audio 能力', null);
    if (message.sampleRate !== AUDIO_SAMPLE_RATE) {
      return bad('bad_message', `audio_start.sampleRate 必须是 ${AUDIO_SAMPLE_RATE}`, null);
    }
    if (message.format !== undefined && message.format !== AUDIO_FORMAT) {
      return bad('bad_message', `audio_start.format 必须是 ${AUDIO_FORMAT}`, null);
    }
    if (message.channels !== undefined && message.channels !== AUDIO_CHANNELS) {
      return bad('bad_message', `audio_start.channels 必须是 ${AUDIO_CHANNELS}`, null);
    }
    return { ok: true, value: { id: message.id } };
  }

  if (type === 'audio_end' || type === 'audio_cancel') {
    if (message.id !== undefined && !isMessageId(message.id)) {
      return bad('bad_message', `${type}.id 必须是 1-16 位标识`, null);
    }
    if (!hasCap('audio')) return bad('bad_message', '设备没有声明 audio 能力', null);
    return { ok: true, value: { id: message.id } };
  }

  if (type === 'notice_ack') {
    if (!isRequestId(message.id)) return bad('bad_message', 'notice_ack.id 必须是 1-64 位标识', null);
    if (!Number.isInteger(message.displayedAt) || message.displayedAt < 0) {
      return bad('bad_message', 'notice_ack.displayedAt 必须是非负整数', null);
    }
    if (!hasCap('display')) return bad('bad_message', '设备没有声明 display 能力', null);
    return { ok: true, value: { id: message.id, displayedAt: message.displayedAt } };
  }

  if (type === 'playback_ack') {
    if (!isRequestId(message.id)) return bad('bad_message', 'playback_ack.id 必须是 1-64 位标识', null);
    if (!Number.isInteger(message.startedAt) || message.startedAt < 0) {
      return bad('bad_message', 'playback_ack.startedAt 必须是非负整数', null);
    }
    if (!Number.isInteger(message.finishedAt) || message.finishedAt < message.startedAt) {
      return bad('bad_message', 'playback_ack.finishedAt 必须是不早于 startedAt 的整数', null);
    }
    if (!Number.isInteger(message.bytes) || message.bytes < 0) {
      return bad('bad_message', 'playback_ack.bytes 必须是非负整数', null);
    }
    if (!hasCap('audio')) return bad('bad_message', '设备没有声明 audio 能力', null);
    return {
      ok: true,
      value: {
        id: message.id,
        startedAt: message.startedAt,
        finishedAt: message.finishedAt,
        bytes: message.bytes,
      },
    };
  }

  if (type === 'action_result') {
    if (!isRequestId(message.correlationId)) {
      return bad('bad_message', 'action_result.correlationId 必须是 1-64 位标识', null);
    }
    if (typeof message.ok !== 'boolean') {
      return bad('bad_message', 'action_result.ok 必须是布尔值', null);
    }
    if (message.readback !== undefined && (message.readback === null || typeof message.readback !== 'object' || Array.isArray(message.readback))) {
      return bad('bad_message', 'action_result.readback 必须是对象', null);
    }
    if (message.detail !== undefined) {
      if (typeof message.detail !== 'string' || message.detail.length > 512) {
        return bad('bad_message', 'action_result.detail 必须是 0-512 字符字符串', null);
      }
    }
    return {
      ok: true,
      value: {
        correlationId: message.correlationId,
        ok: message.ok,
        readback: message.readback ?? null,
        detail: message.detail ?? '',
      },
    };
  }

  return bad('bad_message', `未知帧类型 ${type}`, null);
}

/**
 * 把一条可能太长的文本拆成若干完整帧。`base` 不含 textKey；每帧都会小于等于
 * maxBytes。单帧放得下时不加 part/total，放不下时加，设备按 part 拼接。
 *
 * 预算不是“正文长度”，而是 `maxBytes - JSON 外壳`。外壳里 part/total 的位数会
 * 随帧数变化，所以先按 `part:1,total:1` 估一个保守预算，实际帧超了就按 0.8
 * 递减重试；最多 12 次。失败时抛错，由调用方决定报错，绝不发超帧。
 */
export function buildTextFrames(base, textKey, text, maxBytes = MAX_FRAME_BYTES) {
  const value = String(text ?? '');
  const single = { ...base, [textKey]: value };
  const singleText = JSON.stringify(single);
  if (utf8Bytes(singleText) <= maxBytes) return [singleText];

  const probe = { ...base, [textKey]: '', part: 1, total: 1 };
  let budget = maxBytes - utf8Bytes(JSON.stringify(probe));
  if (budget < 4) throw new Error('帧头太大，放不下任何文本');

  for (let attempt = 0; attempt < 12; attempt += 1) {
    const chunks = splitUtf8(value, budget);
    const frames = chunks.map((chunk, index) => JSON.stringify({
      ...base,
      [textKey]: chunk,
      part: index + 1,
      total: chunks.length,
    }));
    if (frames.every((frame) => utf8Bytes(frame) <= maxBytes)) return frames;
    budget = Math.max(1, Math.floor(budget * 0.8));
  }
  throw new Error(`无法把文本拆进 ${maxBytes} 字节的帧`);
}
