import test from 'node:test';
import assert from 'node:assert/strict';
import { runConformance } from '../harness/conformance.mjs';
import { DeviceHub } from '../src/hub.js';

test('one-command conformance traverses the whole contract and labels every record as simulated', async () => {
  const records = [];
  const result = await runConformance({ log: (record) => records.push(record) });
  const steps = ['hello', 'message', 'delta', 'confirm', 'receipt'];
  assert.equal(result.ok, true);
  assert.deepEqual(result.checks.map((check) => check.name), steps);
  assert.deepEqual(records.map((record) => record.step), steps);
  assert.ok(result.checks.every((check) => check.ok));
  assert.ok(records.every((record) => record.simulated === true && record.physical === false));
  assert.equal(result.receipt.kind, 'notice_ack');
  assert.equal(result.receipt.acked, 1);
  assert.equal(result.receipt.timedOut, 0);
  assert.equal(result.receipt.simulated, true);
  assert.equal(result.receipt.physical, false);
  assert.equal(result.receipt.level, 'L2-simulated');
  assert.deepEqual(result.receipt.devices, [{ deviceId: 'simulated-device', acked: true, simulated: true }]);
  assert.equal(result.physicalAcceptance, 'not_run');
});

test('a conformance reporting failure still closes the hub and its sessions', async (t) => {
  const close = DeviceHub.prototype.close;
  let closed = 0;
  t.mock.method(DeviceHub.prototype, 'close', function () {
    close.call(this);
    closed += 1;
    assert.equal(this.closed, true);
    assert.equal(this.sessions.size, 0);
  });
  await assert.rejects(runConformance({ log: () => { throw new Error('reporting failed'); } }), /reporting failed/);
  assert.equal(closed, 1);
});
