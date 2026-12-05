import { DEFAULTS, ID, LABEL } from './config.js';
import { AbsoluteSolverWorld } from './world.js';
import { bindOptions, validateDeviceConfig } from './runtime-config.js';

export const ABSOLUTE_SOLVER = {
  id: ID,
  label: LABEL,
  defaults: () => structuredClone(DEFAULTS),
  preflight: ({ cfg = {} } = {}) => {
    validateDeviceConfig(cfg);
    if (cfg.directoryUrl) {
      let url;
      try { url = new URL(cfg.directoryUrl); } catch { throw new Error('Absolute Solver 服务目录地址无效'); }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error('Absolute Solver 服务目录地址无效');
      }
    }
  },
  configOptions: (kind, language) => kind === 'absolute-solver.bind' ? bindOptions(language) : [],
  describe: {
    tools: new AbsoluteSolverWorld().tools().map(({ handler, ...tool }) => tool),
    events: [{
      type: 'absolute-solver.message',
      description: 'profile 设备键盘或 ASR 的用户消息；默认 interrupt，mode=queue 时 piggyback。',
      trigger: 'interrupt',
    }, {
      type: 'absolute-solver.device-result',
      description: '主机设备适配器的原任务终态。保留 requestId、correlationId、taskId、physical 和模拟证据；缺回执不会伪造成功。',
      trigger: 'piggyback',
    }],
  },
  create: (ctx = {}) => new AbsoluteSolverWorld(ctx),
};

export default ABSOLUTE_SOLVER;
