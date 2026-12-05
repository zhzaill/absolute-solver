import test from 'node:test';
import assert from 'node:assert/strict';
import { DeviceHub, DeviceRequestBroker, deviceRequestAction, normalizeDeviceDescriptor } from '../src/index.js';
import { connect, lastFrame, receive } from './support/socket.mjs';

const descriptor = () => ({
  deviceId: 'test-device', deviceType: 'new-device-type', adapterVersion: '1.0.0', simulated: true,
  capabilities: [{ id: 'task', supported: true, available: true, reason: null, modes: ['shadow'] }],
  freshness: { state: 'fresh', ageMs: 0 }, evidence: { source: 'simulated-backend', simulated: true, adapterSessionId: 'session-1' },
});
const request = { deviceId: 'test-device', capability: 'task', requestId: 'r1', mode: 'shadow', args: { skill: 'sample' } };
const accepted = (req) => ({ ...req, taskId: 'original-task', state: 'accepted', terminal: false,
  confirmed: true, ok: true, physical: false, simulated: true, evidence: { task_id: 'original-task' } });
const settled = (req) => ({ ...accepted(req), state: 'settled', terminal: true });
function setup(t, patch = {}, options = {}) {
  const adapter = { describe: descriptor, invoke: accepted, status: settled, cancel: (req) => ({ ...settled(req), state: 'cancelled' }), ...patch };
  let current = adapter;
  const broker = new DeviceRequestBroker({ resolveAdapter: () => current, timeoutMs: 100, ...options });
  t.after(() => broker.close());
  return { broker, adapter, replace: (value) => { current = value; } };
}

test('host descriptor keeps support, backend availability, freshness and evidence separate', () => {
  const input = descriptor();
  input.capabilities[0].available = false;
  input.capabilities[0].reason = 'backend_offline';
  const result = normalizeDeviceDescriptor(input);
  assert.equal(result.capabilities[0].supported, true);
  assert.equal(result.capabilities[0].available, false);
  assert.equal(result.capabilities[0].reason, 'backend_offline');
  assert.deepEqual(result.evidence, { source: 'simulated-backend', simulated: true, adapterSessionId: 'session-1' });
  assert.throws(() => normalizeDeviceDescriptor({ ...input, simulated: undefined }), /simulation_marker/);
  assert.throws(() => normalizeDeviceDescriptor({ ...input, capabilities: [{ id: 'undeclared' }] }), /support_and_availability/);
});

test('new host device can be queried and its terminal result correlates to the original backend task', async (t) => {
  const facts = [];
  const { broker } = setup(t, {}, { fact: (type, result) => facts.push({ type, result }) });
  assert.equal((await broker.describe('test-device')).deviceType, 'new-device-type');
  const first = await broker.invoke(request);
  assert.equal(first.state, 'accepted');
  assert.equal(first.terminal, false);
  const result = await broker.status(request);
  assert.equal(result.state, 'settled');
  assert.equal(result.terminal, true);
  assert.equal(result.requestId, 'r1');
  assert.equal(result.taskId, 'original-task');
  assert.equal(result.correlationId, first.correlationId);
  assert.equal(result.evidence.task_id, result.taskId);
  assert.equal(result.physical, false);
  assert.deepEqual(result.goalOutcome, { version: 1, status: 'unknown', reason: 'goal_not_evaluated', evidence: [] });
  assert.equal(facts.at(-1).result.simulated, true);
});

test('a confirmed terminal execution is not treated as user-goal success', async (t) => {
  const { broker } = setup(t, {
    status: (req) => ({ ...settled(req), goalOutcome: { status: 'achieved', evidence: ['adapter-claim'] } }),
  });
  await broker.invoke(request);
  const result = await broker.status(request);
  assert.equal(result.ok, true);
  assert.equal(result.state, 'settled');
  assert.equal(result.terminal, true);
  assert.equal(result.confirmed, true);
  assert.deepEqual(result.goalOutcome, { version: 1, status: 'unknown', reason: 'goal_not_evaluated', evidence: [] });
});

