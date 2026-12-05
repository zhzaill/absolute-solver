/** Host-only adapter contract. These fields are deliberately not wire-v1 frames. */
import { randomUUID } from 'node:crypto';
import { canonicalJson, normalizeAction } from './action.js';

const ID = /^[A-Za-z0-9._:@/-]{1,128}$/;
const MODES = new Set(['read', 'shadow', 'physical']);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = (value) => JSON.parse(canonicalJson(value));
const unknownGoalOutcome = () => ({ version: 1, status: 'unknown', reason: 'goal_not_evaluated', evidence: [] });
const OBSERVATION_MAX_AGE_MS = 2000;
const OBSERVATION_CACHE_LIMIT = 256;
const GOAL_OPERATORS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'exists']);
function identifier(value, name) {
  if (typeof value !== 'string' || !ID.test(value)) throw new Error(`invalid_${name}`);
  return value;
}

export function normalizeDeviceDescriptor(input) {
  if (!object(input)) throw new Error('invalid_device_descriptor');
  identifier(input.deviceId, 'device_id');
  identifier(input.deviceType, 'device_type');
  if (typeof input.adapterVersion !== 'string' || !input.adapterVersion) throw new Error('adapter_version_required');
  if (typeof input.simulated !== 'boolean') throw new Error('simulation_marker_required');
  if (!Array.isArray(input.capabilities)) throw new Error('capabilities_required');
  const ids = new Set();
  const capabilities = input.capabilities.map((capability) => {
    if (!object(capability)) throw new Error('invalid_capability');
    identifier(capability.id, 'capability_id');
    if (ids.has(capability.id)) throw new Error('duplicate_capability');
    ids.add(capability.id);
    if (typeof capability.supported !== 'boolean' || typeof capability.available !== 'boolean') {
      throw new Error('capability_support_and_availability_required');
    }
    if (!Array.isArray(capability.modes) || capability.modes.some((mode) => !MODES.has(mode))) {
      throw new Error('invalid_capability_modes');
    }
    return { ...clone(capability), modes: [...new Set(capability.modes)], reason: capability.reason ?? null };
  });
  if (!object(input.freshness) || !object(input.evidence)) throw new Error('freshness_and_evidence_required');
  return { ...clone(input), capabilities };
}

function normalizeRequest(input) {
  if (!object(input)) throw new Error('invalid_device_request');
  const deviceId = identifier(input.deviceId, 'device_id');
  const capability = identifier(input.capability, 'capability_id');
  const requestId = identifier(input.requestId, 'request_id');
  if (!MODES.has(input.mode)) throw new Error('invalid_execution_mode');
  const args = input.args ?? {};
  if (!object(args)) throw new Error('invalid_device_args');
  return { deviceId, capability, requestId, mode: input.mode, args: clone(args) };
}

function normalizeGoal(input) {
  if (!object(input) || !Array.isArray(input.conditions) || input.conditions.length < 1 || input.conditions.length > 32) {
    throw new Error('invalid_goal_conditions');
  }
  const goalId = input.goalId === undefined ? null : identifier(input.goalId, 'goal_id');
  const conditions = input.conditions.map((condition) => {
    if (!object(condition) || Object.keys(condition).some(key => !['path', 'op', 'value'].includes(key))) throw new Error('invalid_goal_condition');
    if (typeof condition.path !== 'string' || !/^facts(?:\.[A-Za-z0-9_-]+){1,12}$/.test(condition.path)) throw new Error('invalid_goal_path');
    if (!GOAL_OPERATORS.has(condition.op)) throw new Error('invalid_goal_operator');
    if (condition.op === 'exists') {
      if (condition.value !== undefined) throw new Error('exists_goal_must_not_have_value');
      return { path: condition.path, op: condition.op };
    }
    if (condition.value === undefined || object(condition.value) || Array.isArray(condition.value) ||
        (typeof condition.value === 'number' && !Number.isFinite(condition.value))) throw new Error('invalid_goal_value');
    if (['gt', 'gte', 'lt', 'lte'].includes(condition.op) && typeof condition.value !== 'number') throw new Error('numeric_goal_value_required');
    return { path: condition.path, op: condition.op, value: condition.value };
  });
  return { goalId, conditions };
}

