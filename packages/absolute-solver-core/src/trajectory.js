/** Deterministic verification of recorded feedback. No transport or execution. */
import { createHash } from 'node:crypto';

/** Offline-only stable JSON for hashing recorded facts; never an approval digest. */
function canonicalJson(value) {
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('trace contains a non-finite number');
    return JSON.stringify(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const parts = [];
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
        throw new Error(`trace field ${key} is not serializable`);
      }
      parts.push(`${JSON.stringify(key)}:${canonicalJson(item)}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new Error(`unsupported trace type: ${typeof value}`);
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const scalar = value => value === null || ['string', 'boolean'].includes(typeof value) || Number.isFinite(value);
const pathPattern = /^facts(?:\.[A-Za-z0-9_-]+){1,12}$/;
const operators = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'within']);
const hash = value => createHash('sha256').update(canonicalJson(value)).digest('hex');
const epsilon = 1e-7;

function fields(value, allowed, name) {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) throw new Error(`invalid_${name}`);
}

function conditions(value) {
  if (!Array.isArray(value) || !value.length || value.length > 32) throw new Error('invalid_trace_conditions');
  return value.map(condition => {
    fields(condition, ['path', 'op', 'value', 'tolerance'], 'trace_condition');
    if (!pathPattern.test(condition.path) || !operators.has(condition.op)) throw new Error('invalid_trace_condition');
    if (object(condition.value)) {
      fields(condition.value, ['baseline', 'offset'], 'baseline_reference');
      if (!pathPattern.test(condition.value.baseline) ||
          (condition.value.offset !== undefined && !Number.isFinite(condition.value.offset))) throw new Error('invalid_baseline_reference');
    } else if (!scalar(condition.value)) throw new Error('invalid_trace_value');
    if (condition.op === 'within') {
      if (!Number.isFinite(condition.tolerance) || condition.tolerance < 0) throw new Error('invalid_trace_tolerance');
    } else if (condition.tolerance !== undefined) throw new Error('unexpected_trace_tolerance');
    if (!['eq', 'neq'].includes(condition.op) && !object(condition.value) && !Number.isFinite(condition.value)) {
      throw new Error('numeric_trace_value_required');
    }
    return JSON.parse(canonicalJson(condition));
  });
}

export function normalizeTrajectoryContract(input) {
  fields(input, ['version', 'id', 'maxGapMs', 'invariants', 'stages'], 'trajectory_contract');
  if (input.version !== 1 || typeof input.id !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(input.id) ||
      !Number.isFinite(input.maxGapMs) || input.maxGapMs <= 0 || input.maxGapMs > 60000 ||
      !Array.isArray(input.stages) || !input.stages.length || input.stages.length > 32) throw new Error('invalid_trajectory_contract');
  const ids = new Set();
  const stages = input.stages.map(stage => {
    fields(stage, ['id', 'withinMs', 'holdMs', 'minSamples', 'conditions'], 'trajectory_stage');
    const minSamples = stage.minSamples ?? 2;
    const holdMs = stage.holdMs ?? 0;
    if (typeof stage.id !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(stage.id) || ids.has(stage.id) ||
        !Number.isFinite(stage.withinMs) || stage.withinMs <= 0 || stage.withinMs > 3600000 ||
        !Number.isFinite(holdMs) || holdMs < 0 || holdMs > stage.withinMs ||
        !Number.isInteger(minSamples) || minSamples < 1 || minSamples > 10000) throw new Error('invalid_trajectory_stage');
    ids.add(stage.id);
    return { id: stage.id, withinMs: stage.withinMs, holdMs, minSamples, conditions: conditions(stage.conditions) };
  });
  const invariants = input.invariants === undefined || (Array.isArray(input.invariants) && !input.invariants.length)
    ? [] : conditions(input.invariants);
  return { version: 1, id: input.id, maxGapMs: input.maxGapMs, invariants, stages };
}

function at(frame, path) {
  let value = frame;
  for (const part of path.split('.')) {
    if (!object(value) || !Object.hasOwn(value, part)) return { found: false, value: null };
    value = value[part];
  }
  return { found: true, value };
}

function compare(frame, baseline, condition) {
  const actual = at(frame, condition.path);
  let expected = condition.value;
  if (object(expected)) {
    const initial = at(baseline, expected.baseline);
    if (!initial.found || !Number.isFinite(initial.value)) return { ...condition, matched: null, reason: 'baseline_fact_missing_or_invalid' };
    expected = initial.value + (expected.offset ?? 0);
    if (!Number.isFinite(expected)) return { ...condition, matched: null, reason: 'baseline_value_overflow' };
  }
  const detail = { path: condition.path, op: condition.op, expected, actual: actual.found ? actual.value : null };
  if (!actual.found || !scalar(actual.value)) return { ...detail, matched: null, reason: 'fact_missing_or_invalid' };
  if (!['eq', 'neq'].includes(condition.op) && !Number.isFinite(actual.value)) return { ...detail, matched: null, reason: 'numeric_fact_required' };
  let matched;
  switch (condition.op) {
    case 'eq': matched = Object.is(actual.value, expected); break;
    case 'neq': matched = !Object.is(actual.value, expected); break;
    case 'gt': matched = actual.value > expected; break;
    case 'gte': matched = actual.value >= expected; break;
    case 'lt': matched = actual.value < expected; break;
    case 'lte': matched = actual.value <= expected; break;
    case 'within': matched = Math.abs(actual.value - expected) <= condition.tolerance; detail.tolerance = condition.tolerance; break;
  }
  return { ...detail, matched };
}

function sequence(value) {
  if (Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^\d{1,30}$/.test(value)) return BigInt(value);
  return null;
}

/**
 * A trace is {frames:[{timeMs,sequence,sessionId,simulated,facts}]}. All times
 * use one source clock, not arrival times. This verdict covers the recording
 * only; a recording-scoped session ID does not attest a hardware boot identity.
 */
export function verifyTrajectory(trace, inputContract) {
  const contract = normalizeTrajectoryContract(inputContract);
  const result = {
    version: 1, scope: 'recorded_feedback', contractId: contract.id,
    contractDigest: hash(contract), traceDigest: null,
    status: 'unknown', reason: null, simulated: null, stages: [], counterexample: null,
  };
  const finish = (status, reason, index = null, detail = {}) => ({
    ...result, status, reason,
    counterexample: index === null ? null : { frame: index, timeMs: trace.frames[index]?.timeMs ?? null, ...detail },
  });
  if (!object(trace) || !Array.isArray(trace.frames) || !trace.frames.length || trace.frames.length > 100000) return finish('unknown', 'invalid_trace_frames');
  try { result.traceDigest = hash(trace); } catch { return finish('unknown', 'invalid_trace_value'); }
  const frames = trace.frames;
  const baseline = frames[0];
  for (let index = 0; index < frames.length; index++) {
    const frame = frames[index];
    if (!object(frame) || !Number.isFinite(frame.timeMs) || sequence(frame.sequence) === null ||
        typeof frame.sessionId !== 'string' || !frame.sessionId || frame.sessionId.length > 256 ||
        typeof frame.simulated !== 'boolean' || !object(frame.facts)) return finish('unknown', 'invalid_feedback_frame', index);
    if (frame.sessionId !== baseline.sessionId) return finish('unknown', 'source_session_changed', index);
    if (frame.simulated !== baseline.simulated) return finish('unknown', 'mixed_simulation_sources', index);
    if (index) {
      const previous = frames[index - 1];
      if (sequence(frame.sequence) <= sequence(previous.sequence)) return finish('unknown', 'source_sequence_not_increasing', index);
      if (frame.timeMs <= previous.timeMs) return finish('unknown', 'source_time_not_increasing', index);
      if (frame.timeMs - previous.timeMs > contract.maxGapMs + epsilon) {
        return finish('unknown', 'feedback_gap', index, { previousFrame: index - 1, gapMs: frame.timeMs - previous.timeMs });
      }
    }
  }
  result.simulated = baseline.simulated;
  let stageIndex = 0;
  let anchorMs = baseline.timeMs;
  let candidate = null;
  let resets = 0;
  let lastConditions = [];
  for (let index = 0; index < frames.length; index++) {
    const frame = frames[index];
    const invariants = contract.invariants.map(condition => compare(frame, baseline, condition));
    if (invariants.some(item => item.matched === null)) return finish('unknown', 'invariant_evidence_missing', index, { conditions: invariants });
    if (invariants.some(item => !item.matched)) return finish('not_achieved', 'invariant_violated', index, { conditions: invariants });
    if (stageIndex === contract.stages.length) continue;
    const stage = contract.stages[stageIndex];
    if (frame.timeMs - anchorMs > stage.withinMs + epsilon) {
      return finish('not_achieved', 'stage_deadline_exceeded', index, { stageId: stage.id, deadlineMs: anchorMs + stage.withinMs, conditions: lastConditions });
    }
    lastConditions = stage.conditions.map(condition => compare(frame, baseline, condition));
    if (lastConditions.some(item => item.matched === null)) return finish('unknown', 'stage_evidence_missing', index, { stageId: stage.id, conditions: lastConditions });
    if (lastConditions.some(item => !item.matched)) {
      if (candidate) resets++;
      candidate = null;
      continue;
    }
    candidate ??= { frame: index, timeMs: frame.timeMs, samples: 0 };
    candidate.samples++;
    if (candidate.samples >= stage.minSamples && frame.timeMs - candidate.timeMs + epsilon >= stage.holdMs) {
      result.stages.push({
        id: stage.id, firstFrame: candidate.frame, lastFrame: index,
        startedAtMs: candidate.timeMs, completedAtMs: frame.timeMs,
        heldMs: frame.timeMs - candidate.timeMs, samples: candidate.samples, resets, conditions: lastConditions,
      });
      stageIndex++;
      anchorMs = frame.timeMs;
      candidate = null;
      resets = 0;
      lastConditions = [];
    }
  }
  if (stageIndex === contract.stages.length) return finish('achieved', 'all_stages_verified');
  const stage = contract.stages[stageIndex];
  const deadlineMs = anchorMs + stage.withinMs;
  const expired = frames.at(-1).timeMs + epsilon >= deadlineMs;
  return finish(expired ? 'not_achieved' : 'unknown', expired ? 'stage_deadline_exceeded' : 'trace_ended_before_deadline', frames.length - 1,
    { stageId: stage.id, deadlineMs, conditions: lastConditions });
}