test('versioned read observations evaluate an explicit goal without rewriting execution status', async (t) => {
  let reads = 0;
  const action = { ...request, requestId: 'goal-action' };
  const { broker } = setup(t, {
    describe: () => ({ ...descriptor(), capabilities: [{ id: 'task', supported: true, available: true, modes: ['read', 'shadow'] }] }),
    invoke: (req) => {
      if (req.mode !== 'read') return accepted(req);
      reads++;
      return { ...settled(req), evidence: { source: 'fixture', original: { feedback: { seq: reads, age_ms: 2 }, pose: { yaw_deg: 0 } } } };
    },
  });
  const started = await broker.invoke(action);
  const observed = await broker.observe({ deviceId: request.deviceId, capability: 'task', requestId: 'goal-observation' });
  const observation = observed.observation;
  assert.equal(observation.version, 1);
  assert.equal(observation.state, 'confirmed');
  assert.equal(observation.adapterSessionId, 'session-1');
  assert.equal(observation.sourceSequence, 1);
  assert.equal(observation.simulated, true);
  assert.equal((await broker.observe({ deviceId: request.deviceId, capability: 'task', requestId: 'goal-observation' })).observation.observationId, observation.observationId);
  assert.equal(reads, 1, 'replaying a read request must not refresh or reacquire the observation');

  const evaluated = await broker.evaluateGoal({ deviceId: request.deviceId, requestId: action.requestId,
    observationId: observation.observationId,
    goal: { goalId: 'centered', conditions: [{ path: 'facts.pose.yaw_deg', op: 'eq', value: 0 }] } });
  assert.equal(evaluated.goalOutcome.status, 'achieved');
  assert.equal(evaluated.goalOutcome.evidence[0].observationId, observation.observationId);
  assert.equal(evaluated.state, started.state, 'goal evaluation cannot rewrite execution state');
  assert.equal(evaluated.ok, started.ok);
  assert.equal((await broker.status(action)).goalOutcome.status, 'achieved');

  const missed = await broker.evaluateGoal({ deviceId: request.deviceId, requestId: action.requestId,
    observationId: observation.observationId,
    goal: { conditions: [{ path: 'facts.pose.yaw_deg', op: 'gt', value: 10 }] } });
  assert.equal(missed.goalOutcome.status, 'not_achieved');
  assert.equal(missed.goalOutcome.evidence[0].matched, false);
});

test('goal evaluation refuses stale, cross-task and previous-session observations', async (t) => {
  let sessionId = 'session-before-restart';
  const { broker } = setup(t, {
    describe: () => ({ ...descriptor(), freshness: { state: 'fresh', ageMs: 500 },
      evidence: { ...descriptor().evidence, adapterSessionId: sessionId },
      capabilities: [{ id: 'task', supported: true, available: true, modes: ['read', 'shadow'] }] }),
    invoke: req => req.mode === 'read'
      ? { ...settled(req), evidence: { source: 'fixture', original: { value: 1 } } }
      : accepted(req),
  });
  await broker.invoke({ ...request, requestId: 'target-task' });
  const observation = (await broker.observe({ deviceId: request.deviceId, capability: 'task', requestId: 'fresh-read' })).observation;
  const goal = { conditions: [{ path: 'facts.value', op: 'eq', value: 1 }] };
  const stale = await broker.evaluateGoal({ deviceId: request.deviceId, requestId: 'target-task', observationId: observation.observationId, goal, maxAgeMs: 100 });
  assert.equal(stale.goalOutcome.status, 'unknown');
  assert.equal(stale.goalOutcome.reason, 'observation_stale');
  sessionId = 'session-after-restart';
  const oldSession = await broker.evaluateGoal({ deviceId: request.deviceId, requestId: 'target-task', observationId: observation.observationId, goal, maxAgeMs: 2000 });
  assert.equal(oldSession.goalOutcome.status, 'unknown');
  assert.equal(oldSession.goalOutcome.reason, 'device_session_changed_or_unavailable');
  const newObservation = (await broker.observe({ deviceId: request.deviceId, capability: 'task', requestId: 'read-after-restart' })).observation;
  const mixedSession = await broker.evaluateGoal({ deviceId: request.deviceId, requestId: 'target-task', observationId: newObservation.observationId, goal, maxAgeMs: 2000 });
  assert.equal(mixedSession.goalOutcome.status, 'unknown');
  assert.equal(mixedSession.goalOutcome.reason, 'device_session_changed_or_unavailable');
  await assert.rejects(broker.evaluateGoal({ deviceId: request.deviceId, requestId: 'target-task', observationId: observation.observationId,
    goal: { conditions: [{ path: 'facts.value', op: 'call', value: 1 }] } }), /invalid_goal_operator/);
});

