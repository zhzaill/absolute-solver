import { CARDPUTER_PROFILE } from './cardputer.js';
import { WEB_PROFILE } from './web.js';

export { CARDPUTER_PROFILE, WEB_PROFILE };

const profiles = new Map([['web', WEB_PROFILE], ['cardputer', CARDPUTER_PROFILE]]);

/** Trusted host extension point; a profile never grants execution authority. */
export function registerProfile(profile) {
  if (!profile || !/^[a-z][a-z0-9_-]{0,63}$/.test(profile.id || '') ||
      typeof profile.serverName !== 'string' || !profile.serverName ||
      typeof profile.senderKeyFor !== 'function' || !profile.helloDefaults ||
      !Array.isArray(profile.helloDefaults.caps) ||
      profile.helloDefaults.caps.some(cap => !['text', 'audio', 'confirm', 'display'].includes(cap))) {
    throw new Error('Invalid wire-v1 device profile');
  }
  if (profiles.has(profile.id)) throw new Error(`Profile already registered: ${profile.id}`);
  const registered = Object.freeze({ ...profile, helloDefaults: Object.freeze({
    ...profile.helloDefaults, caps: Object.freeze([...profile.helloDefaults.caps]),
  }) });
  profiles.set(profile.id, registered);
  return () => { if (profiles.get(profile.id) === registered) profiles.delete(profile.id); };
}

export function listProfiles() {
  return [...profiles.values()].map(({ id, label }) => ({ id, label: label || id }));
}

export function resolveProfile(name = 'web') {
  if (profiles.has(name)) return profiles.get(name);
  throw new Error(`Absolute Solver 不支持 profile：${String(name)}`);
}
