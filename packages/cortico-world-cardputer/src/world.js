/** Compatibility World shell. Device transport and Coo hooks are owned by Absolute Solver. */
import { fileURLToPath } from 'node:url';
import { DeviceWorldRuntime } from 'cortico-world-absolute-solver/runtime';
import { CARDPUTER_PROFILE } from 'cortico-world-absolute-solver/profiles/cardputer';
import { CONFIG_GROUP, DEFAULTS, ID, LABEL } from './config.js';

const ENV_PROMPT_FILE = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));

export class CardputerWorld extends DeviceWorldRuntime {
  constructor(cfg = {}, ctx = {}, deps = {}) {
    super(cfg, ctx, deps, {
      id: ID,
      label: LABEL,
      defaults: DEFAULTS,
      configGroup: CONFIG_GROUP,
      profile: CARDPUTER_PROFILE,
      toolPrefix: 'cp',
      promptFile: ENV_PROMPT_FILE,
    });
  }
}
