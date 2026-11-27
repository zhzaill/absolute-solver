import { CARDPUTER_PROFILE } from './cardputer.js';
import { WEB_PROFILE } from './web.js';

export { CARDPUTER_PROFILE, WEB_PROFILE };

export function resolveProfile(name = 'web') {
  if (name === 'web') return WEB_PROFILE;
  if (name === 'cardputer') return CARDPUTER_PROFILE;
  throw new Error(`Absolute Solver 不支持 profile：${String(name)}`);
}
