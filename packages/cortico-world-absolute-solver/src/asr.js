/**
 * 上行音频适配器：把设备录到的 PCM16/16 kHz/mono 变成一句话。
 *
 * 选型自由：只要对方提供 OpenAI 兼容的 `/v1/audio/transcriptions`，这里就能接。
 * 桥不截断音频、不在失败时编造文本；失败原样报给设备。
 */

import { pcmToWav } from 'absolute-solver-core/audio';
import { endpoint, readLimited, validateHttpBase } from './endpoint.js';

const MAX_RESPONSE_BYTES = 64 * 1024;

export class AsrAdapter {
  constructor({ url = '', model = '', token = '', timeoutMs = 60_000 } = {}) {
    this.url = url ? validateHttpBase(url, 'ASR 地址')?.toString() ?? '' : '';
    this.model = model;
    this.token = token;
    this.timeoutMs = timeoutMs;
  }

  get enabled() {
    return Boolean(this.url);
  }

  async transcribe(pcm, { signal } = {}) {
    if (!this.enabled) throw new Error('ASR 未配置');
    if (!pcm || pcm.length === 0) throw new Error('没有可转写的音频');

    const wav = pcmToWav(pcm);
    const form = new FormData();
    form.append('file', new Blob([wav], { type: 'audio/wav' }), 'device.wav');
    if (this.model) form.append('model', this.model);
    form.append('response_format', 'json');

    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const headers = this.token ? { Authorization: `Bearer ${this.token}` } : {};
    const response = await fetch(endpoint(this.url, '/v1/audio/transcriptions'), {
      method: 'POST',
      headers,
      body: form,
      signal: combined,
      redirect: 'error',
    });
    const bytes = await readLimited(response, MAX_RESPONSE_BYTES);
    const text = bytes.toString('utf8');
    if (!response.ok) {
      const detail = text.slice(0, 200).replace(/\s+/g, ' ').trim();
      throw new Error(`ASR HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
    }
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error('ASR 返回的不是 JSON');
    }
    const transcript = typeof body?.text === 'string' ? body.text.trim() : '';
    if (!transcript) throw new Error('ASR 返回空文本');
    return transcript;
  }
}
