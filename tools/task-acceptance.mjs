#!/usr/bin/env node
/**
 * Offline intent/event acceptance for the three-timeline contract.
 *
 * A pass means: the tools only accept intents, the native task id comes back
 * immediately, started/completed arrive later as `absolute-solver.robot-event`,
 * no task-query tool exists, and a slow Cortico consumer only causes bounded
 * event drops (the machine loop never waits).
 *
 * `physicalAcceptance` stays `not_run`: this script never proves real motion.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { AbsoluteSolverWorld } from '../packages/cortico-world-absolute-solver/src/world.js';
import { createSimAdapter } from '../packages/cortico-world-absolute-solver/src/adapters/sim.js';

const FORBIDDEN_TOOLS = ['robot_move_head', 'robot_status', 'task_status', 'task_cancel', 'solver_confirm'];

function parseArgs(argv) {
  const options = { adapter: 'sim', action: 'look-left' };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (arg === '--physical') { options.physical = true; continue; }
    if (!['--adapter', '--action', '--site-record', '--output'].includes(arg)) throw new Error(`unknown_argument:${arg}`);
    const value = argv[++index];
    if (!value || value.startsWith('--')) throw new Error(`missing_value:${arg}`);
    options[arg === '--site-record' ? 'siteRecord' : arg.slice(2)] = value;
  }
  return options;
}

async function until(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(20);
  }
  return predicate();
}

function invoke(world, name, args = {}, context) {
  return world.tools().find(tool => tool.name === name).handler(args, context).then(JSON.parse);
}

/** One intent: accepted now, transitions later, and no way to ask for status. */
async function intentEventRun({ adapterName, cfg, secret }) {
  const events = [];
  const world = new AbsoluteSolverWorld({
    cfg: { directoryUrl: '', eventLogPath: '', port: 0, robotAdapter: adapterName, ...cfg },
    secret,
  });
  try {
    await world.start({ pushEvent: async event => { events.push(event); return { cursor: events.length }; } });
    const names = world.tools().map(tool => tool.name);
    const forbidden = FORBIDDEN_TOOLS.filter(name => names.includes(name));
    const noQuerySurface = forbidden.length === 0 && !names.some(name => name.startsWith('solver_device_'));
    const startedAt = Date.now();
    const motion = await invoke(world, 'robot_play_motion', { name: 'look_left_and_center' }, { callId: 'acceptance-motion' });
    const elapsedMs = Date.now() - startedAt;
    const acceptedOnly = motion.ok === true && motion.accepted === true && motion.state === 'accepted'
      && typeof motion.taskId === 'string' && motion.taskId.length > 0
      && !('completed' in motion) && !('terminal' in motion) && !('evidence' in motion);
    const evenIfInstant = await invoke(world, 'robot_play_motion', { name: 'look_left_and_center' }, { callId: 'acceptance-motion-2' });

    const ownEvents = () => events.filter(event => event.type === 'absolute-solver.robot-event' && event.meta?.taskId === motion.taskId);
    const observed = await until(() => ownEvents().some(event => event.meta.transition === 'completed'));
    const transitions = ownEvents().map(event => event.meta.transition);
    const semanticOnly = ownEvents().every(event =>
      event.origin === 'internal' && event.source === 'absolute-solver'
      && event.meta.channel === 'robot.semantic'
      && event.meta.simulated === motion.simulated
      && !JSON.stringify(event).includes('evidence'));
    const noConfirmFrames = names.every(name => !name.includes('confirm'));

    return {
      ok: noQuerySurface && acceptedOnly && semanticOnly && observed && noConfirmFrames,
      noQuerySurface, forbidden, acceptedOnly, semanticOnly, noConfirmFrames,
      eventType: 'absolute-solver.robot-event',
      elapsedMs, taskId: motion.taskId, motion, secondMotionState: evenIfInstant.state,
      transitions, events: ownEvents(),
    };
  } finally {
    await world.stop();
  }
}

