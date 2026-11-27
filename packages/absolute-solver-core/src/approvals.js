/**
 * 审批记忆。
 *
 *   1 = 同意一次   不进这里
 *   2 = 拒绝       不进这里
 *   3 = 本会话     只存在进程内存，进程重启即失效
 *   4 = 永久       写调用方显式提供的文件；无文件时仅保留在内存
 *
 * 只记「这个动作 digest 已被允许」，不记动作参数或提示词正文；key 是
 * `action.digest`。高风险动作不会走到这里。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const VERSION = 1;

export class ApprovalStore {
  constructor(file) {
    this.file = file || '';
    this.session = new Set();
    this.always = new Set();
    this.lastError = null;
    this.load();
  }

  load() {
    if (!this.file || !existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'));
      if (raw?.version !== VERSION) return;
      for (const key of Array.isArray(raw.always) ? raw.always : []) {
        if (typeof key === 'string' && key) this.always.add(key);
      }
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
    }
  }

  /** 'session' | 'always' | null */
  lookup(key) {
    if (typeof key !== 'string' || !key) return null;
    if (this.always.has(key)) return 'always';
    if (this.session.has(key)) return 'session';
    return null;
  }

  remember(key, scope) {
    if (typeof key !== 'string' || !key) throw new Error('审批 key 不能为空');
    if (scope === 'session') {
      this.session.add(key);
      return 'session';
    }
    if (scope === 'always') {
      this.always.add(key);
      this.save();
      return 'always';
    }
    throw new Error(`未知审批范围 ${scope}`);
  }

  revoke(key) {
    const removedSession = this.session.delete(key);
    const removedAlways = this.always.delete(key);
    if (removedAlways) this.save();
    return removedSession || removedAlways;
  }

  list() {
    return [
      ...[...this.session].map((key) => ({ key, scope: 'session' })),
      ...[...this.always].map((key) => ({ key, scope: 'always' })),
    ].sort((a, b) => a.key.localeCompare(b.key));
  }

  save() {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    const body = JSON.stringify({ version: VERSION, always: [...this.always].sort() }, null, 2);
    writeFileSync(tmp, `${body}\n`, 'utf8');
    renameSync(tmp, this.file);
  }
}
