import test from 'node:test';
import assert from 'node:assert/strict';
import { createMicroduckBoardAdapter } from '../src/adapters/microduck-board.js';

function fakeSession({ frames = [], run = () => ({ exit_code: 0, stdout: '', stderr: '' }) } = {}) {
  let index = 0;
  const calls = [];
  return {
    calls,
    current: null,
    available: () => true,
    lastError: null,
    async ensure() { return true; },
    async state() {
      const frame = frames[Math.min(index, frames.length - 1)] ?? null;
      index += 1;
      return frame ? { frame, seq: index, age_ms: 12 } : null;
    },
    async run(command) {
      calls.push(command);
      return { command, ...run(command) };
    },
    close() {},
  };
}

const rpc = (policy, limp = true, fallen = false) => ({
  method: 'robot.state',
  params: { policy, safety: { limp, fallen } },
});

test('the adapter describes the board it holds, not a simulated device', async () => {
  const adapter = createMicroduckBoardAdapter({ host: '192.168.67.200', createSession: () => fakeSession() });
  const before = adapter.describe();
  assert.equal(before.deviceType, 'microduck');
  assert.equal(before.simulated, false);
  assert.equal(before.unavailableReason, 'adapter_not_started');
  assert.ok(before.actions.some((action) => action.name === 'play_motion'));
  await adapter.start();
  const after = adapter.describe();
  assert.equal(after.unavailableReason, null);
  await adapter.stop();
});

test('state comes from the board frame and never invents a missing field', async () => {
  const session = fakeSession({ frames: [rpc('held', true), rpc('walk', false)] });
  const adapter = createMicroduckBoardAdapter({ host: 'board', createSession: () => session, pollMs: 100 });
  await adapter.start();
  await new Promise((resolve) => setTimeout(resolve, 400));
  const state = adapter.state();
  assert.equal(state.policy, 'walk');
  assert.equal(state.limp, false);
  assert.equal(state.fallen, false);
  await adapter.stop();
});

test('changes are announced as transitions, and only real changes', async () => {
  const seen = [];
  const session = fakeSession({ frames: [rpc('held', true), rpc('held', true), rpc('walk', false)] });
  const adapter = createMicroduckBoardAdapter({ host: 'board', createSession: () => session, pollMs: 250 });
  adapter.subscribe((event) => seen.push(event));
  await adapter.start();
  await new Promise((resolve) => setTimeout(resolve, 700));
  await adapter.stop();
  const transitions = seen.map((event) => `${event.transition}:${event.meta?.to ?? event.meta?.limp}`);
  assert.ok(transitions.includes('policy:walk'), JSON.stringify({ transitions, state: adapter.state(), seen }));
  assert.ok(transitions.includes('energized:false'), transitions.join(','));
  assert.equal(seen.filter((event) => event.transition === 'policy' && event.meta.to === 'held').length, 0,
    'the first frame seeds the baseline instead of announcing it');
});

test('dispatch speaks the board\'s own commands', async () => {
  const session = fakeSession();
  const adapter = createMicroduckBoardAdapter({ host: 'board', createSession: () => session });
  await adapter.start();
  const stop = await adapter.dispatch('stop', {});
  assert.equal(stop.accepted, true);
  assert.deepEqual(session.calls, ['robotctl robot enable --off']);
  const motion = await adapter.dispatch('play_motion', { name: 'look_left_and_center' });
  assert.equal(motion.accepted, true);
  assert.equal(session.calls[1], 'robotctl robot do look_left_and_center');
  await adapter.stop();
});

test('an unlisted or malformed skill is refused without touching the board', async () => {
  const session = fakeSession();
  const adapter = createMicroduckBoardAdapter({ host: 'board', createSession: () => session });
  await adapter.start();
  assert.equal((await adapter.dispatch('play_motion', { name: 'dance' })).reason, 'unsupported_action');
  assert.equal((await adapter.dispatch('play_motion', {})).reason, 'unsupported_action');
  assert.equal((await adapter.dispatch('reboot', {})).reason, 'unsupported_action');
  assert.deepEqual(session.calls, []);
  await adapter.stop();
});

test('a refused command is reported, never smoothed into acceptance', async () => {
  const session = fakeSession({ run: () => ({ exit_code: 2, stdout: '', stderr: 'robotd is read-only' }) });
  const adapter = createMicroduckBoardAdapter({ host: 'board', createSession: () => session });
  await adapter.start();
  const result = await adapter.dispatch('stop', {});
  assert.equal(result.accepted, false);
  assert.match(result.reason, /read-only/);
  await adapter.stop();
});
