/**
 * 审批动作摘要。
 *
 * 审批不再绑定调用方自定义的字符串 key，而是绑定一个规范化动作：
 *   tool + args + target + risk + summary
 * digest 只覆盖这五个字段；nonce/expiresAt 是每次请求的防重放字段，不进入
 * digest，这样同一动作可以在「本会话/永久」里复用，但每次执行仍要消费新 nonce。
 *
 * 高风险判定：除 `read` 以外的动作都按高风险处理，禁止永久放行。
 */

import { createHash, randomBytes } from 'node:crypto';

export const RISK_LEVELS = Object.freeze([
  'read',
  'write',
  'destructive',
  'deploy',
  'motion',
  'network',
  'credential',
  'publish',
]);

const RISK_SET = new Set(RISK_LEVELS);
const TOOL_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const TARGET_RE = /^[A-Za-z0-9._:@/-]{1,128}$/;

/** 稳定 JSON：对象键排序，数组保序；拒绝 undefined/function/symbol。 */
export function canonicalJson(value) {
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('动作参数含非有限数字');
    return JSON.stringify(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    const parts = [];
    for (const key of keys) {
      const item = value[key];
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
        throw new Error(`动作参数 ${key} 不可序列化`);
      }
      parts.push(`${JSON.stringify(key)}:${canonicalJson(item)}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new Error(`动作参数类型不支持：${typeof value}`);
}

export function digestAction(action) {
  return createHash('sha256').update(canonicalJson(action), 'utf8').digest('hex');
}

export function shortDigest(digest) {
  return String(digest || '').slice(0, 12);
}

export function newNonce() {
  return randomBytes(8).toString('hex');
}

export function isHighRisk(risk) {
  return risk !== 'read';
}

/**
 * 服务端的高风险判定不能只信调用方自报的 risk。只有“工具名看起来是只读”
 * 且声明 risk=read 的动作才允许记住许可；其余一律高风险，包括未知工具。
 * 这是 fail-closed：模型把 shell 写成 read 也绕不过去。
 */
const READ_ONLY_TOOL_RE = /^(read|get|list|search|inspect|observe|status)([.:_-].*)?$/i;

export function isHighRiskAction(action) {
  if (!action || action.risk !== 'read') return true;
  return !READ_ONLY_TOOL_RE.test(String(action.tool || ''));
}

/**
 * 校验并归一化调用方给的动作。返回 { action, digest } 或抛错。
 * `summary` 是给人看的一句话；设备屏显示它和 digest 短码。
 */
export function normalizeAction(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('action 必须是对象');
  }
  const tool = String(input.tool || '');
  if (!TOOL_RE.test(tool)) throw new Error('action.tool 必须是 1-128 位工具名');

  const target = String(input.target || '');
  if (!TARGET_RE.test(target)) throw new Error('action.target 必须是 1-128 位目标标识');

  const risk = String(input.risk || '');
  if (!RISK_SET.has(risk)) throw new Error(`action.risk 必须是 ${RISK_LEVELS.join('/')}`);

  const summary = String(input.summary || '').trim();
  if (!summary || summary.length > 200) throw new Error('action.summary 必须是 1-200 字符');

  const args = input.args === undefined ? {} : input.args;
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('action.args 必须是对象');
  }
  if (Buffer.byteLength(canonicalJson(args), 'utf8') > 1024) {
    throw new Error('action.args 超过 1024 B，无法放进审批帧');
  }

  const action = { tool, args, target, risk, summary };
  const digest = digestAction(action);
  return { action, digest };
}
