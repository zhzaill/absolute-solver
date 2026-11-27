/** Compatibility exports over wire v1 with the shared Cardputer profile. */
import { validateHello as validateCoreHello } from 'absolute-solver-core/protocol';
import { CARDPUTER_PROFILE } from 'cortico-world-absolute-solver/profiles/cardputer';

export * from 'absolute-solver-core/protocol';
export const SERVER_NAME = CARDPUTER_PROFILE.serverName;
export const HELLO_DEFAULTS = CARDPUTER_PROFILE.helloDefaults;
export const senderKeyFor = CARDPUTER_PROFILE.senderKeyFor;

export function validateHello(message, options = {}) {
  return validateCoreHello(message, { ...HELLO_DEFAULTS, ...options });
}
