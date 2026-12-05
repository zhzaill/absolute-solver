import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeTrajectoryContract, verifyTrajectory } from '../src/index.js';

const condition = (path, op, value, extra = {}) => ({ path: `facts.${path}`, op, value, ...extra });
const contract = () => ({
  version: 1, id: 'turn-hold-return', maxGapMs: 100,
  invariants: [condition('owner', 'eq', 'task'), condition('bodyDriftMm', 'lte', 5)],
  stages: [
    { id: 'left', withinMs: 400, holdMs: 100, conditions: [condition('yaw', 'gte', { baseline: 'facts.yaw', offset: 10 })] },
    { id: 'center', withinMs: 400, holdMs: 100, conditions: [condition('yaw', 'within', { baseline: 'facts.yaw' }, { tolerance: 2 })] },
  ],
});
const trace = () => ({ frames: [0, 0, 12, 12, 12, 0, 0, 0, 0].map((yaw, index) => ({
  timeMs: index * 50, sequence: String(100000000000000000000n + BigInt(index)), sessionId: 'boot-1', simulated: true,
  facts: { yaw, owner: 'task', bodyDriftMm: 0 },
})) });

test('ordered continuous holds produce reproducible source-frame witnesses without mutating input', () => {
  const input = trace();
  const specification = contract();
  const before = structuredClone({ input, specification });
  const result = verifyTrajectory(input, specification);
  assert.equal(result.status, 'achieved');
  assert.equal(result.scope, 'recorded_feedback');
  assert.deepEqual(result.stages.map(stage => [stage.id, stage.firstFrame, stage.lastFrame, stage.samples, stage.heldMs]),
    [['left', 2, 4, 3, 100], ['center', 5, 7, 3, 100]]);
  assert.deepEqual(verifyTrajectory(input, specification), result);
  assert.deepEqual({ input, specification }, before);
  const altered = structuredClone(input);
  altered.frames[4].facts.yaw = 13;
  assert.notEqual(verifyTrajectory(altered, specification).traceDigest, result.traceDigest);
});

test('an already centered final frame cannot prove a turn happened', () => {
  const input = trace();
  input.frames.forEach(frame => { frame.facts.yaw = 0; });
  const result = verifyTrajectory(input, contract());
  assert.equal(result.status, 'not_achieved');
  assert.equal(result.reason, 'stage_deadline_exceeded');
  assert.equal(result.counterexample.stageId, 'left');
  assert.equal(result.counterexample.frame, 8);
  assert.deepEqual(result.stages, []);
});

test('interrupted holds cannot accumulate disconnected matching samples', () => {
  const input = trace();
  input.frames[3].facts.yaw = 0;
  const result = verifyTrajectory(input, contract());
  assert.equal(result.status, 'not_achieved');
  assert.equal(result.counterexample.stageId, 'left');
  assert.equal(result.stages.length, 0);
});

test('a truncated trace remains unknown until the actual source deadline is covered', () => {
  const input = trace();
  input.frames = input.frames.slice(0, 7);
  const result = verifyTrajectory(input, contract());
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'trace_ended_before_deadline');
  assert.equal(result.counterexample.stageId, 'center');
  assert.equal(result.stages.length, 1);
});

test('late arrival fails even if its final sample satisfies the target', () => {
  const input = trace();
  input.frames.splice(5);
  for (let index = 5; index <= 13; index++) input.frames.push({
    timeMs: index * 50, sequence: String(100000000000000000000n + BigInt(index)), sessionId: 'boot-1', simulated: true,
    facts: { yaw: index < 13 ? 12 : 0, owner: 'task', bodyDriftMm: 0 },
  });
  const result = verifyTrajectory(input, contract());
  assert.equal(result.status, 'not_achieved');
  assert.equal(result.counterexample.stageId, 'center');
  assert.equal(result.counterexample.frame, 13);
});

test('invariants apply through the complete supplied trace, including after goal arrival', () => {
  const input = trace();
  input.frames[8].facts.owner = 'manual';
  const result = verifyTrajectory(input, contract());
  assert.equal(result.status, 'not_achieved');
  assert.equal(result.reason, 'invariant_violated');
  assert.equal(result.counterexample.frame, 8);
  assert.equal(result.counterexample.conditions[0].actual, 'manual');
});

