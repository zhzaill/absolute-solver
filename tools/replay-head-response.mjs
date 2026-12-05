#!/usr/bin/env node
/** Read-only MD-01 recording review. The robot-specific mapping stays outside core. */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyTrajectory } from 'absolute-solver-core';

const radToDeg = value => value * 180 / Math.PI;
const compare = (path, op, value, extra = {}) => ({ path: `facts.${path}`, op, value, ...extra });

// This is a retrospective analysis profile, not an executable skill or deployment profile.
export const headResponseContract = {
  version: 1, id: 'md01-recorded-head-response-v1', maxGapMs: 50,
  invariants: [
    compare('policy', 'eq', 'walk'), compare('fallen', 'eq', false), compare('limp', 'eq', false),
    compare('bodyDriftMm', 'lte', 5), compare('bodyYawDeltaDeg', 'within', 0, { tolerance: 2 }),
    compare('otherHeadCommandRad', 'lte', 0.05), compare('baseCommand', 'eq', 0),
    compare('missed', 'eq', { baseline: 'facts.missed' }), compare('loopHz', 'gte', 45),
  ],
  stages: [
    { id: 'commanded', withinMs: 20000, conditions: [compare('headCommandRad', 'gte', 0.2)] },
    { id: 'look_and_hold', withinMs: 3000, holdMs: 120,
      conditions: [compare('yawDeg', 'gte', { baseline: 'facts.yawDeg', offset: 10 }), compare('headCommandRad', 'gte', 0.2)] },
    { id: 'released', withinMs: 12000, conditions: [compare('headCommandRad', 'within', 0, { tolerance: 0.02 })] },
    { id: 'center_and_stop', withinMs: 3000, holdMs: 300,
      conditions: [compare('yawDeg', 'within', { baseline: 'facts.yawDeg' }, { tolerance: 3 }),
        compare('yawSpeedDegS', 'within', 0, { tolerance: 5 }), compare('headCommandRad', 'within', 0, { tolerance: 0.02 })] },
  ],
};

function finite(value, name, index) {
  if (!Number.isFinite(value)) throw new Error(`Recording frame ${index}: missing or invalid ${name}`);
  return value;
}

export function mapHeadRecording(text) {
  const recordingSha256 = createHash('sha256').update(text).digest('hex');
  const rows = text.replace(/^\uFEFF/, '').trim().split(/\r?\n/).map((line, index) => {
    try { return JSON.parse(line); } catch { throw new Error(`Invalid recording JSON at line ${index + 1}`); }
  });
  if (rows.length < 2 || rows.length > 100000) throw new Error('Recording requires 2..100000 frames');
  const origin = rows[0];
  const start = finite(origin.source_t, 'source_t', 0);
  const initialPosition = origin.odom?.position;
  if (!Array.isArray(initialPosition) || initialPosition.length < 2) throw new Error('Recording requires odom.position');
  initialPosition.slice(0, 2).forEach(value => finite(value, 'initial position', 0));
  const initialYaw = finite(origin.odom?.yaw, 'initial yaw', 0);
  const frames = rows.map((row, index) => {
    if (!Array.isArray(row.head) || row.head.length !== 4 || !Array.isArray(row.joints) || row.joints.length <= 7 ||
        !Array.isArray(row.move?.requested) || row.move.requested.length !== 3 ||
        !Array.isArray(row.odom?.position) || row.odom.position.length < 2 || typeof row.policy !== 'string' ||
        typeof row.safety?.fallen !== 'boolean' || typeof row.safety?.limp !== 'boolean') throw new Error(`Recording frame ${index}: incompatible MD-01 fields`);
    row.head.forEach(value => finite(value, 'head', index));
    const command = row.move.requested.map(value => finite(value, 'move.requested', index));
    const sourceTime = finite(row.source_t, 'source_t', index);
    const yaw = radToDeg(finite(row.joints[7], 'joints[7]', index));
    const deltaTime = index ? sourceTime - rows[index - 1].source_t : 0;
    // Derive speed from measured angles and source time; no servo velocity-unit assumption.
    const yawSpeedDegS = deltaTime > 0 ? (yaw - radToDeg(rows[index - 1].joints[7])) / deltaTime : 0;
    // The legacy recording carries no boot ID. This identity scopes one input file only.
    return {
      timeMs: (sourceTime - start) * 1000,
      sequence: row.source_ns,
      sessionId: `recording:${recordingSha256}`, simulated: false,
      facts: {
        yawDeg: yaw, yawSpeedDegS,
        headCommandRad: row.head[2], otherHeadCommandRad: Math.max(...[0, 1, 3].map(slot => Math.abs(row.head[slot]))),
        bodyDriftMm: Math.hypot(...initialPosition.slice(0, 2).map((value, axis) => finite(row.odom.position[axis], 'position', index) - value)) * 1000,
        bodyYawDeltaDeg: radToDeg(Math.atan2(Math.sin(finite(row.odom.yaw, 'yaw', index) - initialYaw), Math.cos(row.odom.yaw - initialYaw))),
        baseCommand: Math.max(...command.map(Math.abs)), policy: row.policy,
        fallen: row.safety.fallen, limp: row.safety.limp,
        loopHz: finite(row.loop?.hz, 'loop.hz', index), missed: finite(row.loop?.missed, 'loop.missed', index),
      },
    };
  });
  return { schema: 'solver.feedback-trace/v1', provenance: {
    recordingSha256, source: 'historical-md01-recording', identityScope: 'file_only',
    hardwareSessionVerified: false, speedSource: 'measured_joint_angle_source_time_difference', mapping: 'md01-v4-head-yaw-servo-index-7',
  }, frames };
}

