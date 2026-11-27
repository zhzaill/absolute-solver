/** Compatibility hub applying the World-owned Cardputer firmware profile. */
import { DeviceHub } from 'absolute-solver-core';
import { CARDPUTER_PROFILE } from 'cortico-world-absolute-solver/profiles/cardputer';
import { DEFAULTS } from './config.js';

export class CardputerHub extends DeviceHub {
  constructor(options = {}) {
    super({
      ...options,
      settings: options.settings || DEFAULTS,
      serverName: CARDPUTER_PROFILE.serverName,
      helloDefaults: CARDPUTER_PROFILE.helloDefaults,
    });
  }
}