test('dropped, repeated, reordered and previous-session evidence never verifies a hold', () => {
  const cases = [
    ['feedback_gap', input => { input.frames[3].timeMs += 100; input.frames.splice(4); }],
    ['source_sequence_not_increasing', input => { input.frames[3].sequence = input.frames[2].sequence; }],
    ['source_time_not_increasing', input => { input.frames[3].timeMs = input.frames[2].timeMs; }],
    ['source_session_changed', input => { input.frames[3].sessionId = 'boot-2'; }],
    ['mixed_simulation_sources', input => { input.frames[3].simulated = false; }],
  ];
  for (const [reason, change] of cases) {
    const input = trace(); change(input);
    const result = verifyTrajectory(input, contract());
    assert.equal(result.status, 'unknown', reason);
    assert.equal(result.reason, reason);
    assert.equal(result.counterexample.frame, 3);
  }
});

test('missing required facts and missing numeric baselines are unknown, not proof of failure or success', () => {
  for (const path of ['yaw', 'owner']) {
    const input = trace(); delete input.frames[3].facts[path];
    const result = verifyTrajectory(input, contract());
    assert.equal(result.status, 'unknown');
    assert.equal(result.counterexample.frame, 3);
  }
  const input = trace(); delete input.frames[0].facts.yaw;
  assert.equal(verifyTrajectory(input, contract()).status, 'unknown');
});

test('one source sample cannot satisfy two sequential stages', () => {
  const specification = contract();
  specification.stages = ['one', 'two'].map(id => ({ id, withinMs: 100, minSamples: 1, conditions: [condition('yaw', 'eq', 0)] }));
  const input = trace(); input.frames = input.frames.slice(0, 1);
  const result = verifyTrajectory(input, specification);
  assert.equal(result.status, 'unknown');
  assert.equal(result.stages.length, 1);
});

test('contracts reject executable paths, malformed baselines, unknown fields and unbounded budgets', () => {
  for (const change of [
    value => { value.stages[0].conditions[0].path = 'facts.__proto__.call()'; },
    value => { value.stages[0].conditions[0].op = 'eval'; },
    value => { value.stages[0].conditions[0].value = { baseline: 'process.env' }; },
    value => { value.stages[0].conditions[0].value = { baseline: 'facts.yaw', execute: 'anything' }; },
    value => { value.stages[0].holdMs = 500; },
    value => { value.stages[0].withinMs = Infinity; },
    value => { value.stages[1].id = 'left'; },
    value => { value.maxGapMs = 0; },
    value => { value.extra = true; },
  ]) {
    const value = contract(); change(value);
    assert.throws(() => normalizeTrajectoryContract(value));
  }
});

test('malformed traces return unknown and strict own-property lookup rejects inherited facts', () => {
  for (const input of [null, {}, { frames: [] }, { frames: [null] }]) assert.equal(verifyTrajectory(input, contract()).status, 'unknown');
  const input = trace();
  input.frames[3].facts = Object.assign(Object.create({ yaw: 12 }), { owner: 'task', bodyDriftMm: 0 });
  assert.equal(verifyTrajectory(input, contract()).reason, 'stage_evidence_missing');
});

test('the packaged CLI distinguishes verified, failed and insufficient recorded evidence by exit status', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'solver-trajectory-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tracePath = join(directory, 'trace.json');
  const contractPath = join(directory, 'contract.json');
  await writeFile(contractPath, JSON.stringify(contract()));
  for (const [expected, input] of [[0, trace()], [1, { frames: trace().frames.map(frame => ({ ...frame, facts: { ...frame.facts, yaw: 0 } })) }],
    [2, { frames: trace().frames.slice(0, 2) }]]) {
    await writeFile(tracePath, JSON.stringify(input));
    const processResult = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/verify-trace.mjs', import.meta.url)), tracePath, contractPath],
      { encoding: 'utf8', timeout: 10000, windowsHide: true });
    assert.equal(processResult.status, expected, processResult.stderr);
    assert.equal(JSON.parse(processResult.stdout).scope, 'recorded_feedback');
  }
});