function injected(trace, name, change) {
  const copy = structuredClone(trace);
  copy.provenance = { ...copy.provenance, source: 'fault_injection', fault: name, simulated: true };
  copy.frames.forEach(frame => { frame.simulated = true; });
  change(copy.frames);
  copy.frames.forEach((frame, index) => {
    const previous = copy.frames[index - 1];
    frame.facts.yawSpeedDegS = previous
      ? (frame.facts.yawDeg - previous.facts.yawDeg) / ((frame.timeMs - previous.timeMs) / 1000) : 0;
  });
  return copy;
}

export function reviewHeadRecording(trace) {
  const frames = trace.frames;
  const moving = frames.findIndex(frame => frame.facts.yawDeg - frames[0].facts.yawDeg >= 10);
  const release = frames.findIndex((frame, index) => index > moving && Math.abs(frame.facts.headCommandRad) <= 0.02);
  if (moving < 1 || release <= moving) throw new Error('Fault comparison needs a recording containing a left turn and release');
  const cases = [
    ['recording', trace, 'achieved', 'all_stages_verified'],
    ['never_turned', injected(trace, 'never_turned', items => items.forEach(frame => { frame.facts.yawDeg = items[0].facts.yawDeg; frame.facts.yawSpeedDegS = 0; })), 'not_achieved', 'stage_deadline_exceeded'],
    ['hold_interrupted', injected(trace, 'hold_interrupted', items => {
      for (let index = moving; index < release; index++) if (index % 2) items[index].facts.yawDeg = items[0].facts.yawDeg;
    }), 'not_achieved', 'stage_deadline_exceeded'],
    ['feedback_gap', injected(trace, 'feedback_gap', items => { items.splice(moving + 2, 10); }), 'unknown', 'feedback_gap'],
    ['source_replayed', injected(trace, 'source_replayed', items => { items[moving + 2].sequence = items[moving + 1].sequence; }), 'unknown', 'source_sequence_not_increasing'],
    ['session_changed', injected(trace, 'session_changed', items => { for (const frame of items.slice(moving + 2)) frame.sessionId += ':restart'; }), 'unknown', 'source_session_changed'],
    ['body_drift', injected(trace, 'body_drift', items => { items[moving + 2].facts.bodyDriftMm = 20; }), 'not_achieved', 'invariant_violated'],
    ['return_too_late', injected(trace, 'return_too_late', items => {
      const until = items[release].timeMs + 3500;
      for (const frame of items.slice(release)) if (frame.timeMs < until) frame.facts.yawDeg = items[0].facts.yawDeg + 15;
    }), 'not_achieved', 'stage_deadline_exceeded'],
  ];
  return cases.map(([name, input, expected, reason]) => {
    const verdict = verifyTrajectory(input, headResponseContract);
    const last = input.frames.at(-1).facts;
    const finalFrameCentered = Math.abs(last.yawDeg - input.frames[0].facts.yawDeg) <= 3 && Math.abs(last.yawSpeedDegS) <= 5;
    return { name, expected, expectedReason: reason, matched: verdict.status === expected && verdict.reason === reason,
      injected: name !== 'recording', inputSimulated: name !== 'recording', finalFrameCentered, ...verdict };
  });
}

async function main() {
  const args = process.argv.slice(2);
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    if (!['--recording', '--output'].includes(args[index]) || !args[index + 1] || options[args[index]]) throw new Error('Usage: npm run replay:head -- --recording MD01.ndjson [--output DIRECTORY]');
    options[args[index]] = args[index + 1];
  }
  if (!options['--recording']) throw new Error('--recording is required; this tool only reads an existing recording');
  const trace = mapHeadRecording(await readFile(options['--recording'], 'utf8'));
  const cases = reviewHeadRecording(trace);
  const report = { schema: 'solver.trajectory-review/v1', scope: 'offline_recording_analysis',
    recording: resolve(options['--recording']), provenance: trace.provenance,
    physicalAcceptance: 'not_run', frames: trace.frames.length, cases };
  const lines = ['# Recorded head-response verification', '',
    `Frames: ${trace.frames.length}. Source SHA-256: ${trace.provenance.recordingSha256}.`, '',
    'Offline analysis of historical feedback. Session identity is file-scoped; hardware boot identity is unverified.',
    'Injected cases are altered copies, not new hardware measurements. Final-frame comparison is a deliberately limited baseline, not KISS execution.', '',
    'Frame indices are zero-based. Speed is derived from measured angle and source-time differences.', '',
    '| Case | Last frame centered | Full trajectory | Reason | Frame |', '|---|---|---|---|---|',
    ...cases.map(item => `| ${item.name} | ${item.finalFrameCentered} | ${item.status} | ${item.reason} | ${item.counterexample?.frame ?? '—'} |`), '',
    ...cases[0].stages.map(stage => `- ${stage.id}: frames ${stage.firstFrame}–${stage.lastFrame}, ${stage.heldMs.toFixed(1)} ms, ${stage.samples} samples.`), ''];
  if (options['--output']) {
    const directory = resolve(options['--output']);
    await mkdir(directory, { recursive: true });
    await Promise.all([
      ['trace.json', trace], ['contract.json', headResponseContract], ['report.json', report],
    ].map(([name, value]) => writeFile(resolve(directory, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })));
    await writeFile(resolve(directory, 'report.md'), lines.join('\n'), { flag: 'wx' });
    console.log(`Evidence: ${directory}`);
  }
  console.log(lines.join('\n'));
  if (cases.some(item => !item.matched)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 2; });
}