test('observation collection is read-only and goal paths cannot escape structured facts', async (t) => {
  let calls = 0;
  const { broker } = setup(t, { invoke: req => { calls++; return settled(req); } });
  await assert.rejects(broker.observe({ ...request, mode: 'physical' }), /observation_must_be_read_only/);
  assert.equal(calls, 0);
  await assert.rejects(broker.evaluateGoal({ deviceId: request.deviceId, requestId: 'none', observationId: 'none',
    goal: { conditions: [{ path: 'constructor.prototype', op: 'exists' }] } }), /invalid_goal_path/);
});

test('a shadow task on real telemetry keeps action simulation separate from backend evidence', async (t) => {
  const { broker } = setup(t, {
    describe: () => ({ ...descriptor(), simulated: false,
      freshness: { state: 'fresh', ageMs: 25 }, evidence: { source: 'real-telemetry', simulated: false } }),
    invoke: (req) => ({ ...accepted(req), simulated: true,
      evidence: { source: 'shadow-task', simulated: true, backend: { source: 'real-telemetry', simulated: false } } }),
    status: (req) => ({ ...settled(req), simulated: true,
      evidence: { source: 'shadow-task', simulated: true, backend: { source: 'real-telemetry', simulated: false } } }),
  });
  const realBackend = await broker.describe(request.deviceId);
  assert.equal(realBackend.simulated, false);
  assert.equal(realBackend.evidence.source, 'real-telemetry');
  const started = await broker.invoke(request);
  assert.equal(started.state, 'accepted');
  assert.equal(started.simulated, true);
  assert.equal(started.physical, false);
  const result = await broker.status(request);
  assert.equal(result.terminal, true);
  assert.equal(result.simulated, true);
  assert.equal(result.evidence.backend.simulated, false);
  assert.equal((await broker.describe(request.deviceId)).simulated, false);
});

test('simultaneous and later duplicate requests execute once; changed requests conflict', async (t) => {
  let calls = 0;
  const { broker } = setup(t, { invoke: async (req) => { calls++; await new Promise((r) => setImmediate(r)); return accepted(req); } });
  const [a, b] = await Promise.all([broker.invoke(request), broker.invoke(request)]);
  assert.deepEqual(a, b);
  assert.equal(calls, 1);
  assert.deepEqual(await broker.invoke(request), a);
  assert.equal((await broker.invoke({ ...request, args: { skill: 'different' } })).reason, 'request_id_conflict');
  assert.equal(calls, 1);
});

test('unsupported, unavailable and undeclared modes never invoke the backend', async (t) => {
  let calls = 0;
  const { broker, adapter } = setup(t, { invoke: () => { calls++; } });
  assert.equal((await broker.invoke({ ...request, capability: 'unlisted' })).reason, 'capability_not_supported');
  assert.equal((await broker.invoke({ ...request, requestId: 'physical', mode: 'physical' })).reason, 'execution_mode_not_supported');
  adapter.describe = () => { const d = descriptor(); d.capabilities[0].available = false; d.capabilities[0].reason = 'original_backend_reason'; return d; };
  assert.equal((await broker.invoke({ ...request, requestId: 'offline' })).reason, 'original_backend_reason');
  assert.equal(calls, 0);
});

test('cancel retains the original correlation and terminal evidence and is not reissued', async (t) => {
  let cancels = 0;
  const { broker } = setup(t, { cancel: (req) => { cancels++; return { ...settled(req), state: 'cancelled' }; } });
  const started = await broker.invoke(request);
  const cancelled = await broker.cancel(request);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.correlationId, started.correlationId);
  assert.equal(cancelled.taskId, started.taskId);
  assert.deepEqual(await broker.cancel(request), cancelled);
  assert.equal(cancels, 1);
});

