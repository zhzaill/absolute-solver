/**
 * PCM16 / 16 kHz / mono 的窄工具集。
 *
 * 二期音频只看这一种格式：上行是设备按住说话的裸 PCM，下行是 TTS 返回的裸 PCM
 * 或 WAV（任意采样率，统一抽取到 16 kHz）。碰到别的容器明确报错，避免把 MP3
 * 字节当 PCM 播成一串噪声。
 */

import { AUDIO_BITS, AUDIO_CHANNELS, AUDIO_SAMPLE_RATE } from './protocol.js';

export function durationMsForPcm(bytes) {
  return Math.round((bytes / (AUDIO_SAMPLE_RATE * AUDIO_CHANNELS * (AUDIO_BITS / 8))) * 1000);
}

/** 给 ASR 用的最小 WAV 头；输入是裸 PCM。 */
export function pcmToWav(pcm, sampleRate = AUDIO_SAMPLE_RATE, channels = AUDIO_CHANNELS, bits = AUDIO_BITS) {
  const data = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
  if (data.length % 2 !== 0) throw new Error('PCM 字节数必须是偶数');
  const blockAlign = channels * (bits / 8);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * blockAlign, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bits, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/**
 * 解析 TTS 音频响应。
 * - 裸 PCM：直接返回；
 * - RIFF/WAVE + PCM16 + 单声道 + 16 kHz：剥出 data 段；
 * - 其他容器：抛错，绝不猜。
 */
export function parsePcmAudio(bytes, mime = '') {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buffer.length === 0) throw new Error('TTS 返回空音频');
  if (buffer.length % 2 !== 0) throw new Error('TTS 音频字节数不是偶数，不像 PCM16');

  const riff = buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WAVE';
  if (!riff) {
    const type = String(mime || '').split(';')[0].trim().toLowerCase();
    if (type && !['audio/pcm', 'audio/l16', 'application/octet-stream', 'audio/wav', 'audio/x-wav', 'audio/wave'].includes(type)) {
      throw new Error(`TTS 返回了不支持的容器 ${type}；需要 PCM16/16kHz/mono 或同格式 WAV`);
    }
    return { pcm: buffer, sampleRate: AUDIO_SAMPLE_RATE, channels: AUDIO_CHANNELS, bits: AUDIO_BITS };
  }

  let offset = 12;
  let fmt = null;
  let data = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (body + size > buffer.length) throw new Error('WAV 块长度越界');
    if (id === 'fmt ') {
      if (size < 16) throw new Error('WAV fmt 块过短');
      fmt = {
        format: buffer.readUInt16LE(body),
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        bits: buffer.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      data = buffer.subarray(body, body + size);
    }
    offset = body + size + (size % 2);
  }

  if (!fmt || !data) throw new Error('WAV 缺少 fmt 或 data 块');
  if (fmt.format !== 1) throw new Error(`WAV 不是 PCM（format=${fmt.format}）`);
  if (fmt.channels !== AUDIO_CHANNELS) throw new Error(`WAV 声道数 ${fmt.channels}，需要 ${AUDIO_CHANNELS}`);
  if (fmt.bits !== AUDIO_BITS) throw new Error(`WAV 位深 ${fmt.bits}，需要 ${AUDIO_BITS}`);
  if (data.length % 2 !== 0) throw new Error('WAV data 字节数不是偶数');
  // 下行统一成 16 kHz：本机 TTS 给的是 64 kHz WAV，这里抽取到 16 kHz 再交给设备
  const pcm = resampleTo16k(Buffer.from(data), fmt.sampleRate);
  return { pcm, sampleRate: AUDIO_SAMPLE_RATE, channels: fmt.channels, bits: fmt.bits };
}


/**
 * 重采样到 16 kHz PCM16（下行 TTS 用）。
 * 整数倍率（如 64000/16000 = 4）：每 ratio 个样本取均值——等价于低通滤波后抽取，
 * 不需要重采样库；非整数倍率退回线性插值。输入输出都是 16bit 小端。
 */
export function resampleTo16k(pcm, sampleRate) {
  const data = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new Error('采样率无效');
  if (sampleRate === AUDIO_SAMPLE_RATE) return data;
  if (data.length < 2) return Buffer.alloc(0);

  const srcSamples = data.length >> 1;
  const ratio = sampleRate / AUDIO_SAMPLE_RATE;

  if (Number.isInteger(ratio) && ratio >= 2) {
    const dstCount = Math.floor(srcSamples / ratio);
    const out = Buffer.alloc(dstCount * 2);
    for (let i = 0; i < dstCount; i += 1) {
      let sum = 0;
      const base = i * ratio;
      for (let k = 0; k < ratio; k += 1) sum += data.readInt16LE((base + k) * 2);
      out.writeInt16LE(Math.round(sum / ratio), i * 2);
    }
    return out;
  }

  const dstCount = Math.floor(srcSamples / ratio);
  const out = Buffer.alloc(dstCount * 2);
  for (let i = 0; i < dstCount; i += 1) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const frac = pos - i0;
    const s0 = data.readInt16LE(Math.min(i0, srcSamples - 1) * 2);
    const s1 = data.readInt16LE(Math.min(i0 + 1, srcSamples - 1) * 2);
    out.writeInt16LE(Math.round(s0 + (s1 - s0) * frac), i * 2);
  }
  return out;
}

/** 按 100 ms 一块切 PCM，单块不超过 maxBytes。 */
export function chunkPcm(pcm, maxBytes = 3_200) {
  const buffer = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
  const size = Math.max(2, maxBytes - (maxBytes % 2));
  const chunks = [];
  for (let offset = 0; offset < buffer.length; offset += size) {
    chunks.push(buffer.subarray(offset, Math.min(offset + size, buffer.length)));
  }
  return chunks;
}