function atPath(value, path) {
  let current = value;
  for (const part of path.split('.')) {
    if (!object(current) || !Object.hasOwn(current, part)) return { exists: false, value: null };
    current = current[part];
  }
  return { exists: true, value: current };
}

function conditionMatches(actual, condition) {
  if (condition.op === 'exists') return actual.exists;
  if (!actual.exists) return false;
  switch (condition.op) {
    case 'eq': return Object.is(actual.value, condition.value);
    case 'neq': return !Object.is(actual.value, condition.value);
    case 'gt': return typeof actual.value === 'number' && actual.value > condition.value;
    case 'gte': return typeof actual.value === 'number' && actual.value >= condition.value;
    case 'lt': return typeof actual.value === 'number' && actual.value < condition.value;
    case 'lte': return typeof actual.value === 'number' && actual.value <= condition.value;
    default: return false;
  }
}

function observationAgeMs(observation, now = Date.now()) {
  const sampleAgeMs = observation.freshness.ageMs;
  if (!Number.isFinite(sampleAgeMs) || sampleAgeMs < 0) return null;
  return Math.max(0, now - observation.observedAtMs) + sampleAgeMs;
}

/** Ask the hub to approve precisely this action; use the original returned grant. */
export function deviceRequestAction(input) {
  const request = normalizeRequest(input);
  return normalizeAction({
    tool: 'device.invoke', target: request.deviceId,
    risk: request.mode === 'physical' ? 'motion' : 'read',
    args: { capability: request.capability, requestId: request.requestId, mode: request.mode, args: request.args },
    summary: `Invoke ${request.capability} (${request.mode})`,
  }).action;
}

/** World owns registration and lifecycle; this broker owns request correlation. */
export class DeviceRequestBroker {
  constructor({ resolveAdapter, consumeApproval, fact = () => {}, timeoutMs = 20000 } = {}) {
    if (typeof resolveAdapter !== 'function') throw new Error('resolve_adapter_required');
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('invalid_adapter_timeout');
    this.resolveAdapter = resolveAdapter;
    this.consumeApproval = consumeApproval;
    this.factSink = fact;
    this.timeoutMs = timeoutMs;
    this.requests = new Map();
    this.observations = new Map();
    this.closed = false;
    this.waiters = new Set();
  }

  async describe(deviceId) {
    identifier(deviceId, 'device_id');
    if (this.closed) throw new Error('shutdown');
    const adapter = this.resolveAdapter(deviceId);
    if (!adapter || typeof adapter.describe !== 'function') throw new Error('device_not_registered');
    const descriptor = normalizeDeviceDescriptor(await this.#bounded(() => adapter.describe()));
    if (descriptor.deviceId !== deviceId) throw new Error('device_identity_mismatch');
    return descriptor;
  }

  async invoke(input) {
    const request = normalizeRequest(input);
    const key = `${request.deviceId}\0${request.requestId}`;
    const fingerprint = canonicalJson(request);
    const previous = this.requests.get(key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) return this.#rejected(request, 'request_id_conflict');
      if (previous.pending) await previous.pending;
      return clone(previous.result);
    }
    if (this.closed) return this.#rejected(request, 'shutdown');
    const entry = {
      request: { ...request, correlationId: randomUUID() }, fingerprint,
      adapter: this.resolveAdapter(request.deviceId), adapterSessionId: null, taskId: null, pending: null,
      result: null,
    };
    entry.result = { ...entry.request, ok: false, state: 'pending', terminal: false, confirmed: false,
      physical: false, approved: false, simulated: null, evidence: {}, reason: 'awaiting_adapter',
      goalOutcome: unknownGoalOutcome() };
    entry.receiptAtMs = null;
    entry.observation = null;
    this.requests.set(key, entry);
    entry.pending = this.#invoke(entry, input.approval).finally(() => { entry.pending = null; });
    await entry.pending;
    return clone(entry.result);
  }

