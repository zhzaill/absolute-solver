/**
 * 下行音频适配器：把一段文本合成 PCM16/16 kHz/mono。
 *
 * 选型自由：对方提供 OpenAI 兼容的 `/v1/audio/speech` 即可。桥只接受裸 PCM 或
 * 同格式 WAV；其他容器明确报错。长文本按句子切段合成后拼接，不截断。
 */

import { parsePcmAudio } from 'absolute-solver-core/audio';
import { endpoint, readLimited, validateHttpBase } from './endpoint.js';

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const DEFAULT_SEGMENT_CHARS = 1_200;

/** 按句末标点切段；超长段再按码点硬切，绝不丢字。 */
export function splitForSpeech(text, maxChars = DEFAULT_SEGMENT_CHARS) {
  const value = String(text ?? '').trim();
  if (!value) return [];
  if (!Number.isInteger(maxChars) || maxChars < 1) throw new Error('maxChars 必须是正整数');

  const sentences = value.match(/[^。！？!?；;\n]+[。！？!?；;]?|[。！？!?；;\n]+/g) ?? [value];
  const segments = [];
  let current = '';
  const flush = () => {
    if (current.trim()) segments.push(current.trim());
    current = '';
  };

  for (const sentence of sentences) {
    if (sentence.length <= maxChars) {
      if (current.length + sentence.length > maxChars) flush();
      current += sentence;
      continue;
    }
    flush();
    let rest = sentence;
    while (rest.length > maxChars) {
      // 按码点切，避免把代理对劈成两半；切片长度按 code point 计数。
      const points = [...rest];
      segments.push(points.slice(0, maxChars).join(''));
      rest = points.slice(maxChars).join('');
    }
    if (rest) current = rest;
  }
  flush();
  return segments;
}

export class TtsAdapter {
  constructor({ url = '', model = '', voice = '', token = '', timeoutMs = 120_000 } = {}) {
    this.url = url ? validateHttpBase(url, 'TTS 地址')?.toString() ?? '' : '';
    this.model = model;
    this.voice = voice;
    this.token = token;
    this.timeoutMs = timeoutMs;
  }

  get enabled() {
    return Boolean(this.url);
  }

  async synthesize(text, { signal } = {}) {
    if (!this.enabled) throw new Error('TTS 未配置');
    const segments = splitForSpeech(text);
    if (segments.length === 0) throw new Error('没有可合成的文本');

    const chunks = [];
    for (const segment of segments) {
      signal?.throwIfAborted();
      const audio = await this.#one(segment, signal);
      chunks.push(audio.pcm);
    }
    return Buffer.concat(chunks);
  }

  async #one(text, signal) {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const headers = { 'content-type': 'application/json' };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const payload = {
      input: text,
      response_format: 'wav', // 本机 TTS 只给 WAV；16k 转换在 audio.js 里做
      ...(this.model ? { model: this.model } : {}),
      ...(this.voice ? { voice: this.voice } : {}),
    };
    const response = await fetch(endpoint(this.url, '/v1/audio/speech'), {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: combined,
      redirect: 'error',
    });
    const bytes = await readLimited(response, MAX_RESPONSE_BYTES);
    if (!response.ok) {
      const detail = bytes.toString('utf8').slice(0, 200).replace(/\s+/g, ' ').trim();
      throw new Error(`TTS HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
    }
    return parsePcmAudio(bytes, response.headers.get('content-type') || '');
  }
}
