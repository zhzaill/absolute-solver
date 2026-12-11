import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { BoardSession } from '../src/session.js';

// The transport owns no credentials: argvFor is the only thing it needs from a device package.
const argvFor = (remote) => ['-batch', '-ssh', 'radxa@board', remote];

/** A fake transport process whose remote python answers the line protocol. */
function fakeAgent({ reply = () => ({ ok: true }), silent = false, hello = true } = {}) {
  const written = [];
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  child.stdin = {
    write(line) {
      written.push(line);
      if (silent) return;
      const request = JSON.parse(line);
      const answer = reply(request);
      if (answer === undefined) return;
      queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ id: request.id, ...answer })}\n`));
    },
    end() {},
  };
  child.kill = () => {};
  if (hello) {
    queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ hello: true, schema: 'absolute-solver.board-agent/v1', socket: '/run/robotd.sock' })}\n`));
  }
  return { child, written };
}

function sessionWith(options, deps = {}) {
  let child;
  const spawn = () => { child = fakeAgent(options).child; return child; };
  const session = new BoardSession({
    argvFor, file: 'plink',
    deps: { spawn, startTimeoutMs: 100, ...deps },
  });
  return { session, child: () => child };
}

test('the session starts once, says hello, and answers a state read from the subscription', async () => {
  const { session } = sessionWith({ reply: (request) => (request.op === 'state'
    ? { ok: true, frame: { method: 'robot.state', params: { policy: 'walk' } }, seq: 7, age_ms: 4 }
    : { ok: true }) });
  assert.equal(await session.ensure(), true);
  assert.equal(session.available(), true);
  const state = await session.state();
  assert.equal(state.age_ms, 4);
  assert.equal(state.frame.params.policy, 'walk');
  assert.equal(session.describe().available, true);
});

test('a command runs over the same session and returns the board\'s own exit code', async () => {
  const { session } = sessionWith({ reply: (request) => (request.op === 'run'
    ? { ok: true, command: request.command, exit_code: 0, stdout: 'ok\n', stderr: '', timed_out: false, duration_ms: 12 }
    : { ok: true }) });
  await session.ensure();
  const result = await session.run('robotctl robot enable --json');
  assert.equal(result.exit_code, 0);
  assert.equal(result.stdout, 'ok\n');
  assert.equal(result.timed_out, false);
});

test('an agent that never says hello fails closed instead of hanging', async () => {
  const { session } = sessionWith({ silent: true, hello: false });
  assert.equal(await session.ensure(), false);
  assert.equal(session.available(), false);
  assert.match(session.describe().reason, /timeout|closed/);
});

test('a transport without argvFor refuses instead of spawning something', async () => {
  const session = new BoardSession({ deps: { spawn: () => { throw new Error('must not spawn'); } } });
  assert.equal(await session.ensure(), false);
  assert.equal(session.lastError, 'session_argv_missing');
});

test('a request after the session closes is a result, not a throw', async () => {
  const { session } = sessionWith({ reply: () => ({ ok: true }) });
  await session.ensure();
  session.close();
  assert.equal(session.available(), false);
  assert.equal(await session.state(), null);
  const run = await session.run('robotctl robot mode');
  assert.equal(run.exit_code, null);
  assert.ok(run.stderr);
});

test('a walk intent streams its events over the session and resolves on exit', async () => {
  let holder;
  const { session } = sessionWith({
    reply: (request) => {
      if (request.op === 'walk') {
        queueMicrotask(() => {
          const out = holder.child.stdout;
          const callId = request.callId;
          out.emit('data', `${JSON.stringify({ type: 'walk', callId,
            line: { schema: 'microduck.walk/v1', event: 'accepted', callId, accepted: true } })}\n`);
          out.emit('data', `${JSON.stringify({ type: 'walk', callId,
            line: { schema: 'microduck.walk/v1', event: 'command_observed', callId } })}\n`);
          out.emit('data', `${JSON.stringify({ type: 'walk-end', callId, exit_code: 0 })}\n`);
        });
        return { ok: true, started: true };
      }
      return { ok: true, bytes: 12 };
    },
  }, { walkSource: async () => '# helper' });
  holder = session;
  await session.ensure();
  const lines = [];
  const outcome = await session.walk(
    { action: 'walk', callId: 'c-1', vx: 0.05, vy: 0, vyaw: 0, duration_ms: 100 },
    { onLine: (line) => lines.push(line), timeoutMs: 2000 },
  );
  assert.equal(outcome.ok, true);
  assert.equal(outcome.exit_code, 0);
  assert.deepEqual(lines.map((line) => line.event), ['accepted', 'command_observed']);
  assert.equal(session.walks.size, 0, 'the call is forgotten after its exit');
});

test('a walk intent without a helper source is refused instead of guessed', async () => {
  const { session } = sessionWith({ reply: () => ({ ok: false, error: 'walk_source_not_loaded' }) });
  await session.ensure();
  const outcome = await session.walk({ action: 'walk', callId: 'c-2', vx: 0.05, vy: 0, vyaw: 0, duration_ms: 100 }, { timeoutMs: 500 });
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /walk_source/);
});

test('a dead session is retried after the window and never on every call', async () => {
  let attempts = 0;
  let child;
  const spawn = () => {
    attempts += 1;
    child = fakeAgent({ hello: attempts > 1 }).child;
    return child;
  };
  const session = new BoardSession({ argvFor, file: 'plink',
    deps: { spawn, startTimeoutMs: 100, retryDelayMs: 50 } });
  assert.equal(await session.ensure(), false);
  assert.equal(session.available(), false);
  assert.equal(await session.ensure(), false);
  assert.equal(attempts, 1, 'the cooldown blocks a second attempt inside the window');
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(await session.ensure(), true, 'after the window the session comes back');
  assert.equal(attempts, 2);
  assert.equal(session.available(), true);
});

test('a request that never answers times out without wedging the next one', async () => {
  const { session } = sessionWith({ silent: true });
  const starter = session.ensure();
  await new Promise((resolve) => setTimeout(resolve, 5));
  session.child?.stdout.emit('data', `${JSON.stringify({ hello: true })}\n`);
  assert.equal(await starter, true);
  const timeout = await session.request('state', {}, { timeoutMs: 30 });
  assert.equal(timeout.ok, false);
  assert.equal(timeout.error, 'session_timeout');
  assert.equal(session.available(), true, 'one slow request does not kill the session');
});