test('timeouts and missing receipts remain unknown, and retry does not reexecute', async (t) => {
  let calls = 0;
  const { broker } = setup(t, { invoke: () => { calls++; return new Promise(() => {}); } }, { timeoutMs: 5 });
  const result = await broker.invoke(request);
  assert.equal(result.state, 'unknown');
  assert.equal(result.reason, 'adapter_timeout');
  assert.equal(result.terminal, false);
  assert.equal(result.confirmed, false);
  assert.deepEqual(await broker.invoke(request), result);
  assert.equal(calls, 1);
  const missing = setup(t, { invoke: () => undefined });
  assert.equal((await missing.broker.invoke(request)).reason, 'missing_receipt');
});

test('wrong device, request, task and simulation evidence cannot settle a request', async (t) => {
  for (const [field, value, reason] of [
    ['deviceId', 'wrong', 'deviceId_mismatch'], ['requestId', 'wrong', 'requestId_mismatch'],
    ['correlationId', 'wrong', 'correlationId_mismatch'], ['taskId', 'wrong', 'task_id_mismatch'],
    ['simulated', false, 'simulation_marker_mismatch'], ['physical', true, 'physical_mode_escalation'],
  ]) {
    const { broker } = setup(t, { status: (req) => ({ ...settled(req), [field]: value }) });
    await broker.invoke(request);
    const result = await broker.status(request);
    assert.equal(result.state, 'unknown');
    assert.equal(result.reason, reason);
    assert.equal(result.terminal, false);
  }
});

test('unbound receipts and missing physical markers cannot settle a request', async (t) => {
  for (const field of ['deviceId', 'requestId', 'correlationId', 'physical']) {
    const { broker } = setup(t, { status: (req) => { const receipt = settled(req); delete receipt[field]; return receipt; } });
    await broker.invoke(request);
    const result = await broker.status(request);
    assert.equal(result.state, 'unknown');
    assert.equal(result.terminal, false);
  }
});

test('close during description prevents execution after the descriptor resolves', async (t) => {
  const gate = Promise.withResolvers();
  let calls = 0;
  const { broker } = setup(t, { describe: () => gate.promise, invoke: () => { calls++; return accepted(request); } });
  const pending = broker.invoke(request);
  broker.close();
  gate.resolve(descriptor());
  assert.equal((await pending).reason, 'shutdown');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 0);
});

test('replacement adapter cannot supply results for a request made through an older adapter', async (t) => {
  const { broker, replace } = setup(t);
  await broker.invoke(request);
  replace({ describe: descriptor, status: settled });
  assert.equal((await broker.status(request)).reason, 'adapter_replaced');
});

test('physical request must consume an exact hub approval and rejects replay on another request', async (t) => {
  const hub = new DeviceHub(); t.after(() => hub.close());
  const connection = await connect(hub); hub.setOrigin(connection.session);
  const physicalRequest = { ...request, mode: 'physical' };
  const action = deviceRequestAction(physicalRequest);
  const pending = hub.requestConfirm({ action });
  await receive(connection, { type: 'confirm', id: 'confirm', requestId: lastFrame(connection.socket, 'confirm').requestId, choice: 1 });
  const approval = await pending;
  let calls = 0;
  const { broker } = setup(t, {
    describe: () => { const d = descriptor(); d.capabilities[0].modes = ['physical']; return d; },
    invoke: (req) => { calls++; return { ...settled(req), physical: true, evidence: { source: 'simulated-physical-backend', simulated: true } }; },
  }, { consumeApproval: (grant) => hub.consumeApproval(grant) });
  const result = await broker.invoke({ ...physicalRequest, approval });
  assert.equal(result.approved, true);
  assert.equal(result.physical, true);
  assert.equal(result.simulated, true);
  assert.equal(calls, 1);
  assert.equal(hub.consumeApproval(approval).error, 'nonce_replayed');
  const replay = await broker.invoke({ ...physicalRequest, requestId: 'r2', approval });
  assert.equal(replay.state, 'rejected');
  assert.equal(calls, 1);
});

test('closing releases in-flight waits as unknown and never invents a confirmed stop', async (t) => {
  const entered = Promise.withResolvers();
  const { broker } = setup(t, { invoke: () => { entered.resolve(); return new Promise(() => {}); } });
  const pending = broker.invoke(request);
  await entered.promise;
  broker.close();
  const result = await pending;
  assert.equal(result.reason, 'shutdown');
  assert.equal(result.state, 'unknown');
  assert.equal(result.confirmed, false);
});