/** A consumer that never resolves must only fill/drop the bounded queue. */
async function boundedDropRun({ capacity = 2 } = {}) {
  const world = new AbsoluteSolverWorld(
    {
      cfg: {
        directoryUrl: '', eventLogPath: '', port: 0,
        robotAdapter: 'sim', robotEventQueueCapacity: capacity, robotEventIntervalMs: 100,
      },
    },
    { adapters: [createSimAdapter({ durationMs: 5000 })] },
  );
  const never = new Promise(() => {});
  const dispatches = [];
  let slowestDispatchMs = 0;
  try {
    await world.start({ pushEvent: () => never });
    for (let index = 0; index < capacity + 6; index++) {
      const at = Date.now();
      dispatches.push(await invoke(world, 'robot_play_motion', { name: 'look_left_and_center' }, { callId: `drop-${index}` }));
      slowestDispatchMs = Math.max(slowestDispatchMs, Date.now() - at);
    }
    // Give the single in-flight delivery a chance to start, then keep offering.
    await delay(150);
    for (let index = 0; index < 3; index++) {
      world.semanticQueue.offer({
        type: 'absolute-solver.robot-event', ts: new Date().toISOString(), origin: 'internal', source: 'absolute-solver',
        text: 'synthetic overflow probe', meta: { channel: 'robot.semantic', transition: 'abnormal', deviceId: 'sim-robot', taskId: null, callId: null, simulated: true },
      });
    }
    const stats = world.semanticQueue.stats();
    const timedOut = dispatches.find(result => result.state === 'unknown');
    return {
      ok: dispatches.every(result => result.accepted === true && result.state === 'accepted')
        && timedOut === undefined
        && stats.pending <= stats.capacity
        && stats.dropped > 0
        && slowestDispatchMs < 1000,
      capacity: stats.capacity,
      pending: stats.pending,
      dropped: stats.dropped,
      inFlight: stats.inFlight,
      dispatches: dispatches.length,
      slowestDispatchMs,
    };
  } finally {
    await world.stop();
  }
}

export async function runAcceptance({ adapter = 'sim', action = 'look-left', physical = false, siteRecord, cfg = {}, secret = name => process.env[name] || '' } = {}) {
  if (action !== 'look-left' || !['sim', 'kiss'].includes(adapter)) throw new Error('unsupported_acceptance');
  const base = { adapter, action, at: new Date().toISOString(), physicalAcceptance: 'not_run', simulated: adapter === 'sim' };
  if (adapter === 'kiss') {
    let site;
    try { site = typeof siteRecord === 'string' ? JSON.parse(await readFile(siteRecord, 'utf8')) : siteRecord; } catch { /* Record remains absent. */ }
    const needed = ['supported', 'operatorPresent', 'controllerReady', 'profileAccepted', 'singleOwner', 'oneMotion'];
    if (!physical || !site || needed.some(key => site[key] !== true) || !site.operator || !site.profileId || !site.acceptedAt ||
        !Number.isFinite(Date.parse(site.acceptedAt)) || Math.abs(Date.now() - Date.parse(site.acceptedAt)) > 3600000) {
      const consoleUrl = cfg.kissConsoleUrl || process.env.KISS_CONSOLE_URL || 'http://127.0.0.1:8090';
      const token = secret(cfg.kissTokenSecret || 'MICRODUCK_PERFORMANCE_TOKEN');
      let reachable = false, httpStatus = null;
      try {
        const endpoint = new URL(consoleUrl);
        if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw new Error('invalid_kiss_url');
        const response = await fetch(new URL('/api/performance/capability', endpoint), {
          headers: { Origin: endpoint.origin, 'X-Control-Token': token }, redirect: 'error', signal: AbortSignal.timeout(2000),
        });
        reachable = true; httpStatus = response.status;
        await response.body?.cancel();
      } catch { /* Diagnostics never start or configure the device. */ }
      return { ...base, ok: false, simulated: false, state: 'blocked', reason: 'current_site_record_and_physical_start_required',
        diagnostics: { reachable, httpStatus, tokenConfigured: Boolean(token), currentSiteRecord: false } };
    }
    cfg = { ...cfg, kissProfileId: site.profileId, kissPhysical: true };
  }
  const intent = await intentEventRun({
    adapterName: adapter,
    cfg: { kissConsoleUrl: process.env.KISS_CONSOLE_URL || 'http://127.0.0.1:8090', ...cfg },
    secret,
  });
  const bounded = await boundedDropRun();
  return {
    ...base,
    ok: intent.ok && bounded.ok,
    state: intent.ok && bounded.ok ? 'accepted_with_events' : 'unknown',
    simulated: intent.motion?.simulated === true,
    tools: ['robot_play_motion', 'robot_stop'],
    intent,
    bounded,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) console.log('Usage: node tools/task-acceptance.mjs --adapter sim|kiss --action look-left [--physical --site-record <json>] [--output <json>]');
    else {
      const result = await runAcceptance(options);
      const json = JSON.stringify(result, null, 2);
      if (options.output) { await mkdir(dirname(options.output), { recursive: true }); await writeFile(options.output, `${json}\n`); }
      console.log(json);
      if (!result.ok) process.exitCode = 2;
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error?.message || 'acceptance_failed', physicalAcceptance: 'not_run' }));
    process.exitCode = 1;
  }
}