  async #invoke(entry, approval) {
    try {
      if (!entry.adapter || typeof entry.adapter.invoke !== 'function') throw new Error('device_not_registered');
      const descriptor = await this.describe(entry.request.deviceId);
      if (this.resolveAdapter(entry.request.deviceId) !== entry.adapter) throw new Error('adapter_replaced');
      entry.adapterSessionId = descriptor.evidence?.adapterSessionId ?? null;
      // A shadow action is simulated even when its telemetry/backend is real.
      // Keep describe()'s device evidence intact; do not relabel the backend.
      entry.result.simulated = entry.request.mode === 'shadow' || descriptor.simulated;
      const capability = descriptor.capabilities.find((item) => item.id === entry.request.capability);
      if (!capability?.supported) return this.#deny(entry, 'capability_not_supported');
      if (!capability.available) return this.#deny(entry, capability.reason || 'backend_unavailable');
      if (!capability.modes.includes(entry.request.mode)) return this.#deny(entry, 'execution_mode_not_supported');
      if (entry.request.mode === 'physical') {
        if (typeof this.consumeApproval !== 'function') return this.#deny(entry, 'approval_required');
        const consumed = await this.#bounded(() => this.consumeApproval({ ...approval, action: deviceRequestAction(entry.request) }));
        if (consumed?.ok !== true) return this.#deny(entry, consumed?.error || 'not_approved');
        entry.result.approved = true;
      }
      if (this.closed) throw new Error('shutdown');
      if (this.resolveAdapter(entry.request.deviceId) !== entry.adapter) throw new Error('adapter_replaced');
      this.#apply(entry, await this.#bounded(() => entry.adapter.invoke(clone(entry.request))));
    } catch (error) {
      this.#unknown(entry, error instanceof Error ? error.message : String(error));
    }
  }

  async status(input) { return this.#followup('status', input); }
  async cancel(input) { return this.#followup('cancel', input); }

  /** Read through the ordinary broker, then retain an immutable, versioned observation. */
  async observe(input) {
    if (input?.mode !== undefined && input.mode !== 'read') throw new Error('observation_must_be_read_only');
    const request = normalizeRequest({ ...input, mode: 'read' });
    const result = await this.invoke(request);
    const entry = this.requests.get(`${request.deviceId}\0${request.requestId}`);
    if (!entry) throw new Error('observation_request_not_found');
    if (entry.observation) return { ...clone(result), observation: clone(entry.observation) };
    let descriptor;
    try { descriptor = await this.describe(request.deviceId); }
    catch { descriptor = null; }
    const raw = object(result.evidence?.original) ? result.evidence.original : result.evidence;
    const facts = object(raw) ? clone(raw) : { value: raw ?? null };
    const sourceAge = facts.feedback?.age_ms ?? facts.feedback?.ageMs ?? facts.age_ms ?? facts.ageMs;
    const freshness = {
      state: descriptor?.freshness?.state ?? 'unknown',
      ageMs: Number.isFinite(sourceAge) ? sourceAge : descriptor?.freshness?.ageMs ?? null,
    };
    const observedAtMs = entry.receiptAtMs;
    const valid = result.confirmed === true && result.terminal === true && Number.isFinite(observedAtMs) &&
      ['fresh', 'live', 'simulated'].includes(freshness.state) && Number.isFinite(freshness.ageMs);
    entry.observation = {
      version: 1, observationId: randomUUID(), deviceId: request.deviceId,
      requestId: request.requestId, correlationId: entry.request.correlationId,
      adapterSessionId: descriptor?.evidence?.adapterSessionId ?? null,
      observedAt: Number.isFinite(observedAtMs) ? new Date(observedAtMs).toISOString() : null,
      observedAtMs: Number.isFinite(observedAtMs) ? observedAtMs : null,
      sourceSequence: facts.source_seq ?? facts.sourceSequence ?? facts.frame_seq ?? facts.feedback?.seq ?? facts.seq ?? null,
      freshness, state: valid ? 'confirmed' : 'unknown', reason: valid ? null : result.reason ?? 'observation_unconfirmed',
      simulated: result.simulated === true, physical: result.physical === true,
      source: result.evidence?.source ?? descriptor?.evidence?.source ?? 'adapter', facts,
    };
    this.observations.set(entry.observation.observationId, { observation: entry.observation, adapter: entry.adapter });
    while (this.observations.size > OBSERVATION_CACHE_LIMIT) this.observations.delete(this.observations.keys().next().value);
    return { ...clone(result), observation: clone(entry.observation) };
  }

  /** Evaluate only explicit, bounded comparisons against a fresh observation from this device session. */
  async evaluateGoal({ deviceId, requestId, observationId, goal, maxAgeMs = OBSERVATION_MAX_AGE_MS } = {}) {
    identifier(deviceId, 'device_id'); identifier(requestId, 'request_id'); identifier(observationId, 'observation_id');
    if (!Number.isInteger(maxAgeMs) || maxAgeMs < 1 || maxAgeMs > 60_000) throw new Error('invalid_observation_max_age');
    const normalizedGoal = normalizeGoal(goal);
    const entry = this.requests.get(`${deviceId}\0${requestId}`);
    const stored = this.observations.get(observationId);
    if (!entry) return this.#rejected({ deviceId, requestId }, 'request_not_found');
    if (entry.pending) await entry.pending;
    const unknown = reason => {
      entry.result = { ...entry.result, goalOutcome: { version: 1, status: 'unknown', reason, goalId: normalizedGoal.goalId, observationId, evidence: [] } };
      this.#fact(entry);
      return clone(entry.result);
    };
    if (!stored || stored.observation.deviceId !== deviceId) return unknown('observation_not_found_for_device');
    if (stored.adapter !== entry.adapter || this.resolveAdapter(deviceId) !== entry.adapter) return unknown('adapter_replaced');
    if (stored.observation.requestId === requestId) return unknown('goal_requires_independent_observation');
    if (entry.adapter !== this.resolveAdapter(deviceId)) return unknown('adapter_replaced');
    let descriptor;
    try { descriptor = await this.describe(deviceId); } catch { return unknown('device_unavailable'); }
    if (stored.observation.adapterSessionId == null || entry.adapterSessionId == null ||
        descriptor.evidence?.adapterSessionId !== stored.observation.adapterSessionId ||
        entry.adapterSessionId !== stored.observation.adapterSessionId) return unknown('device_session_changed_or_unavailable');
    const observation = stored.observation;
    const ageMs = observationAgeMs(observation);
    if (observation.state !== 'confirmed' || ageMs === null || ageMs > maxAgeMs) return unknown(observation.state !== 'confirmed' ? observation.reason || 'observation_unconfirmed' : 'observation_stale');
    const evidence = normalizedGoal.conditions.map(condition => {
      const actual = atPath({ facts: observation.facts }, condition.path);
      return { observationId, path: condition.path, op: condition.op,
        ...(condition.value === undefined ? {} : { expected: condition.value }),
        actual: actual.exists ? actual.value : null, matched: conditionMatches(actual, condition) };
    });
    const achieved = evidence.every(item => item.matched);
    entry.result = { ...entry.result, goalOutcome: {
      version: 1, status: achieved ? 'achieved' : 'not_achieved', reason: achieved ? 'all_conditions_matched' : 'goal_conditions_not_met',
      goalId: normalizedGoal.goalId, observationId, evaluatedAt: new Date().toISOString(), evidence,
    } };
    this.#fact(entry);
    return clone(entry.result);
  }

  async #followup(method, { deviceId, requestId } = {}) {
    identifier(deviceId, 'device_id'); identifier(requestId, 'request_id');
    const entry = this.requests.get(`${deviceId}\0${requestId}`);
    if (!entry) return this.#rejected({ deviceId, requestId }, 'request_not_found');
    while (entry.pending) await entry.pending;
    if (entry.result.terminal) return clone(entry.result);
    if (this.closed) { this.#unknown(entry, 'shutdown'); return clone(entry.result); }
    if (this.resolveAdapter(deviceId) !== entry.adapter) {
      this.#unknown(entry, 'adapter_replaced'); return clone(entry.result);
    }
    if (!entry.taskId) return clone(entry.result);
    if (typeof entry.adapter[method] !== 'function') {
      this.#unknown(entry, `${method}_unavailable`); return clone(entry.result);
    }
    entry.pending = (async () => {
      try {
        this.#apply(entry, await this.#bounded(() => entry.adapter[method]({ ...clone(entry.request), taskId: entry.taskId })));
      } catch (error) { this.#unknown(entry, error instanceof Error ? error.message : String(error)); }
    })().finally(() => { entry.pending = null; });
    await entry.pending;
    return clone(entry.result);
  }

  #apply(entry, raw) {
    if (this.closed) return this.#unknown(entry, 'shutdown');
    if (!object(raw)) return this.#unknown(entry, 'missing_receipt');
    for (const field of ['deviceId', 'requestId', 'correlationId']) {
      if (raw[field] !== entry.request[field]) return this.#unknown(entry, `${field}_mismatch`);
    }
    if (this.resolveAdapter(entry.request.deviceId) !== entry.adapter) return this.#unknown(entry, 'adapter_replaced');
    if (typeof raw.physical !== 'boolean') return this.#unknown(entry, 'physical_marker_required');
    if (raw.physical === true && entry.request.mode !== 'physical') return this.#unknown(entry, 'physical_mode_escalation');
    if (raw.simulated !== entry.result.simulated) return this.#unknown(entry, 'simulation_marker_mismatch');
    if (raw.taskId !== undefined && raw.taskId !== null) {
      identifier(raw.taskId, 'task_id');
      if (entry.taskId && raw.taskId !== entry.taskId) return this.#unknown(entry, 'task_id_mismatch');
      entry.taskId = raw.taskId;
    }
    const confirmed = raw.confirmed === true;
    const terminal = raw.terminal === true && confirmed;
    entry.result = {
      ...clone(raw), ...entry.request, taskId: entry.taskId,
      state: typeof raw.state === 'string' && raw.state ? raw.state : 'unknown',
      ok: raw.ok === true && confirmed,
      terminal, confirmed, physical: raw.physical === true,
      approved: entry.result.approved, simulated: entry.result.simulated,
      evidence: object(raw.evidence) ? clone(raw.evidence) : {},
      // Adapter receipts describe execution. User-goal evaluation belongs to the
      // higher-level task loop and must never be inferred from `ok` or `settled`.
      goalOutcome: entry.result.goalOutcome ?? unknownGoalOutcome(),
      reason: raw.reason ?? (confirmed ? null : 'unconfirmed_receipt'),
    };
    entry.receiptAtMs = Date.now();
    this.#fact(entry);
  }

  #deny(entry, reason) {
    entry.result = { ...entry.result, state: 'rejected', terminal: true, confirmed: false,
      goalOutcome: unknownGoalOutcome(), reason };
    this.#fact(entry);
  }
  #unknown(entry, reason) {
    entry.result = { ...entry.result, ok: false, state: 'unknown', terminal: false, confirmed: false,
      goalOutcome: unknownGoalOutcome(), reason };
    this.#fact(entry);
  }
  #rejected(request, reason) {
    return { ...request, ok: false, state: 'rejected', terminal: true, confirmed: false, physical: false,
      goalOutcome: unknownGoalOutcome(), reason };
  }
  #fact(entry) {
    try { this.factSink('device.request', clone(entry.result)); } catch { /* Audit sinks do not alter execution. */ }
  }
  #bounded(operation) {
    if (this.closed) return Promise.reject(new Error('shutdown'));
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true; clearTimeout(timer); this.waiters.delete(stop);
        if (error) reject(error); else resolve(value);
      };
      const stop = () => finish(new Error('shutdown'));
      const timer = setTimeout(() => finish(new Error('adapter_timeout')), this.timeoutMs);
      this.waiters.add(stop);
      Promise.resolve().then(() => {
        if (this.closed) throw new Error('shutdown');
        return operation();
      }).then((value) => finish(null, value), (error) => finish(error));
    });
  }
  close() {
    this.closed = true;
    for (const stop of [...this.waiters]) stop();
  }
}
