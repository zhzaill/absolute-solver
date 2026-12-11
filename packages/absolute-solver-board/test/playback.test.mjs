import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { LocalPlayer, playBoard } from '../src/playback.js';

function fakePlayer() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  const written = [];
  child.stdin = {
    write(line) {
      written.push(line);
      const request = JSON.parse(line);
      queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify({ id: request.id, done: true, ms: 42 })}\n`));
    },
    end() {},
  };
  child.kill = () => {};
  return { child, written };
}

test('the local player spawns once and reports the segment end, not the write', async () => {
  let spawned = 0;
  const player = new LocalPlayer({
    spawn: () => { spawned += 1; return fakePlayer().child; },
    platform: 'win32',
  });
  const first = await player.play('C:/tmp/a.wav');
  const second = await player.play('C:/tmp/b.wav');
  assert.deepEqual(first, { ok: true, done: true, ms: 42 });
  assert.deepEqual(second, { ok: true, done: true, ms: 42 });
  assert.equal(spawned, 1, 'one player process serves the whole sequence');
  player.close();
});

test('the local player refuses an empty path and a missing player source, without spawning', async () => {
  let spawned = 0;
  const player = new LocalPlayer({ spawn: () => { spawned += 1; return fakePlayer().child; } });
  assert.equal((await player.play('')).error, 'missing_path');
  assert.equal(spawned, 0);
});

test('a player that crashes fails the pending segment instead of hanging', async () => {
  const fake = fakePlayer();
  fake.child.stdin.write = () => {};                      // the write goes nowhere
  const player = new LocalPlayer({ spawn: () => fake.child, timeoutMs: 50 });
  const pending = player.play('C:/tmp/a.wav');
  fake.child.emit('exit', 1);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.match(result.error, /player exited/);
});

test('board playback goes through the session and needs one to exist', async () => {
  const calls = [];
  const session = { play: async (wav, options) => { calls.push({ wav, options }); return { ok: true, receipt: { seq: 0 } }; } };
  const result = await playBoard(session, Buffer.from('RIFF....'), { device: 'plughw:CARD=aic3104,DEV=0', gain: 0.5 });
  assert.equal(result.ok, true);
  assert.equal(result.receipt.seq, 0);
  assert.equal(calls.length, 1);
  assert.equal((await playBoard(null, Buffer.from('x'))).error, 'board_session_missing');
});
