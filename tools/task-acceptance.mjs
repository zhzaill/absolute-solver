#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { AbsoluteSolverWorld } from '../packages/cortico-world-absolute-solver/src/world.js';
import { createSimAdapter } from '../packages/absolute-solver-core/test/fixtures/sim-adapter.mjs';
import { createSlowAdapter } from '../packages/absolute-solver-core/test/fixtures/slow-adapter.mjs';

function parseArgs(argv) {
  const options = { adapter: 'sim', action: 'look-left' };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (!['--adapter', '--action'].includes(arg)) throw new Error(`unknown_argument:${arg}`);
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`missing_value:${arg}`);
    options[arg.slice(2)] = value;
    index += 1;
  }
  return options;
}

function printUsage() {
  console.log('Usage: node tools/task-acceptance.mjs [--adapter sim|slow|kiss] [--action look-left]');
}

export async function runAcceptance({ adapter: kind = 'sim', action = 'look-left' } = {}) {
  if (action !== 'look-left') throw new Error(`unsupported_action:${action}`);
  if (kind === 'kiss') {
    return { ok: false, adapter: kind, state: 'blocked', reason: 'kiss_adapter_not_configured', simulated: false, physicalAcceptance: 'not_run' };
  }
  if (!['sim', 'slow'].includes(kind)) throw new Error(`unsupported_adapter:${kind}`);

  const adapter = kind === 'slow' ? createSlowAdapter() : createSimAdapter();
  const world = new AbsoluteSolverWorld({ cfg: { profile: 'web' } });
  try {
    const descriptor = await world.registerAdapter(adapter);
    const invoke = world.tools().find(tool => tool.name === 'solver_device_invoke');
    const response = await invoke.handler({
      deviceId: descriptor.deviceId,
      capability: 'play_motion',
      requestId: randomUUID(),
      mode: 'shadow',
      args: { name: 'look_left_and_center' },
    });
    const result = JSON.parse(response);
    return {
      ok: result.state === 'completed' || result.state === 'running',
      adapter: kind,
      action,
      state: result.state,
      taskId: result.taskId ?? null,
      simulated: result.simulated === true,
      physicalAcceptance: 'not_run',
      result,
    };
  } finally {
    await world.adapterRegistry.stop();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) printUsage();
    else {
      const result = await runAcceptance(options);
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exitCode = 2;
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    process.exitCode = 1;
  }
}
